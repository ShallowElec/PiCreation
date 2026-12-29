import type { Transform } from '@picreation/kernel/shared/motion'
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Again, Eye, Frame } from '../icons'
import type { MonitorProps } from './Monitor'
import type { ActiveVisual } from './playback'

type Channel = 'scale' | 'rotation' | 'opacity'
type Handle = 'move' | 'corner' | Channel
const controls = {
  scale: { name: '缩放画面', icon: Frame, min: 1, max: 800, unit: '%', factor: 100 },
  rotation: { name: '旋转画面', icon: Again, min: -3600, max: 3600, unit: '°', factor: 1 },
  opacity: { name: '不透明度', icon: Eye, min: 0, max: 100, unit: '%', factor: 100 },
} as const

interface Drag {
  handle: Handle
  pointer: number
  frame: number
  rect: DOMRect
  x: number
  y: number
  from: Transform
  to: Transform
}

const limit = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))
const same = (a: Transform, b: Transform) =>
  a.x === b.x && a.y === b.y && a.scale === b.scale && a.rotation === b.rotation && a.opacity === b.opacity

function adjust(from: Transform, handle: Handle, dx: number, dy: number, width: number, height: number): Transform {
  if (handle === 'move') return { ...from, x: limit(from.x + dx / width, -2, 2), y: limit(from.y + dy / height, -2, 2) }
  const channel = handle === 'corner' ? 'scale' : handle
  const { factor, min, max } = controls[channel]
  return { ...from, [channel]: limit(from[channel] + dx / factor, min / factor, max / factor) }
}

type Options = Pick<MonitorProps, 'frame' | 'cut' | 'selected' | 'onSelect' | 'onTransform' | 'playing'>

/** The preview follows the pointer locally. Only releasing it writes to the cut, once, at the frame that was grabbed. */
export function usePictureControls(layer: ActiveVisual, { frame, cut, selected, onSelect, onTransform, playing }: Options) {
  const { clip, slide, transform } = layer
  const stage = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<Drag>()
  const chosen = selected === clip.id
  const editable = chosen && !!onTransform
  const available = !playing && frame < layer.end && (editable || !!onSelect)
  if (drag && (!available || !onTransform || drag.frame !== frame || !same(drag.from, transform))) setDrag(undefined)
  const value = drag?.to ?? transform
  if (!available) return { value }

  const begin = (event: PointerEvent<HTMLElement>, handle: Handle) => {
    if (event.button !== 0 || drag) return
    if (!chosen) onSelect?.(clip.id)
    const rect = stage.current?.getBoundingClientRect()
    if (!onTransform || !rect?.width || !rect.height) return
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    setDrag({ handle, pointer: event.pointerId, frame, rect, x: event.clientX, y: event.clientY, from: value, to: value })
  }
  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return
    if (!event.buttons) return setDrag(undefined)
    const { handle, rect, from, x, y } = drag
    const dx = event.clientX - x
    const dy = event.clientY - y
    if (handle === 'corner') {
      // Measure from the transformed centre, in screen pixels so rotation and portrait aspect do not skew the scale.
      const a = x - rect.left - rect.width * (0.5 + from.x + slide)
      const b = y - rect.top - rect.height * (0.5 + from.y)
      const radius = Math.hypot(a, b)
      if (!radius) return
      const scale = limit((from.scale * Math.hypot(a + dx, b + dy)) / radius, 0.01, 8)
      setDrag({ ...drag, to: { ...from, scale } })
    } else setDrag({ ...drag, to: adjust(from, handle, dx, dy, rect.width, rect.height) })
  }
  const finish = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return
    setDrag(undefined)
    if (event.type === 'pointerup' && !same(drag.from, drag.to)) onTransform?.(clip.id, drag.to)
  }
  const key = (event: KeyboardEvent, handle: Handle) => {
    if (!editable || drag || event.metaKey || event.ctrlKey || event.altKey) return
    const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft')
    const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')
    if (!dx && !dy) return
    event.preventDefault()
    const step = event.shiftKey ? 10 : 1
    const to = adjust(value, handle, (handle === 'move' ? dx : dx - dy) * step, dy * step, cut.width, cut.height)
    if (!same(value, to)) onTransform?.(clip.id, to)
  }
  // The transparent bars of a fitted overlay should not steal a click on the picture underneath.
  const source = clip.source
  const ratio =
    'lane' in clip && clip.fit === 'contain' && source?.width && source.height
      ? (source.width * cut.height) / (source.height * cut.width)
      : 1
  const bounds = {
    width: `${100 * value.scale * Math.min(1, ratio)}%`,
    height: `${100 * value.scale * Math.min(1, 1 / ratio)}%`,
    left: `${50 + (value.x + slide) * 100}%`,
    top: `${50 + value.y * 100}%`,
    transform: `translate(-50%, -50%) rotate(${value.rotation}deg)`,
  }
  const slider = (channel: Channel) => {
    const { name, icon: Icon, min, max, factor, unit } = controls[channel]
    const n = Math.round(value[channel] * factor)
    return (
      <span
        role="slider"
        tabIndex={0}
        aria-label={name}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={n}
        aria-valuetext={`${n}${unit}`}
        data-tip={`${name} · 左右拖动调整`}
        onPointerDown={(event) => begin(event, channel)}
        onKeyDown={(event) => key(event, channel)}
      >
        <Icon />
        {n}
        {unit}
      </span>
    )
  }
  const handles = (
    <div
      ref={stage}
      className="film-monitor-controls"
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onKeyDown={(event) => {
        if (drag && event.key === 'Escape') {
          event.preventDefault()
          setDrag(undefined)
        }
      }}
    >
      <button
        type="button"
        className="film-monitor-target"
        aria-label={`${editable ? '移动' : '选择'}画面「${clip.name}」`}
        aria-pressed={chosen}
        style={bounds}
        onPointerDown={(event) => begin(event, 'move')}
        onClick={(event) => {
          if (!event.detail && !chosen) onSelect?.(clip.id)
        }}
        onKeyDown={(event) => key(event, 'move')}
      />
      {editable && (
        <>
          <div className="film-monitor-bounds" style={bounds}>
            {['nw', 'ne', 'se', 'sw'].map((corner) => (
              <span
                key={corner}
                tabIndex={-1}
                className={`film-monitor-corner ${corner}`}
                onPointerDown={(event) => begin(event, 'corner')}
              />
            ))}
          </div>
          <div className="film-monitor-transform">
            {slider('scale')}
            {slider('rotation')}
            {slider('opacity')}
          </div>
        </>
      )}
    </div>
  )
  return { value, handles }
}
