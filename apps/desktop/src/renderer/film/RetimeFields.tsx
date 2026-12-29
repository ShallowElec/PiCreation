import { useState } from 'react'
import type { Retime } from '@picreation/kernel/shared/effects'
import { rateAt } from '@picreation/kernel/shared/retime'
import type { FilmClip, SoundClip } from '@picreation/kernel/shared/timeline'
import { Field, NumberField } from './InspectorFields'

type Curve = NonNullable<Retime['curve']>
interface Props {
  item: FilmClip | SoundClip
  start: number
  frame: number | undefined
  onSeek: ((frame: number) => void) | undefined
  disabled: boolean
  change(retime?: Retime): void
  fail(message: string): void
}

/** Prefer the playhead. A point there already? Offer the end or bisect the largest remaining gap. */
function insertion(points: Curve, end: number, at: number) {
  if (at >= 0 && at <= end && !points.some((p) => p.frame === at)) return at
  if (points.at(-1)!.frame < end) return end
  let best = 1
  let result: number | undefined
  for (let i = 1; i < points.length; i++) {
    const left = points[i - 1]!.frame
    const gap = Math.min(end, points[i]!.frame) - left
    if (gap > best) {
      best = gap
      result = left + Math.floor(gap / 2)
    }
  }
  return result
}

function SpeedCurve({ item, start, frame, onSeek, disabled, update, fail }: Omit<Props, 'change'> & { update(curve?: Curve): void }) {
  const [picked, pick] = useState(0)
  const points = item.retime?.curve ?? [{ frame: 0, speed: item.speed ?? 1 }]
  const index = Math.min(picked, points.length - 1)
  const current = points[index]!
  const min = index ? points[index - 1]!.frame + 1 : 0
  const max = points[index + 1] ? Math.min(item.frames, points[index + 1]!.frame - 1) : item.frames
  const local = frame === undefined ? -1 : frame - start
  const next = insertion(points, item.frames, local)
  const add = () => {
    if (next === undefined) return
    const speed = Math.abs(rateAt(item, next))
    const at = points.findLastIndex((point) => point.frame < next) + 1
    update(points.toSpliced(at, 0, { frame: next, speed }))
    pick(at)
  }
  const extent = Math.max(item.frames, points.at(-1)!.frame)
  const upper = Math.max(2, ...points.map((p) => p.speed))
  const x = (frame: number) => (100 * frame) / extent
  const y = (speed: number) => 100 * (1 - speed / upper)
  const line = points.map((p) => `${x(p.frame)},${y(p.speed)}`).join(' ')
  return (
    <div className="film-fx-editor">
      <div className="film-speed-curve" role="group" aria-label="速度曲线">
        <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
          <line x1="0" y1={y(1)} x2="100" y2={y(1)} vectorEffect="non-scaling-stroke" />
          {local >= 0 && local <= item.frames && <line x1={x(local)} y1="0" x2={x(local)} y2="100" vectorEffect="non-scaling-stroke" />}
          <polyline points={`${line} 100,${y(points.at(-1)!.speed)}`} vectorEffect="non-scaling-stroke" />
        </svg>
        {points.map((p, i) => (
          <button
            type="button"
            key={p.frame}
            aria-label={`选择第 ${p.frame} 帧变速点`}
            aria-pressed={i === index}
            data-tip={`${p.frame} 帧 · ${Number(p.speed.toFixed(3))} 倍`}
            style={{ left: `${x(p.frame)}%`, top: `${y(p.speed)}%` }}
            onClick={() => {
              pick(i)
              if (start + p.frame >= 0 && !('excluded' in item && item.excluded)) onSeek?.(start + Math.min(p.frame, item.frames - 1))
            }}
          />
        ))}
      </div>
      <div className="film-fx-line film-inspector-actions">
        <Field label="变速点">
          <select aria-label="选择变速点" value={index} onChange={(e) => pick(Number(e.currentTarget.value))}>
            {points.map((p, i) => (
              <option key={p.frame} value={i}>
                {i + 1} / {points.length} · {p.frame} 帧
              </option>
            ))}
          </select>
        </Field>
        <button type="button" aria-label="添加变速点" disabled={disabled || next === undefined || points.length >= 16} onClick={add}>
          {points.length >= 16 ? '已达 16 点' : next === undefined ? '无空位' : `第 ${next} 帧加点`}
        </button>
      </div>
      <div className="film-inspector-grid film-text-grid">
        <NumberField
          label="位置"
          name="变速点位置"
          unit="帧"
          value={current.frame}
          min={min}
          max={max}
          disabled={disabled || index === 0}
          onValue={(frame) =>
            Number.isInteger(frame) && frame >= min && frame <= max
              ? update(points.with(index, { ...current, frame }))
              : fail(`变速点位置必须是 ${min} 到 ${max} 的整数帧`)
          }
        />
        <NumberField
          label="速度"
          name="变速点速度"
          unit="倍"
          step={0.1}
          value={Number(current.speed.toFixed(4))}
          min={0.1}
          max={8}
          disabled={disabled}
          onValue={(speed) =>
            speed >= 0.1 && speed <= 8 ? update(points.with(index, { ...current, speed })) : fail('速度范围为 0.1 到 8 倍')
          }
        />
      </div>
      <div className="film-inspector-actions">
        <button
          type="button"
          disabled={disabled || !index}
          onClick={() => {
            update(points.toSpliced(index, 1))
            pick(index - 1)
          }}
        >
          删除变速点
        </button>
        <button
          type="button"
          disabled={disabled || !item.retime?.curve}
          onClick={() => {
            update()
            pick(0)
          }}
        >
          还原恒速
        </button>
      </div>
    </div>
  )
}

export function RetimeFields({ change, ...props }: Props) {
  const { item, disabled } = props
  const { reverse, freeze, preservePitch, curve } = item.retime ?? {}
  const [open, setOpen] = useState(!!curve)
  const set = (patch: Retime) => {
    const next = { ...item.retime, ...patch }
    if (!next.freeze) delete next.freeze
    if (!next.reverse) delete next.reverse
    if (next.preservePitch !== false) delete next.preservePitch
    if (!next.curve) delete next.curve
    change(Object.keys(next).length ? next : undefined)
  }
  return (
    <>
      <div className="film-inspector-actions film-retime" role="group" aria-label="变速效果">
        <button type="button" disabled={disabled || !!freeze} aria-pressed={!!reverse} onClick={() => set({ reverse: !reverse })}>
          倒放
        </button>
        {'fit' in item && (
          <button
            type="button"
            disabled={disabled || !!reverse || !!curve}
            aria-pressed={!!freeze}
            data-tip={reverse || curve ? '请先关闭倒放并还原恒速' : '停在源入点，原声静音'}
            onClick={() => set({ freeze: !freeze })}
          >
            定格
          </button>
        )}
        <button type="button" disabled={!!freeze} aria-expanded={open && !freeze} aria-pressed={!!curve} onClick={() => setOpen(!open)}>
          曲线变速
        </button>
        <button
          type="button"
          disabled={disabled || !!freeze}
          aria-pressed={!freeze && preservePitch !== false}
          onClick={() => set({ preservePitch: preservePitch === false })}
        >
          保持音调
        </button>
      </div>
      {freeze && <p className="film-inspector-note">修改源入点可更换定格帧，定格时原声静音。</p>}
      {!freeze && open && <SpeedCurve {...props} update={(curve) => set({ curve })} />}
    </>
  )
}
