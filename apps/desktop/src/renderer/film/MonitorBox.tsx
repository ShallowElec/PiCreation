import type { Box } from '@picreation/kernel/shared/finish'
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Close } from '../icons'

const initial: Box = [0.25, 0.25, 0.75, 0.75]
const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n))
const point = (event: PointerEvent, rect: DOMRect) =>
  [clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height)] as const

function move([left, top, right, bottom]: Box, dx: number, dy: number): Box {
  const x = clamp(dx, -left, 1 - right)
  const y = clamp(dy, -top, 1 - bottom)
  return [left + x, top + y, right + x, bottom + y]
}

interface Drag {
  pointer: number
  screen: DOMRect
  anchor: readonly [number, number]
  moving: Box | undefined
}

function drawn({ screen, anchor: [x, y], moving }: Drag, event: PointerEvent): Box {
  const [u, v] = point(event, screen)
  return moving ? move(moving, u - x, v - y) : [Math.min(u, x), Math.min(v, y), Math.max(u, x), Math.max(v, y)]
}

interface BoxProps {
  active: boolean
  box: Box | undefined
  onBox?(box: Box | undefined): void
}

/** The target covers the composed programme, not the surrounding monitor or any one transformed source. */
export function MonitorBox({ active, box, onBox }: BoxProps) {
  const target = useRef<HTMLButtonElement>(null)
  const drag = useRef<Drag | null>(null)
  const [draft, setDraft] = useState<Box>()
  const editing = active && !!onBox
  const cancel = () => {
    drag.current = null
    setDraft(undefined)
  }
  useLayoutEffect(() => {
    if (editing) target.current?.focus({ preventScroll: true })
    else cancel()
  }, [editing])

  const begin = (event: PointerEvent, moving?: Box, anchor?: [number, number]) => {
    const button = target.current
    if (!button || event.button !== 0 || drag.current) return
    const screen = button.getBoundingClientRect()
    if (!screen.width || !screen.height) return
    event.preventDefault()
    event.stopPropagation()
    button.focus({ preventScroll: true })
    button.setPointerCapture(event.pointerId)
    drag.current = { pointer: event.pointerId, screen, anchor: anchor ?? point(event, screen), moving }
  }
  const gesture = (event: PointerEvent) => {
    const start = drag.current
    if (!start || start.pointer !== event.pointerId) return
    if (event.type === 'pointermove' && event.buttons) return setDraft(drawn(start, event))
    cancel()
    if (event.type !== 'pointerup') return
    const next = drawn(start, event)
    if ((next[2] - next[0]) * start.screen.width >= 3 && (next[3] - next[1]) * start.screen.height >= 3) onBox?.(next)
  }
  const region = draft ?? box
  const [left, top, right, bottom] = region ?? initial
  const key = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const x = (Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft')) / 100
    const y = (Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')) / 100
    if (x || y) {
      if (!drag.current)
        setDraft(event.shiftKey ? [left, top, clamp(right + x, left + 0.01), clamp(bottom + y, top + 0.01)] : move(region ?? initial, x, y))
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (!drag.current && !event.repeat) onBox?.(region ?? initial)
    } else if (event.key === 'Escape' && (draft || drag.current)) cancel()
    else if (event.key === 'Escape' || event.key === 'Delete' || event.key === 'Backspace') onBox?.(undefined)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  const area = (
    <span
      className={`film-box-area${region ? '' : ' suggested'}`}
      style={{ left: `${left * 100}%`, top: `${top * 100}%`, width: `${(right - left) * 100}%`, height: `${(bottom - top) * 100}%` }}
      onPointerDown={(event) => begin(event, region)}
    >
      {editing &&
        region &&
        ['nw', 'ne', 'sw', 'se'].map((corner) => (
          <span
            key={corner}
            className={`film-monitor-corner ${corner}`}
            onPointerDown={(event) => begin(event, undefined, [corner.endsWith('w') ? right : left, corner.startsWith('n') ? bottom : top])}
          />
        ))}
    </span>
  )
  const clear = box ? '清除画面选框' : '取消框选'
  return (
    <div className="film-box-tool">
      {editing ? (
        <button
          ref={target}
          type="button"
          className="film-box-target"
          aria-label="框选画面区域"
          aria-description="拖动画框，方向键移动，Shift 加方向键调整大小，回车确认，Esc 取消，删除键清除"
          onPointerDown={(event) => begin(event)}
          onPointerMove={gesture}
          onPointerUp={gesture}
          onPointerCancel={gesture}
          onLostPointerCapture={gesture}
          onKeyDown={key}
          onClick={(event) => {
            if (event.detail === 0) onBox(region ?? initial)
          }}
        >
          {area}
          <span className="film-box-hint" role="status">
            {region ? region.map((n) => `${Math.round(n * 100)}%`).join(' · ') : '拖动画框'}
            <span>方向键移动 · Shift 调整大小 · 回车确认</span>
          </span>
        </button>
      ) : (
        area
      )}
      {onBox && (
        <button className="film-box-clear" type="button" aria-label={clear} data-tip={clear} onClick={() => onBox(undefined)}>
          <Close />
        </button>
      )}
    </div>
  )
}
