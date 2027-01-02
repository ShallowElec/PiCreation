import type { ProjectDocument } from '@picreation/core'
import { clipsInCut } from '@picreation/kernel/shared/followCut'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type Ref } from 'react'
import { Lock } from '../icons'
import type { BoardRow } from './boardRows'
import { resolveShotMedia, ShotThumbImage } from './shotPresentation'
import './boardStrip.css'

interface Props {
  rows: readonly BoardRow[]
  selected: string
  doc: ProjectDocument
  editable: boolean
  onSelect(id: string): void
  onSetLength(id: string, text: string): void
}

const STEP = 0.5

type FrameProps = Omit<Props, 'rows'> & { row: BoardRow; rate: number; button?: Ref<HTMLButtonElement> }

/** Only the frame under the pointer redraws as the edge moves. The strip's scale still uses the saved lengths. */
function Frame({ row, rate, button, selected, doc, editable, onSelect, onSetLength }: FrameProps) {
  const { shot, index, num, linkedId, length } = row
  const { seconds, clips, inCut } = length
  const media = useMemo(() => resolveShotMedia(doc, shot, linkedId), [doc, shot, linkedId])
  const blocked = clips > 1 ? `剪辑中有 ${clips} 个片段，请在剪辑中调整` : !editable ? '仅查看：无法调整镜头时长' : undefined
  const tip = blocked ?? '拖动或按方向键调整时长'
  const drag = useRef<{ pointer: number; x: number; grip: HTMLElement } | null>(null)
  const [preview, setPreview] = useState<number>()
  const dragging = preview !== undefined
  const shown = preview ?? seconds
  const text = lengthText(shown)
  const minimum = Math.min(STEP, seconds)
  const shift = (steps: number) => Math.max(minimum, seconds + steps * STEP)
  const commit = (next: number) => {
    if (!blocked && next !== seconds) onSetLength(shot.id, lengthText(next))
  }
  const cancel = useCallback(() => {
    const start = drag.current
    if (!start) return
    drag.current = null
    if (start.grip.hasPointerCapture(start.pointer)) start.grip.releasePointerCapture(start.pointer)
    setPreview(undefined)
  }, [])
  // A save can replace the shot and clip objects during the next drag without changing either.
  const clip = dragging && inCut ? clipsInCut(doc, shot.id)?.[0]?.id : undefined
  useLayoutEffect(() => {
    if (!dragging) return
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('blur', cancel)
      cancel()
    }
  }, [cancel, dragging, clip, selected, index, shot.duration, shot.held, seconds, clips, inCut, editable, rate])
  const move = (event: PointerEvent, release: boolean) => {
    const start = drag.current
    if (!start || start.pointer !== event.pointerId) return
    const delta = event.clientX - start.x
    const next = shift(Math.sign(delta) * Math.round(Math.abs(delta) / (rate * STEP)))
    if (!release) return setPreview(next)
    cancel()
    commit(next)
  }
  const interrupted = (event: PointerEvent) => {
    if (drag.current?.pointer === event.pointerId) cancel()
  }
  return (
    <div className="board-strip-frame" style={{ '--strip-seconds': shown } as CSSProperties}>
      <button
        ref={button}
        type="button"
        className="board-strip-shot"
        tabIndex={button ? 0 : -1}
        aria-label={`切换到镜头 ${num}`}
        aria-description={text}
        aria-pressed={selected === shot.id}
        onClick={() => onSelect(shot.id)}
      >
        {media.url && <ShotThumbImage key={media.url} src={media.url} alt="" fallback="暂无画面" />}
        {media.kind === 'ref' && <span className="board-strip-reference">参考图</span>}
        <span className="board-strip-caption">
          <b>{num}</b>
          <span>{text}</span>
        </span>
      </button>
      <span
        role="spinbutton"
        className="board-strip-grip"
        tabIndex={button ? 0 : -1}
        aria-label={`调整镜头 ${num} 时长`}
        aria-valuemin={minimum}
        aria-valuenow={shown}
        aria-valuetext={text}
        aria-disabled={!!blocked}
        aria-description={tip}
        data-tip={dragging ? undefined : tip}
        onPointerDown={(event) => {
          if (blocked || drag.current || event.button > 0 || event.isPrimary === false) return
          event.preventDefault()
          const grip = event.currentTarget
          grip.focus({ preventScroll: true })
          grip.setPointerCapture(event.pointerId)
          drag.current = { pointer: event.pointerId, x: event.clientX, grip }
          setPreview(seconds)
        }}
        onPointerMove={(event) => move(event, false)}
        onPointerUp={(event) => move(event, true)}
        onPointerCancel={interrupted}
        onLostPointerCapture={interrupted}
        onBlur={cancel}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          const { key } = event
          if (key === 'Escape' && drag.current) cancel()
          else if (key === 'ArrowUp' || key === 'ArrowRight' || key === 'ArrowDown' || key === 'ArrowLeft') {
            if (!drag.current) commit(shift(key === 'ArrowUp' || key === 'ArrowRight' ? 1 : -1))
          } else return
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        {blocked && <Lock />}
      </span>
    </div>
  )
}

export function BoardStrip({ rows, ...props }: Props) {
  const strip = useRef<HTMLElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const requested = useRef<string | null>(null)
  const [width, setWidth] = useState(0)
  const at = rows.findIndex(({ shot }) => shot.id === props.selected)
  const total = rows.reduce((sum, { length }) => sum + length.seconds, 0)
  // Let a short sequence fill the strip, but keep a half-second easy to drag even in a long episode.
  const rate = Math.min(88, Math.max(40, width / (total || 1)))
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width))
    observer.observe(strip.current!)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    button.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (requested.current === props.selected) button.current?.focus({ preventScroll: true })
    requested.current = null
  }, [props.selected, at, rate])
  return (
    <section
      ref={strip}
      className="board-strip"
      aria-label="镜头胶片条"
      style={{ '--strip-rate': `${rate}px` } as CSSProperties}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const { key } = event
        let next: number
        if (key === 'ArrowLeft') next = at - 1
        else if (key === 'ArrowRight') next = at + 1
        else if (key === 'Home') next = 0
        else if (key === 'End') next = rows.length - 1
        else return
        event.preventDefault()
        event.stopPropagation()
        const row = rows[next]
        if (!row || next === at) return
        requested.current = row.shot.id
        props.onSelect(row.shot.id)
      }}
    >
      {rows.map((row, index) => (
        <Frame key={row.shot.id} {...props} row={row} rate={rate} button={index === Math.max(0, at) ? button : undefined} />
      ))}
    </section>
  )
}
