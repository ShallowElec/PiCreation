import { useLayoutEffect, useState, type RefObject } from 'react'
import type { Rect } from '../camera'
import { clearOfPanel, TOOLBAR_EDGE } from '../geometry'
import type { View } from '../view'

/** Prefer the nearest clear side of the media. At high zoom it can fill the window; keep its result strip clear then. */
function dock(
  room: Rect,
  media: DOMRect,
  title: DOMRect,
  toolbar: DOMRect | undefined,
  strip: DOMRect | undefined,
  width: number,
  height: number,
): Rect {
  const { x: left, y: top } = room
  const right = left + room.w
  const bottom = top + room.h
  let best = room
  let area = 0
  const offer = (x1: number, y1: number, x2: number, y2: number) => {
    const w = Math.min(width, x2 - x1)
    const h = Math.min(height, y2 - y1)
    if (w < Math.min(200, room.w) || h < Math.min(100, room.h) || w * h <= area) return
    area = w * h
    const x = Math.max(x1, Math.min(media.left, x2 - w))
    const y = Math.max(y1, Math.min(media.bottom, y2 - h))
    best = { x, y, w, h: y2 - y }
  }
  offer(left, Math.max(top, media.bottom + 6, (toolbar?.bottom ?? 0) + 6), right, bottom)
  offer(left, top, right, Math.min(bottom, title.top - 8, (toolbar?.top ?? Infinity) - 8))
  offer(left, top, Math.min(right, media.left - 10, (toolbar?.left ?? Infinity) - 10), bottom)
  offer(Math.max(left, media.right + 10, (toolbar?.right ?? 0) + 10), top, right, bottom)
  if (area < width * height) {
    const start = Math.max(top, (toolbar?.bottom ?? 0) + 6)
    offer(left, start, right, Math.min(bottom, (strip?.top ?? Infinity) - 8))
    if (strip) offer(left, Math.max(start, strip.bottom + 8), right, bottom)
  }
  return best
}

/** Move the footer, never the focused textarea: moving it between parents would submit its draft and break composition. */
function follow(canvas: HTMLElement, view: View, field: HTMLTextAreaElement, body: HTMLElement, leave: () => void) {
  const card = body.closest<HTMLElement>('.card2d')!
  const media = card.querySelector<HTMLElement>('.card2d-media')!
  const line = field.closest<HTMLElement>('.card2d-line')!
  const controls = line.nextElementSibling
  const style = getComputedStyle(field)
  const leading = parseFloat(style.lineHeight)
  const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
  const expanded = 7 * leading + padding
  // Measure the resting rows once. Different recipes have different inputs and one or two rows of controls.
  const base = body.getBoundingClientRect()
  const scale = base.width / body.offsetWidth
  const text = field.getBoundingClientRect()
  const head = Math.round((text.top - base.top) / scale)
  const after = Math.round((base.bottom - text.bottom) / scale)
  const summary = Math.round((line.getBoundingClientRect().bottom - text.bottom) / scale)
  const set = (key: string, n: number) => body.style.setProperty(`--prompt-${key}`, `${n}px`)
  const place = () => {
    if (!field.isConnected || !media.offsetWidth) return leave()
    const box = media.getBoundingClientRect()
    const zoom = box.width / media.offsetWidth
    const viewport = canvas.getBoundingClientRect()
    const panel = canvas.querySelector<HTMLElement>(':scope > :is(.inspector, .inspector-tab)')
    const room = clearOfPanel(
      { w: viewport.width, h: viewport.height },
      TOOLBAR_EDGE,
      panel && { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight },
    )
    room.x += viewport.left
    room.y += viewport.top
    const right = room.x + room.w
    const bottom = room.y + room.h
    // The rail stays in the window while the stage slides home. Reserve its width in the canvas's coordinates;
    // a draft from the model library can already have focus before the slide finishes.
    const rail = canvas.ownerDocument.querySelector('.rail')?.getBoundingClientRect()
    if (rail) room.x = Math.max(room.x, viewport.left + rail.right + 8)
    const foot = [...canvas.querySelectorAll('.zoom-cluster, .minimap.open .minimap-map')].map((el) => el.getBoundingClientRect())
    const bar = canvas.querySelector('.toolbar2d .bar')?.getBoundingClientRect()
    const floor = (x1: number, x2: number) => {
      let y = bottom
      for (const r of foot) if (r.left < x2 && r.right > x1) y = Math.min(y, r.top - 4)
      if (bar && bar.bottom > box.bottom && bar.left < x2 && bar.right > x1) y = Math.min(y, bar.top - 4)
      return y
    }
    const available = (x1: number, x2: number) => (floor(x1, x2) - box.bottom) / zoom - head
    const fits = zoom >= 0.65 && box.left >= room.x && box.right <= right && box.bottom >= room.y
    let height = fits ? available(box.left, box.right) - after : 0
    let layout = 'below'
    // A short footer can keep the buttons beside the field if that space is not already another card's.
    if (fits && height < expanded && controls?.matches('.card2d-controls') && height + after - summary - 5 >= expanded) {
      let start = room.x
      let end = right
      for (const other of canvas.querySelectorAll('.card2d-box')) {
        if (card.contains(other)) continue
        const r = other.getBoundingClientRect()
        if (r.bottom <= box.bottom || r.top >= bottom) continue
        if (r.right <= box.left) start = Math.max(start, r.right)
        if (r.left >= box.right) end = Math.min(end, r.left)
      }
      const reach = (gap: number) => Math.max(0, Math.min(140, Math.floor((gap - 10) / zoom)))
      const before = reach(box.left - start)
      const beyond = reach(end - box.right)
      const tray = Math.min(256, media.offsetWidth + before + beyond - 246)
      const beside = available(box.left - before * zoom, box.right + beyond * zoom) - summary - 5
      if (tray >= 222 && beside >= expanded) {
        layout = 'beside'
        set('left', before)
        set('right', beyond)
        set('tray', tray)
        height = beside
      }
    }
    if (height < expanded) {
      const k = Math.max(0.8, Math.min(1, zoom))
      const measured = body.dataset.prompt === 'docked' ? body.scrollHeight : 0
      const slot = dock(
        { x: room.x, y: room.y, w: right - room.x, h: floor(room.x, right) - room.y },
        box,
        card.querySelector('.card2d-title')!.getBoundingClientRect(),
        bar,
        media.querySelector('.card2d-over')?.getBoundingClientRect(),
        Math.min(420, Math.max(280, media.offsetWidth)) * k,
        Math.max(head + expanded + after + 12, measured) * k,
      )
      layout = 'docked'
      set('x', (slot.x - box.left) / zoom)
      set('y', (slot.y - box.bottom) / zoom)
      set('width', slot.w / k)
      set('height', slot.h / k)
      body.style.setProperty('--prompt-scale', String(k / zoom))
    }
    set('room', Math.max(7, Math.floor((height - padding) / leading)) * leading + padding)
    body.dataset.prompt = layout
  }
  let frame = 0
  const resize = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(place)
  })
  for (const el of [canvas, media, body, field, controls]) if (el) resize.observe(el)
  // The world transform changes without resizing the card. Read it after all camera listeners have applied it.
  const unsubscribe = view.subscribe(() => queueMicrotask(() => body.dataset.prompt && place()))
  place()
  return () => {
    unsubscribe()
    resize.disconnect()
    cancelAnimationFrame(frame)
    delete body.dataset.prompt
    for (const key of ['room', 'left', 'right', 'tray', 'x', 'y', 'width', 'height', 'scale']) body.style.removeProperty(`--prompt-${key}`)
  }
}

/** Only the active card follows the camera. Its editor must survive a zoom through the compact tier. */
export function usePromptEditing(view: View, rootRef: RefObject<HTMLElement | null>): string | null {
  const [writing, setWriting] = useState<string | null>(null)
  useLayoutEffect(() => {
    const canvas = rootRef.current
    if (!canvas) return
    let active: { body: HTMLElement; stop(): void } | undefined
    const leave = () => {
      active?.stop()
      active = undefined
      setWriting(null)
    }
    const enter = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLTextAreaElement) || !target.matches('.card2d-line .card2d-field')) return
      const body = target.closest<HTMLElement>('.card2d-body')!
      if (active?.body === body) return
      active?.stop()
      setWriting(body.closest<HTMLElement>('[data-node]')?.dataset.node ?? null)
      active = { body, stop: follow(canvas, view, target, body, leave) }
    }
    const blur = ({ relatedTarget }: FocusEvent) => {
      // A chip or Restore must not move between pointerdown and click.
      if (active && !(relatedTarget instanceof Node && active.body.contains(relatedTarget))) leave()
    }
    canvas.addEventListener('focusin', enter)
    canvas.addEventListener('focusout', blur)
    return () => {
      active?.stop()
      canvas.removeEventListener('focusin', enter)
      canvas.removeEventListener('focusout', blur)
    }
  }, [view, rootRef])
  return writing
}
