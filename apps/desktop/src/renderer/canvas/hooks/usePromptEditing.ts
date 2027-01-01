import { CARD_CHROME } from '@picreation/kernel/shared/layout'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { duration } from '../../motion'
import type { Rect } from '../camera'
import { clearOfPanel, freeOf, intersects, TOOLBAR_EDGE } from '../geometry'
import { MOVE_REST, type View } from '../view'

/** Which side of its picture a card's open part stands at: over it where the picture leaves no side free. */
type Side = 'under' | 'above' | 'left' | 'right' | 'over'
/** Those measured from the picture's top edge; the others, from its foot. */
const ALONG: ReadonlySet<Side> = new Set(['above', 'left', 'right'])
/** Where it stands: `h` is how far it may grow there, and `whole` that it shows all it holds. */
export interface Dock extends Rect {
  side: Side
  whole: boolean
}

/**
 * Where a card's open part `size` goes in `room`, on screen, clear of its `media`, its `title` and the `toolbar`: the
 * side with the most room for it, else over the picture, clear of its result `strip`. It stays at the side it is at,
 * `present`, while that holds it whole, or while no other does and none is half as large again.
 */
export function dock(
  room: Rect,
  { media, title, toolbar, strip }: Record<'media' | 'title', DOMRect> & Record<'toolbar' | 'strip', DOMRect | undefined>,
  size: { w: number; h: number },
  present?: Side,
): Dock {
  const { x: left, y: top } = room
  const right = left + room.w
  const bottom = top + room.h
  const slots: (Dock & { area: number })[] = []
  const offer = (side: Side, x1: number, y1: number, x2: number, y2: number) => {
    const w = Math.min(size.w, x2 - x1)
    const h = Math.min(size.h, y2 - y1)
    if (w < Math.min(200, room.w) || h < Math.min(100, room.h)) return
    const x = Math.max(x1, Math.min(media.left, x2 - w))
    const y = Math.max(y1, Math.min(media.bottom, y2 - h))
    slots.push({ side, x, y, w, h: y2 - y, area: w * h, whole: w * h >= size.w * size.h })
  }
  offer('under', left, Math.max(top, media.bottom + 6, (toolbar?.bottom ?? 0) + 6), right, bottom)
  offer('above', left, top, right, Math.min(bottom, title.top - 8, (toolbar?.top ?? Infinity) - 8))
  offer('left', left, top, Math.min(right, media.left - 10, (toolbar?.left ?? Infinity) - 10), bottom)
  offer('right', Math.max(left, media.right + 10, (toolbar?.right ?? 0) + 10), top, right, bottom)
  if (!slots.some((s) => s.whole)) {
    const start = Math.max(top, (toolbar?.bottom ?? 0) + 6)
    offer('over', left, start, right, Math.min(bottom, (strip?.top ?? Infinity) - 8))
    if (strip) offer('over', left, Math.max(start, strip.bottom + 8), right, bottom)
  }
  const most = (among: typeof slots) =>
    among.reduce<(typeof slots)[number] | undefined>((a, b) => (a && a.area >= b.area ? a : b), undefined)
  const best = most(slots)
  const kept = most(slots.filter((s) => s.side === present))
  const stays = kept && best && (kept.whole || (!best.whole && best.area < kept.area * 1.5))
  const { area: _, ...at } = (stays ? kept : best) ?? { ...room, side: 'over' as const, whole: false, area: 0 }
  return at
}

/** How a card opens and closes: as the app's other panels unfold. */
const SLIDE = { ms: 200, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>

/** Moves `body` from where it was on screen, `from`, to where it is laid out now, in one movement and at once without motion. */
function slide(body: HTMLElement, from: Box): Animation | undefined {
  const ms = duration('unfold', SLIDE.ms)
  const to = body.getBoundingClientRect()
  if (!ms || !to.width) return
  const scale = to.width / body.offsetWidth
  const zoom = body.parentElement!.getBoundingClientRect().width / body.parentElement!.offsetWidth
  const size = (box: Box) => ({
    width: `${box.width / scale}px`,
    height: `${box.height / scale}px`,
    boxSizing: 'border-box' as const,
    overflow: 'hidden',
  })
  return body.animate(
    [
      { ...size(from), translate: `${(from.left - to.left) / zoom}px ${(from.top - to.top) / zoom}px` },
      { ...size(to), translate: '0px 0px' },
    ],
    { duration: ms, easing: SLIDE.easing },
  )
}

/** What `follow` is told of as it keeps a card's open part in place. */
interface Followed {
  /** The camera or a card may have moved, or something may have opened over the canvas: whether its place still fits is looked at again. */
  settle(): void
  stop(closes: boolean): void
}

/**
 * Keeps what is written on a card, `body`, in the window: under its picture where that has room, else clear of it. Moves
 * the footer, never the focused textarea: moving it between parents would submit its draft and break composition. While
 * the camera moves or a gesture is under way (`still`) it goes with its card, and after that it takes another place only
 * if the one it has no longer holds it, so it never changes sides under the hand.
 */
function follow(canvas: HTMLElement, view: View, body: HTMLElement, leave: () => void, opens: boolean, still: () => boolean): Followed {
  const card = body.closest<HTMLElement>('.card2d')!
  const media = card.querySelector<HTMLElement>('.card2d-media')!
  const line = body.querySelector<HTMLElement>('.card2d-line')!
  // A workflow that takes no words has no field.
  const field = line.querySelector<HTMLTextAreaElement>('.card2d-field') ?? line
  const controls = line.nextElementSibling
  // What is written in the picture's place stays there while it is in the window.
  const inPlace = body.classList.contains('in-place')
  const style = getComputedStyle(field)
  const words = field !== line
  const leading = words ? parseFloat(style.lineHeight) : 1
  const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
  const expanded = words ? 7 * leading + padding : line.offsetHeight
  let [head, after, summary, rest] = [0, 0, 0, 0]
  let sliding: Animation | undefined
  let last: Box = body.getBoundingClientRect()
  // The rows around the field as they rest under the picture: recipes have different inputs and controls, which change
  // while the card is open.
  const measure = () => {
    if (['beside', 'docked'].includes(body.dataset.prompt ?? '')) return
    const base = body.getBoundingClientRect()
    const scale = base.width / body.offsetWidth
    const text = field.getBoundingClientRect()
    head = Math.round((text.top - base.top) / scale)
    after = Math.round((base.bottom - text.bottom) / scale)
    summary = Math.round((line.getBoundingClientRect().bottom - text.bottom) / scale)
    rest = base.height / scale
  }
  const set = (key: string, n: number) => body.style.setProperty(`--prompt-${key}`, `${n}px`)
  const clear = () => {
    delete body.dataset.prompt
    for (const key of ['room', 'left', 'right', 'tray', 'x', 'y', 'width', 'height', 'scale']) body.style.removeProperty(`--prompt-${key}`)
  }
  // Where it stands while docked: its side, and how far on screen it is from the picture's edge there.
  let held: { side: Side; x: number; y: number; scale: number } | undefined
  /** Puts it where `held` says at the camera's zoom, which then leaves both its size on screen and its gap to the picture. */
  const hold = () => {
    if (!held) return
    const zoom = media.getBoundingClientRect().width / media.offsetWidth
    set('x', held.x / zoom + (held.side === 'right' ? media.offsetWidth : 0))
    set('y', held.y / zoom - (ALONG.has(held.side) ? media.offsetHeight : 0))
    body.style.setProperty('--prompt-scale', String(held.scale / zoom))
  }
  /**
   * Where it goes in `room`, on screen: whether it shows whole there, and what puts it there. `anew` forgets where it
   * is, as for a card just opened.
   */
  const seek = (room: Rect, anew: boolean): { whole: boolean; put(): void } => {
    const box = media.getBoundingClientRect()
    const zoom = box.width / media.offsetWidth
    const right = room.x + room.w
    const foot = [...canvas.querySelectorAll('.zoom-cluster, .minimap.open .minimap-map')].map((el) => el.getBoundingClientRect())
    const bar = canvas.querySelector('.toolbar2d .bar')?.getBoundingClientRect()
    const title = card.querySelector('.card2d-title')!.getBoundingClientRect()
    const strip = media.querySelector('.card2d-over')?.getBoundingClientRect()
    const floor = (x1: number, x2: number) => {
      let y = room.y + room.h
      for (const r of foot) if (r.left < x2 && r.right > x1) y = Math.min(y, r.top - 4)
      if (bar && bar.bottom > box.bottom && bar.left < x2 && bar.right > x1) y = Math.min(y, bar.top - 4)
      return y
    }
    const docked = !anew && body.dataset.prompt === 'docked' ? held : undefined
    if (docked) {
      const r = body.getBoundingClientRect()
      const at = { x: r.left, y: r.top, w: r.width, h: r.height }
      const covers = [bar, title, docked.side === 'over' ? strip : box].flatMap((c) => c ?? [])
      if (
        r.left >= room.x - 1 &&
        r.right <= right + 1 &&
        r.top >= room.y - 1 &&
        r.bottom <= floor(r.left, r.right) + 1 &&
        body.scrollHeight <= body.clientHeight + 1 &&
        !covers.some((c) => intersects(at, { x: c.left, y: c.top, w: c.width, h: c.height }))
      )
        return { whole: true, put: () => undefined }
    }
    const k = Math.max(0.8, Math.min(1, zoom))
    const slot = () =>
      dock(
        { ...room, h: floor(room.x, right) - room.y },
        { media: box, title, toolbar: bar, strip },
        {
          w: Math.min(420, Math.max(280, media.offsetWidth)) * k,
          h: Math.max(head + expanded + after + 12, body.dataset.prompt === 'docked' ? body.scrollHeight : 0) * k,
        },
        docked?.side,
      )
    const kept = docked && slot()
    const stays = kept?.whole && kept.side === docked?.side
    const available = (x1: number, x2: number) => (floor(x1, x2) - box.bottom) / zoom - head
    const fits = !stays && zoom >= 0.65 && box.left >= room.x && box.right <= right && box.bottom >= room.y
    if (inPlace && fits && box.top >= room.y && box.top + rest * zoom <= floor(box.left, box.right)) {
      return {
        whole: true,
        put: () => {
          clear()
          held = undefined
        },
      }
    }
    let height = fits && !inPlace ? available(box.left, box.right) - after : 0
    let tray: Record<string, number> | undefined
    // A short footer can keep the buttons beside the field if that space is not already another card's.
    if (
      fits &&
      words &&
      !inPlace &&
      height < expanded &&
      controls?.matches('.card2d-controls') &&
      height + after - summary - 5 >= expanded
    ) {
      let start = room.x
      let end = right
      for (const other of canvas.querySelectorAll('.card2d-box')) {
        if (card.contains(other)) continue
        const r = other.getBoundingClientRect()
        if (r.bottom <= box.bottom || r.top >= room.y + room.h) continue
        if (r.right <= box.left) start = Math.max(start, r.right)
        if (r.left >= box.right) end = Math.min(end, r.left)
      }
      const reach = (gap: number) => Math.max(0, Math.min(140, Math.floor((gap - 10) / zoom)))
      const before = reach(box.left - start)
      const beyond = reach(end - box.right)
      const w = Math.min(256, media.offsetWidth + before + beyond - 246)
      const beside = available(box.left - before * zoom, box.right + beyond * zoom) - summary - 5
      if (w >= 222 && beside >= expanded) {
        tray = { left: before, right: beyond, tray: w }
        height = beside
      }
    }
    const at = height < expanded ? (kept ?? slot()) : undefined
    return {
      whole: at?.whole ?? true,
      put: () => {
        held = at && {
          side: at.side,
          x: at.x - (at.side === 'right' ? box.right : box.left),
          y: at.y - (ALONG.has(at.side) ? box.top : box.bottom),
          scale: k,
        }
        hold()
        const sizes = at ? { width: at.w / k, height: at.h / k } : tray
        for (const [key, n] of Object.entries(sizes ?? {})) set(key, n)
        set('room', Math.max(7, Math.floor((height - padding) / leading)) * leading + padding)
        body.dataset.prompt = at ? 'docked' : tray ? 'beside' : 'below'
      },
    }
  }
  /** Places it in the window, clear of 更多参数, and of the conversation with 小派 where it shows whole beside that. */
  const place = (anew: boolean) => {
    if (!field.isConnected || !media.offsetWidth) return leave()
    measure()
    const viewport = canvas.getBoundingClientRect()
    const panel = canvas.querySelector<HTMLElement>(':scope > .inspector')
    const room = clearOfPanel(
      { w: viewport.width, h: viewport.height },
      TOOLBAR_EDGE,
      panel && { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight },
    )
    room.x += viewport.left
    room.y += viewport.top
    // The rail stays in the window while the stage slides home. Reserve its width in the canvas's coordinates;
    // a draft from the model library can already have focus before the slide finishes.
    const rail = canvas.ownerDocument.querySelector('.rail')?.getBoundingClientRect()
    if (rail) {
      const x = Math.max(room.x, viewport.left + rail.right + 8)
      room.w -= x - room.x
      room.x = x
    }
    // A conversation on its way out covers nothing by the time this has moved.
    const talk = canvas.ownerDocument.querySelector('.ask-panel:not(:has(> .agent-line[inert]))')?.getBoundingClientRect()
    const gap = TOOLBAR_EDGE.gap
    const free = talk?.height
      ? freeOf(room, [{ x: talk.left - gap, y: talk.top - gap, w: talk.width + 2 * gap, h: talk.height + 2 * gap }])
      : room
    const beside = free.w > 0 && free.h > 0 ? seek(free, anew) : undefined
    const to = beside && (beside.whole || free === room) ? beside : seek(room, anew)
    to.put()
    last = body.getBoundingClientRect()
  }
  // The app brings a card just opened or begun into sight itself (`useEditMode`): where that leaves it is its first place.
  let brought = view.brought
  let arriving = view.heading !== view.camera
  let frame = 0
  let resting: ReturnType<typeof setTimeout> | undefined
  const settle = () => {
    clearTimeout(resting)
    resting = undefined
    if (!still()) return hold()
    // Each has it looked at again as it ends: a slide, and a glide of the camera by its last move.
    if (sliding?.playState === 'running' || view.heading !== view.camera) return
    const was = [body.dataset.prompt, held?.side, held?.x, held?.y].join()
    const from = body.getBoundingClientRect()
    place(arriving || view.brought !== brought)
    arriving = false
    brought = view.brought
    const docks = [was.split(',')[0], body.dataset.prompt].includes('docked')
    if (live && docks && was !== [body.dataset.prompt, held?.side, held?.x, held?.y].join()) go(from)
  }
  const check = () => {
    if (resting === undefined) settle()
  }
  const go = (from: Box) => {
    sliding = slide(body, from)
    // What was asked for meanwhile is measured once it stands.
    if (sliding) sliding.onfinish = check
  }
  const moved = () => {
    hold()
    last = body.getBoundingClientRect()
    clearTimeout(resting)
    resting = setTimeout(settle, MOVE_REST)
  }
  const resize = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(check)
  })
  for (const el of [canvas, media, body, field, controls, canvas.ownerDocument.querySelector('.ask-panel')]) if (el) resize.observe(el)
  // The world transform changes without resizing the card. Read it after all camera listeners have applied it.
  let live = true
  const unsubscribe = view.subscribe(() => queueMicrotask(() => live && moved()))
  place(true)
  if (opens && !inPlace) {
    const { left, bottom, width } = media.getBoundingClientRect()
    go({ left, top: bottom, width, height: (CARD_CHROME.bottom * width) / media.offsetWidth })
  }
  const stop = (closes: boolean) => {
    live = false
    unsubscribe()
    resize.disconnect()
    cancelAnimationFrame(frame)
    clearTimeout(resting)
    // Before the boxes are read again: from where it is now, if it was still on its way.
    sliding?.cancel()
    clear()
    if (closes && !inPlace && body.isConnected) slide(body, last)
  }
  return { settle: check, stop }
}

/**
 * Only the active card follows the camera: the one written in, whose editor must survive a zoom through the compact
 * tier and which is returned, and the one open, `open`, with or without the keys. `still` while no gesture is under way;
 * `over` changes as what stands over the canvas opens or closes.
 */
export function usePromptEditing(
  view: View,
  rootRef: RefObject<HTMLElement | null>,
  open: string | null,
  still: boolean,
  over: string,
): string | null {
  const [writing, setWriting] = useState<string | null>(null)
  const active = useRef<Followed & { body: HTMLElement }>(undefined)
  const opened = useRef(open)
  opened.current = open
  const stands = useRef(still)
  stands.current = still
  const leave = useCallback((closes = false) => {
    active.current?.stop(closes)
    active.current = undefined
    setWriting(null)
  }, [])
  const start = useCallback(
    (body: HTMLElement, opens: boolean) => {
      if (!rootRef.current || active.current?.body === body) return
      active.current?.stop(false)
      active.current = { body, ...follow(rootRef.current, view, body, leave, opens, () => stands.current) }
    },
    [view, rootRef, leave],
  )
  useLayoutEffect(() => {
    const canvas = rootRef.current
    if (!canvas) return
    const enter = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLTextAreaElement) || !target.matches('.card2d-line .card2d-field')) return
      const body = target.closest<HTMLElement>('.card2d-body')!
      setWriting(body.closest<HTMLElement>('[data-node]')?.dataset.node ?? null)
      start(body, false)
    }
    const blur = ({ relatedTarget }: FocusEvent) => {
      // A chip or Restore must not move between pointerdown and click.
      if (!active.current || (relatedTarget instanceof Node && active.current.body.contains(relatedTarget))) return
      if (opened.current === null) leave()
      else setWriting(null)
    }
    canvas.addEventListener('focusin', enter)
    canvas.addEventListener('focusout', blur)
    return () => {
      leave()
      canvas.removeEventListener('focusin', enter)
      canvas.removeEventListener('focusout', blur)
    }
  }, [rootRef, start, leave])
  useLayoutEffect(() => {
    const body = open && rootRef.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(open)}"] .card2d-body.open`)
    if (!body) return
    start(body, true)
    return () => {
      if (active.current?.body === body) leave(true)
    }
  }, [open, rootRef, start, leave])
  useEffect(() => active.current?.settle(), [still, over])
  return writing
}
