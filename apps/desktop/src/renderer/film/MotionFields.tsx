import { useMemo, useState } from 'react'
import { cameraKeys, cameraPresets, type CameraPreset } from '@picreation/kernel/shared/cutPresets'
import { identity, motionAt, setKey, withoutChannels, type Keyframe, type Transform } from '@picreation/kernel/shared/motion'
import type { FilmClip, SoundClip } from '@picreation/kernel/shared/timeline'
import { ArrowBack, ArrowForward, IconButton } from '../icons'
import { Field, NumberField } from './InspectorFields'

const cameraNames: Record<CameraPreset, string> = {
  push: '缓慢推进',
  pull: '缓慢拉远',
  left: '向左平移',
  right: '向右平移',
  handheld: '轻微手持',
  closeUp: '局部特写',
  still: '静止',
}
const visual = ['x', 'y', 'scale', 'rotation', 'opacity'] as const
type Channel = keyof Transform | 'volume'
const fields: Record<Channel, [string, string, number, number, number]> = {
  x: ['水平位置', '%', -200, 200, 1],
  y: ['垂直位置', '%', -200, 200, 1],
  scale: ['画面缩放', '%', 1, 800, 1],
  rotation: ['旋转', '°', -3600, 3600, 1],
  opacity: ['不透明度', '%', 0, 100, 1],
  volume: ['音量', '倍', 0, 4, 0.05],
}

/** A diamond affects only its channel; a sound and a picture key can occupy the very same frame. */
function without(keys: Keyframe[], index: number, channels: readonly Channel[]) {
  const next = withoutChannels(keys[index]!, channels)
  return next ? keys.with(index, next) : keys.toSpliced(index, 1)
}

export function MotionFields({
  item,
  start,
  visible,
  frame,
  onSeek,
  disabled,
  silent,
  change,
  fail,
}: {
  item: FilmClip | SoundClip
  /** The item's start before clipping. A linked sound might have started before the picture did. */
  start: number
  visible: { start: number; frames: number }
  frame: number | undefined
  onSeek: ((frame: number) => void) | undefined
  disabled: boolean
  silent?: string | undefined
  change(patch: Partial<Pick<FilmClip, 'transform' | 'volume' | 'keyframes'>>): void
  fail(message: string): void
}) {
  const [preview, setPreview] = useState(0)
  const picture = 'fit' in item
  const first = visible.start - start
  const last = first + visible.frames - 1
  const at = frame === undefined ? Math.min(last, first + preview) : frame - start
  const here = Math.max(first, Math.min(last, at))
  const outside = here !== at || (picture && item.excluded)
  const seek = (n: number) => (onSeek ? onSeek(start + n) : setPreview(n - first))
  const keys = item.keyframes
  const points = useMemo(
    () => keys?.filter((k) => k.frame >= first && k.frame <= last && (!silent || visual.some((c) => k[c] !== undefined))),
    [keys, first, last, silent],
  )
  const before = points?.findLast((key) => key.frame < at)
  const after = points?.find((key) => key.frame > at)
  const current = keys?.findIndex((key) => key.frame === here) ?? -1
  const keyed = keys?.[current]
  const sampled = motionAt(item, here)
  const update = (next: Keyframe[]) => change({ keyframes: next.length ? next : undefined })
  const canSeek = (frame === undefined || !!onSeek) && !(picture && item.excluded)
  const draw = (name: Channel) => {
    const [label, unit, min, max, step] = fields[name]
    const factor = unit === '%' ? 100 : 1
    const why = name === 'volume' ? silent : undefined
    const saved = !outside && keyed?.[name] !== undefined
    const animated = keys?.some((key) => key[name] !== undefined)
    const set = (n: number) => {
      if (!Number.isFinite(n) || n < min || n > max) return fail(`${label}范围为 ${min} 到 ${max}`)
      const value = n / factor
      if (animated) update(setKey(keys, here, { [name]: value }))
      else if (name === 'volume') change({ volume: value })
      else if (picture) change({ transform: { ...(item.transform ?? identity), [name]: value } })
    }
    return (
      <div className="film-motion-field" key={name} data-animated={animated || undefined}>
        <NumberField
          label={label}
          value={why ? 0 : Number((sampled[name] * factor).toFixed(3))}
          unit={unit}
          min={min}
          max={max}
          step={step}
          disabled={disabled || !!(animated && outside)}
          why={why}
          onValue={set}
        />
        <IconButton
          small
          label={`${saved ? '删除' : '添加'}${label}关键帧`}
          pressed={saved}
          disabled={disabled || !!outside || !!why}
          onClick={() => update(saved ? without(keys!, current, [name]) : setKey(keys, here, { [name]: sampled[name] }))}
        >
          <span className="film-motion-diamond" />
        </IconButton>
      </div>
    )
  }
  const hasPicture = keyed && visual.some((channel) => keyed[channel] !== undefined)
  const togglePicture = () => {
    const { volume: _, ...transform } = sampled
    update(hasPicture ? without(keys!, current, visual) : setKey(keys, here, transform))
  }
  return (
    <>
      {picture && item.source?.kind === 'image' && (
        <div className="film-inspector-actions film-motion-presets" role="group" aria-label="自动运镜">
          {cameraPresets.map((preset) => (
            <button
              type="button"
              key={preset}
              disabled={disabled || item.frames < 2}
              data-tip="替换运镜，保留不透明度和音量"
              onClick={() => update(cameraKeys(item, preset))}
            >
              {cameraNames[preset]}
            </button>
          ))}
        </div>
      )}
      <div className="film-motion-nav">
        {outside ? (
          <button type="button" className="film-inspector-link" disabled={!canSeek} onClick={() => seek(here)}>
            定位到片段
          </button>
        ) : (
          <NumberField
            label="片段帧"
            value={here - first}
            min={0}
            max={visible.frames - 1}
            disabled={!canSeek}
            onValue={(n) =>
              Number.isInteger(n) && n >= 0 && n < visible.frames ? seek(first + n) : fail(`片段帧范围为 0 到 ${visible.frames - 1}`)
            }
          />
        )}
        <IconButton label="上一个关键帧" small disabled={!canSeek || !before} onClick={() => before && seek(before.frame)}>
          <ArrowBack />
        </IconButton>
        {picture && (
          <button
            type="button"
            disabled={disabled || !!outside}
            aria-label={`${hasPicture ? '删除' : '添加'}画面关键帧`}
            onClick={togglePicture}
          >
            {hasPicture ? '删关键帧' : '加关键帧'}
          </button>
        )}
        <IconButton label="下一个关键帧" small disabled={!canSeek || !after} onClick={() => after && seek(after.frame)}>
          <ArrowForward />
        </IconButton>
      </div>
      {!outside && keyed && (!silent || hasPicture) && (
        <Field label="缓动" hint="至下一关键帧">
          <select
            aria-label="关键帧缓动"
            aria-description="作用于当前关键帧记录的所有参数，包括音量"
            value={keyed.curves ? 'custom' : (keyed.ease ?? 'linear')}
            disabled={disabled}
            onChange={(event) => {
              const { curves: _, ease: _ease, ...point } = keyed
              const ease = event.currentTarget.value as Keyframe['ease']
              update(keys!.with(current, ease === 'linear' ? point : { ...point, ease }))
            }}
          >
            {keyed.curves && (
              <option value="custom" disabled>
                分段曲线
              </option>
            )}
            <option value="linear">线性</option>
            <option value="in">缓入</option>
            <option value="out">缓出</option>
            <option value="smooth">平滑</option>
          </select>
        </Field>
      )}
      {picture && visual.map(draw)}
      {draw('volume')}
    </>
  )
}
