import { textPresets } from '@picreation/kernel/shared/cutPresets'
import { styleCut } from '@picreation/kernel/shared/editEffects'
import type { Animation } from '@picreation/kernel/shared/effects'
import { textStyle, type TextStyle } from '@picreation/kernel/shared/motion'
import { animationFrames, HIGHLIGHT_COLOR, placeCaption } from '@picreation/kernel/shared/textAnimation'
import type { Cut, PlayedCaption } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { Field, NumberField } from './InspectorFields'

const presets: Record<keyof typeof textPresets, string> = { classic: '经典白字', cinema: '电影字幕', boxed: '底色字幕', title: '片名' }

/** Keep the monitor's height control and the original subtitle size fields authoritative within their ranges. */
function withDefaults({ captionSize, captionHeight, captionStyle: _, ...cut }: Cut, next?: TextStyle): Cut {
  if (!next) return cut
  const style = { ...next }
  if (style.size !== undefined) {
    captionSize = style.size <= 15 ? style.size : undefined
    if (captionSize !== undefined) delete style.size
  }
  if (style.y !== undefined) {
    captionHeight = style.y >= 10 ? 100 - style.y : undefined
    if (captionHeight !== undefined) delete style.y
  }
  return {
    ...cut,
    ...(captionSize !== undefined && { captionSize }),
    ...(captionHeight !== undefined && { captionHeight }),
    ...(Object.keys(style).length && { captionStyle: style }),
  }
}

export function TextFields({
  cut,
  caption,
  disabled,
  change,
  fail,
}: {
  cut: Cut
  caption?: PlayedCaption
  disabled: boolean
  change(next: Cut): void
  fail(message: string): void
}) {
  const style = textStyle(cut, caption ?? {})
  const trackedCue = caption?.positions?.length ? cut.captions.find((item) => item.id === caption.id) : undefined
  const anchor = trackedCue?.positions?.[0]
  const custom = caption ? caption.style : cut.captionStyle
  const animation = caption?.animation
  const animate = (next: Animation | null) => {
    if (!caption || disabled) return
    try {
      change(styleCut(cut, { action: 'animate', ids: [caption.id], animation: next }))
    } catch (error) {
      fail(wordsOf(error, '无法应用文字动画').message)
    }
  }
  const accent = animation?.color ?? HIGHLIGHT_COLOR
  const duration = caption ? animationFrames(caption, cut.fps) : 0
  const maxDuration = caption ? Math.min(10_000_000, Math.floor((caption.frames - 1) / 2)) : 0
  const set = (patch?: TextStyle) => {
    const next = patch && { ...custom, ...patch }
    if (!caption) return change(withDefaults(cut, next))
    change({
      ...cut,
      captions: cut.captions.map((item) => {
        if (item.id !== caption.id) return item
        const { style: _, ...rest } = item
        return next ? { ...rest, style: next } : rest
      }),
    })
  }
  const name = (label: string) => (caption ? label : `字幕${label}`)
  const number = (label: string, field: 'size' | 'stroke' | 'x' | 'y', min: number, max: number) => {
    const height = !caption && field === 'y'
    const tracked = anchor && (field === 'x' || field === 'y')
    const title = tracked ? (field === 'x' ? '水平起点' : '垂直起点') : label
    return (
      <NumberField
        label={title}
        name={name(title)}
        unit={field === 'stroke' ? 'px' : '%'}
        min={min}
        max={max}
        step={0.1}
        value={tracked ? Number((anchor[field] * 100).toFixed(1)) : height ? 100 - style.y : style[field]}
        disabled={disabled}
        why={field === 'y' && animation?.type === 'credits' && duration ? '滚动时垂直位置由时间决定' : undefined}
        onValue={(n) => {
          if (!Number.isFinite(n) || n < min || n > max) return fail(`${name(title)}范围为 ${min} 到 ${max}`)
          if (!tracked) return set({ [field]: height ? 100 - n : n })
          const target = { x: anchor.x * 100, y: anchor.y * 100, [field]: n }
          change({ ...cut, captions: cut.captions.map((item) => (item === trackedCue ? placeCaption(item, target) : item)) })
        }}
      />
    )
  }
  const color = (label: string, field: 'color' | 'outline' | 'background') => (
    <Field label={label} hint={style[field] === 'none' ? '无' : style[field].toUpperCase()}>
      <input
        type="color"
        aria-label={name(label)}
        disabled={disabled}
        value={style[field] === 'none' ? '#000000' : style[field]}
        onChange={(e) => set({ [field]: e.currentTarget.value })}
      />
    </Field>
  )
  return (
    <>
      <div className="film-inspector-actions film-text-presets">
        {(Object.keys(textPresets) as (keyof typeof textPresets)[]).map((key) => (
          <button
            type="button"
            key={key}
            disabled={disabled}
            onClick={() => set(textPresets[key])}
            aria-label={caption ? presets[key] : `全部字幕：${presets[key]}`}
          >
            {presets[key]}
          </button>
        ))}
      </div>
      {caption && (
        <div className="film-inspector-grid film-text-grid">
          <Field label="动画">
            <select
              aria-label="文字动画"
              disabled={disabled}
              value={animation?.type ?? ''}
              onChange={(event) => {
                const type = event.currentTarget.value as Animation['type'] | ''
                if (!type) return animate(null)
                const timed = type !== 'highlight' && type !== 'credits'
                animate({ type, ...(timed && animation?.frames && { frames: animation.frames }) })
              }}
            >
              <option value="">无</option>
              <option value="highlight">逐词高亮</option>
              <option value="fade">淡入淡出</option>
              <option value="rise">向上浮现</option>
              <option value="pop">弹入弹出</option>
              <option value="credits">片尾滚动</option>
            </select>
          </Field>
          {animation?.type === 'highlight' ? (
            <Field label="高亮色" hint={accent.toUpperCase()}>
              <input
                type="color"
                aria-label="高亮颜色"
                disabled={disabled}
                value={accent}
                onChange={(event) => animate({ ...animation, color: event.currentTarget.value })}
              />
            </Field>
          ) : animation && !duration ? (
            <span className="film-inspector-note">至少需要 3 帧</span>
          ) : animation && animation.type !== 'credits' ? (
            <NumberField
              label="进出各"
              name="进出场各用帧数"
              unit="帧"
              min={1}
              max={maxDuration}
              value={duration}
              disabled={disabled}
              onValue={(frames) => {
                if (!Number.isInteger(frames) || frames < 1 || frames > maxDuration)
                  return fail(`进出场帧数须为 1 到 ${maxDuration} 的整数`)
                animate({ ...animation, frames })
              }}
            />
          ) : null}
        </div>
      )}
      <div className="film-inspector-grid film-text-grid">
        <Field label="字体">
          <select
            aria-label={name('字体')}
            value={style.font}
            disabled={disabled}
            onChange={(e) => set({ font: e.currentTarget.value as TextStyle['font'] })}
          >
            <option value="sans">黑体</option>
            <option value="serif">宋体</option>
            <option value="mono">等宽</option>
          </select>
        </Field>
        {number(caption ? '字号' : '大小', 'size', 1, 30)}
        {color('文字颜色', 'color')}
        {number('描边宽度', 'stroke', 0, 10)}
        {color('描边颜色', 'outline')}
        {color('背景颜色', 'background')}
        {number('水平位置', 'x', 0, 100)}
        {number(caption ? '垂直位置' : '高度', 'y', 0, 100)}
      </div>
      <div className="film-inspector-actions">
        <label className="film-inspector-check">
          <input
            type="checkbox"
            aria-label={name('背景')}
            disabled={disabled}
            checked={style.background !== 'none'}
            onChange={(e) => set({ background: e.currentTarget.checked ? '#000000' : 'none' })}
          />
          背景
        </label>
        <button
          type="button"
          disabled={disabled || !(custom || (!caption && (cut.captionHeight !== undefined || cut.captionSize !== undefined)))}
          onClick={() => set()}
        >
          {!caption ? '重置字幕样式' : caption.lane ? '重置标题样式' : '跟随全部字幕'}
        </button>
      </div>
    </>
  )
}
