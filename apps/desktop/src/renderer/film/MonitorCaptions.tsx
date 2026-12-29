import { textStyle } from '@picreation/kernel/shared/motion'
import { captionShift, highlightWords, positionAt, textAt, textKeys } from '@picreation/kernel/shared/textAnimation'
import { captionFoot, type PlayedCaption } from '@picreation/kernel/shared/timeline'
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { MonitorProps } from './Monitor'
import { activeCaptions } from './playback'

type Options = Pick<MonitorProps, 'cut' | 'onCaptionHeight' | 'onCaptionPosition' | 'onSelect'>
const fonts = { sans: 'Arial, sans-serif', serif: '"Times New Roman", serif', mono: '"Courier New", monospace' }

/** Unpositioned subtitles stack and move together. Each title and explicitly positioned cue has its own anchor. */
export function MonitorCaptions({ frame, ...options }: Options & { frame: number }) {
  const subtitles: PlayedCaption[] = []
  const separate: PlayedCaption[] = []
  for (const caption of activeCaptions(options.cut, frame)) {
    const style = caption.style
    const moving = caption.positions?.length || caption.animation?.type === 'credits' || caption.animation?.type === 'rise'
    if (caption.lane || style?.x !== undefined || style?.y !== undefined || options.cut.captionStyle?.y !== undefined || moving)
      separate.push(caption)
    else subtitles.push(caption)
  }
  return (
    <>
      {subtitles.length > 0 && <TextBlock {...options} frame={frame} lines={subtitles} />}
      {separate.map((caption) => (
        <TextBlock key={caption.id} {...options} frame={frame} lines={[caption]} independent />
      ))}
    </>
  )
}

interface Drag {
  pointer: number
  frame: number
  line: PlayedCaption
  delta?: { x: number; y: number }
  x: number
  y: number
  left: number
  bottom: number
}

function TextBlock({
  cut,
  frame,
  lines,
  independent,
  onCaptionHeight,
  onCaptionPosition,
  onSelect,
}: Options & {
  frame: number
  lines: PlayedCaption[]
  independent?: boolean
}) {
  const first = lines[0]!
  const style = textStyle(cut, first)
  const path = first.positions?.length ? first.positions : undefined
  const tracked = path && positionAt(path, frame - first.start)
  const x = tracked ? tracked.x * 100 : style.x
  const [drag, setDrag] = useState<Drag>()
  const box = useRef<HTMLDivElement>(null)
  const [block, setBlock] = useState(0)
  // Only the page knows into how many lines the words break.
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const measure = () => setBlock((100 * element.offsetHeight) / (element.offsetParent?.clientHeight || Infinity))
    measure()
    const sizes = new ResizeObserver(measure)
    sizes.observe(element)
    return () => sizes.disconnect()
  }, [cut])
  const rolling = first.animation?.type === 'credits' && first.frames >= 3
  const height = tracked && !rolling ? 100 - tracked.y * 100 : captionFoot(100 - style.y, block)
  const movable = independent ? onCaptionPosition : onCaptionHeight
  if (drag && (!movable || drag.frame !== frame || drag.line !== first)) setDrag(undefined)
  return (
    <div
      ref={box}
      className={`film-monitor-captions${movable ? ' movable' : ''}${independent ? ' placed' : ''}`}
      style={{ left: `${drag?.left ?? x}%`, bottom: `${drag?.bottom ?? height}%` }}
      onPointerDown={(event) => {
        if (!movable || event.button || drag) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        onSelect?.(first.id)
        setDrag({ pointer: event.pointerId, frame, line: first, x: event.clientX, y: event.clientY, left: x, bottom: height })
      }}
      onPointerMove={(event) => {
        if (!drag || event.pointerId !== drag.pointer) return
        if (!event.buttons) return setDrag(undefined)
        const { offsetParent, offsetHeight } = event.currentTarget
        const share = 100 / (offsetParent?.clientHeight || 1)
        const dx = ((event.clientX - drag.x) * 100) / (offsetParent?.clientWidth || 1)
        const dy = rolling ? 0 : (event.clientY - drag.y) * share
        if (path) {
          const delta = captionShift(path, dx, dy)
          return setDrag({ ...drag, delta, left: x + delta.x, bottom: height - delta.y })
        }
        const to = Math.round(height - dy)
        const bottom = rolling ? height : Math.max(0, Math.min(independent ? 100 : 90, Math.floor(100 - offsetHeight * share), to))
        const left = independent ? Math.max(0, Math.min(100, Math.round(x + dx))) : x
        setDrag({ ...drag, bottom, left })
      }}
      onPointerUp={(event) => {
        if (!drag || event.pointerId !== drag.pointer) return
        if (drag.bottom !== height || drag.left !== x) {
          const y = rolling ? style.y : 100 - drag.bottom
          if (drag.delta) onCaptionPosition?.(first.id, y, drag.left, drag.delta)
          else if (independent) onCaptionPosition?.(first.id, y, drag.left)
          else onCaptionHeight?.(drag.bottom)
        }
        setDrag(undefined)
      }}
      onPointerCancel={() => setDrag(undefined)}
      onLostPointerCapture={() => setDrag(undefined)}
    >
      {lines.map((line) => (
        <TextLine key={line.id} cut={cut} line={line} frame={frame - line.start} y={rolling ? 100 - height : 0} />
      ))}
    </div>
  )
}

function TextLine({ cut, line, frame, y }: { cut: MonitorProps['cut']; line: PlayedCaption; frame: number; y: number }) {
  const { font, size, color, outline, stroke, background } = textStyle(cut, line)
  const keys = useMemo(() => textKeys(line, cut.fps, size, y), [line, cut.fps, size, y])
  const pose = keys && textAt(keys, frame)
  const highlight = useMemo(() => highlightWords(line), [line])
  // Several spoken words may share a frame after a frame-rate change.
  let parts: ReactNode[] | undefined
  if (highlight) {
    let from = 0
    for (const word of highlight.spans) {
      if (word.start > frame) break
      if (word.end <= frame) continue
      parts ??= []
      parts.push(
        line.text.slice(from, word.from),
        <span key={word.from} className="film-monitor-highlight" style={{ color: highlight.color }}>
          {line.text.slice(word.from, word.to)}
        </span>,
      )
      from = word.to
    }
    if (parts) parts.push(line.text.slice(from))
  }
  return (
    <p
      className="film-monitor-text"
      style={{
        fontFamily: fonts[font],
        fontSize: `${size}cqh`,
        color,
        WebkitTextStroke: `${(stroke * 200) / 1080}cqh ${outline}`,
        background: background === 'none' ? undefined : background,
        opacity: pose?.opacity,
        transformOrigin: 'bottom center',
        transform: pose && `translateY(${pose.y - y}cqh) scale(${pose.scale})`,
      }}
    >
      {parts ?? line.text}
    </p>
  )
}
