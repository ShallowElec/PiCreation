import { motionAt, setKey, withoutChannels, type Keyframe } from '@picreation/kernel/shared/motion'
import type { SoundClip } from '@picreation/kernel/shared/timeline'
import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'

type Point = Keyframe & { volume: number }
const hasGain = (key: Keyframe): key is Point => key.volume !== undefined
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n))
const gain = (n: number) => clamp(Math.round(n * 100) / 100, 0, 4)
const percent = (n: number) => `${Math.round(n * 100)}%`
const y = (volume: number) => 100 - volume * 25

/** A key can carry other channels, which stay put when its gain is moved or deleted. */
function withoutPoint(sound: SoundClip, point: Point): SoundClip {
  const { keyframes = [], ...base } = sound
  const keys = keyframes.flatMap((key) => {
    if (key.frame !== point.frame) return key
    return withoutChannels(key, ['volume']) ?? []
  })
  if (!keys.some(hasGain)) base.volume = point.volume
  return keys.length ? { ...base, keyframes: keys } : base
}

interface GainLineProps {
  sound: SoundClip
  name: string
  /** A tied sound can begin before the first audible frame. Edit its original keys, not the clipped playback curve. */
  first: number
  frames: number
  playhead: number
  selected: boolean
  disabled: boolean
  onSelect(): void
  onSeek(frame: number): void
  onChange(sound: SoundClip): void
}

export function GainLine({ sound, name, first, frames, playhead, selected, disabled, onSelect, onSeek, onChange }: GainLineProps) {
  const box = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointer: number; x: number; y: number; width: number; height: number; frame: number; key?: Point } | null>(null)
  const [preview, setPreview] = useState<{ item: SoundClip; level: number }>()
  const last = first + frames - 1
  const at = (frame: number) => clamp(frame, first, last)
  const shown = preview?.item ?? sound
  const volume = (frame: number) => motionAt(shown, frame).volume
  const { visible, path, x } = useMemo(() => {
    const x = (frame: number) => ((frame - first) / frames) * 100
    const visible: Point[] = []
    let path = `M0,${y(motionAt(shown, first).volume)}`
    let previous: Point | undefined
    const lineTo = (end: number, level: number) => {
      const start = Math.max(first, previous?.frame ?? first)
      if (end <= start) return
      const ease = previous?.curves?.volume?.[0] ?? previous?.ease
      if (ease && ease !== 'linear') {
        // Tangents give the exact Bézier even for a segment clipped by a tied sound's visible range.
        const third = (end - start) / 3
        path += `C${x(start + third)},${y(motionAt(shown, start, third).volume)} `
        path += `${x(end - third)},${y(motionAt(shown, end, -third).volume)} `
      } else path += 'L'
      path += `${x(end)},${y(level)}`
    }
    for (const key of shown.keyframes ?? []) {
      if (key.frame > last) break
      if (!hasGain(key)) continue
      if (key.frame >= first) {
        visible.push(key)
        lineTo(key.frame, key.volume)
      }
      previous = key
    }
    lineTo(last, motionAt(shown, last).volume)
    return { visible, path: path + 'H100', x }
  }, [shown, first, last, frames])
  const add = (frame: number) => onChange({ ...sound, keyframes: setKey(sound.keyframes, frame, { volume: volume(frame) }) })
  const adjust = (change: number, key?: Point, by = 0) => {
    if (!key) {
      if (!sound.keyframes?.some(hasGain)) return { ...sound, volume: gain(sound.volume + change) }
      return { ...sound, keyframes: sound.keyframes.map((k) => (hasGain(k) ? { ...k, volume: gain(k.volume + change) } : k)) }
    }
    const before = sound.keyframes?.findLast((k) => hasGain(k) && k.frame < key.frame)
    const after = sound.keyframes?.find((k) => hasGain(k) && k.frame > key.frame)
    const frame = at(clamp(key.frame + by, (before?.frame ?? first - 1) + 1, (after?.frame ?? last + 1) - 1))
    const volume = gain(key.volume + change)
    if (frame === key.frame) return { ...sound, keyframes: setKey(sound.keyframes, frame, { volume }) }
    const kept = withoutPoint(sound, key).keyframes
    const moved = { volume, ...(key.ease && { ease: key.ease }), ...(key.curves?.volume && { curves: { volume: key.curves.volume } }) }
    return { ...sound, keyframes: setKey(kept, frame, moved) }
  }
  const cancel = () => {
    drag.current = null
    setPreview(undefined)
  }
  const move = (event: PointerEvent, commit: boolean) => {
    const start = drag.current
    if (!start || start.pointer !== event.pointerId || disabled) return
    const change = ((start.y - event.clientY) * 4) / start.height
    const by = start.key ? Math.round(((event.clientX - start.x) * frames) / start.width) : 0
    const item = adjust(change, start.key, by)
    if (!commit) setPreview({ item, level: start.key ? gain(start.key.volume + change) : motionAt(item, start.frame).volume })
    else {
      cancel()
      if (by || change) onChange(item)
      else if (start.key) onSeek(start.key.frame)
    }
  }
  const controls = (key?: Point) => {
    const level = key?.volume ?? volume(at(playhead))
    const hint = key ? `第 ${key.frame - first + 1} 帧 · 拖动调整，双击删除` : '上下拖动调节音量，双击添加关键帧'
    return {
      role: 'slider',
      tabIndex: disabled || !selected ? -1 : 0,
      'aria-disabled': disabled,
      'aria-label': key ? `${name} 第 ${key.frame - first + 1} 帧音量` : `${name} 音量线`,
      'aria-valuemin': 0,
      'aria-valuemax': 400,
      'aria-valuenow': Math.round(level * 100),
      'aria-valuetext': percent(level),
      'data-tip': disabled ? undefined : `${percent(level)} · ${hint}`,
      onDoubleClick(event: MouseEvent) {
        if (disabled) return
        if (key) return onChange(withoutPoint(sound, key))
        const { left, width } = box.current!.getBoundingClientRect()
        add(at(first + Math.round(((event.clientX - left) * frames) / width)))
      },
      onPointerDown(event: PointerEvent) {
        if (disabled || event.button > 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        const { left, width, height } = box.current!.getBoundingClientRect()
        const frame = at(first + Math.round(((event.clientX - left) * frames) / width))
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, width, height, frame, key }
        if (!selected) onSelect()
      },
      onPointerMove: (event: PointerEvent) => move(event, false),
      onPointerUp: (event: PointerEvent) => move(event, true),
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
      onKeyDown(event: KeyboardEvent) {
        if (disabled) return
        const step = event.shiftKey ? 0.01 : 0.05
        if (event.key === 'Escape') cancel()
        else if (event.key === 'Enter') {
          if (key) onSeek(key.frame)
          else add(at(playhead))
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') onChange(adjust(event.key === 'ArrowUp' ? step : -step, key))
        else if (key && (event.key === 'ArrowLeft' || event.key === 'ArrowRight'))
          onChange(adjust(0, key, event.key === 'ArrowLeft' ? -1 : 1))
        else if (key && (event.key === 'Delete' || event.key === 'Backspace')) onChange(withoutPoint(sound, key))
        else return
        event.preventDefault()
        event.stopPropagation()
      },
    }
  }
  return (
    <div className="film-gain" ref={box}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none">
        <path d={path} vectorEffect="non-scaling-stroke" />
        <path className="film-volume-line" d={path} vectorEffect="non-scaling-stroke" {...controls()} />
      </svg>
      {visible.map((key, index) => (
        <span key={index} className="film-gain-key" style={{ left: `${x(key.frame)}%`, top: `${y(key.volume)}%` }} {...controls(key)} />
      ))}
      {preview && <span className="film-gain-value">{percent(preview.level)}</span>}
    </div>
  )
}
