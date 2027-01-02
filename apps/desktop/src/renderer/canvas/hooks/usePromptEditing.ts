import { CARD_CHROME } from '@picreation/kernel/shared/layout'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { duration } from '../../motion'
import type { Rect } from '../camera'
import { clearOfPanel, intersects, TOOLBAR_EDGE } from '../geometry'
import { MOVE_REST, type View } from '../view'

/**
 * Where a card's open part stands: in its picture's `place`, as what has none yet is written, at one of the picture's
 * sides, or over the picture where no side is free.
 */
type Side = 'place' | 'under' | 'right' | 'left' | 'over'
type Conversation = Rect & { maxHeight: number }
/** Where it stands on screen: `h` is how far it may grow there, and `whole` that it shows all it has to. */
export interface Dock extends Rect {
  side: Side
  whole: boolean
}

/** How wide it is on screen: as its card, but never too narrow to work in nor wider than its rows fill. */
const WIDTH = { min: 320, max: 440 }
/** What it stands off its picture: under it, and at its sides, where the picture's ports are. */
const GAP = { under: 6, side: 16 }
/** One that covers no more of other cards than this part of itself covers none: their shadows and ports. */
const TOUCHES = 0.05

const shared = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

/**
 * Where a card's open part goes in `room`, on screen, `w` wide, with room for `need` or all its words (`full`) if
 * taller, clear of `blocks`, and of the `soft` and `passing` ones too where there is room for that, with a line if need
 * be. Under its `media` first, else at the side where it covers the least of the `others`; over the picture, clear of
 * its result `strip`, last. With `inPlace` it goes where its empty picture is before that. It stays where it is,
 * `present`, while that has `keep` for it, and else at that side. `keyed`, as the person writes in it, it stays there
 * however its words grow, until something else leaves it less than `least` there: Enter pays the price it shows, which
 * must be in sight.
 */
export function dock(
  room: Rect,
  {
    media,
    blocks,
    soft,
    talk,
    passing = [],
    others,
    strip,
    inPlace = false,
  }: {
    media: Rect
    blocks: readonly Rect[]
    soft: readonly Rect[]
    talk?: Conversation | undefined
    passing?: readonly Rect[]
    others: readonly Rect[]
    strip?: Rect | undefined
    inPlace?: boolean
  },
  size: { w: number; need: number; full: number; keep: number; least: number },
  present?: { side: Side; x: number; y: number; keyed?: boolean },
): Dock {
  const w = Math.min(size.w, room.w)
  // A short prompt must have room to grow before focus pins it to this spot.
  const preferred = Math.max(size.need, size.full)
  const within = (x: number) => Math.max(room.x, Math.min(x, room.x + room.w - w))
  /** At `x`, as near to `y` as the gaps between `away` leave, no lower than `last`; none of them holds it, or is next to the picture. */
  const spot = (side: Side, x: number, y: number, away: readonly Rect[], least: number, last = Infinity) => {
    if (x < room.x - 1 || x + w > room.x + room.w + 1) return []
    const inWay = away.filter((r) => r.x < x + w && r.x + r.w > x).sort((a, b) => a.y - b.y)
    const gaps: [number, number][] = []
    let from = room.y
    for (const r of [...inWay, { x: 0, y: room.y + room.h, w: 0, h: 0 }]) {
      if (r.y > from) gaps.push([from, Math.min(r.y, room.y + room.h)])
      from = Math.max(from, r.y + r.h)
    }
    return gaps.flatMap(([top, foot]): (Dock & { off: number })[] => {
      const h = Math.min(preferred, foot - top)
      if (h < least) return []
      // Under its picture it can only be lower.
      const at = side === 'under' ? Math.max(top, y) : Math.max(top, Math.min(y, foot - Math.min(h, size.need)))
      if (at > last || foot - at < least) return []
      // As much of it as it may grow to shows, where it can move up for that without leaving its place.
      const up = side === 'under' ? at : Math.max(top, Math.min(at, foot - h))
      return [{ side, x, y: up, w, h: foot - up, whole: foot - up >= size.need, off: Math.abs(up - y) }]
    })
  }
  const nearest = <T extends { off: number }>(among: T[]) => among.reduce<T | undefined>((a, b) => (a && a.off <= b.off ? a : b), undefined)
  const below = media.y + media.h
  const offers = (away: readonly Rect[], least: number) => {
    // At either end of its picture: whatever hangs over one may leave the other free.
    const foot = [within(media.x), within(media.x + media.w - w)].flatMap((x) =>
      // What hangs just under the picture, as its toolbar does, is gone below; anything further down is in the way.
      spot('under', x, below + GAP.under, away, least, below + 64),
    )
    const at = [
      inPlace && nearest(spot('place', within(media.x), media.y, away, least, below)),
      below + GAP.under >= room.y && nearest(foot),
      nearest(spot('right', media.x + media.w + GAP.side, media.y, away, least, below)),
      nearest(spot('left', media.x - GAP.side - w, media.y, away, least, below)),
    ]
    return at.flatMap((d) => d || [])
  }
  /** The part of it over other cards, and of two that cover as much, less for the one that shows all its words. */
  const covers = (d: Dock) => {
    const r = { ...d, h: Math.min(d.h, size.full) }
    const part = others.reduce((sum, o) => sum + shared(r, o), 0) / (r.w * r.h)
    return (part < TOUCHES ? 0 : part) + (d.h < size.full ? 0.001 : 0)
  }
  const over = (away: readonly Rect[], least: number) => {
    // A free spot can slide right until it meets an obstacle or the window's edge.
    const clear = strip ? [...away, strip] : away
    for (const x of [media.x, ...clear.map((r) => r.x - w), room.x + room.w - w]) {
      const spots = spot('over', within(x), below - size.need, clear, least)
      if (spots.length) return spots
    }
    return []
  }
  /** How high it can be just where it is, its words grown or not. */
  const highAt = ({ y }: { y: number }, x: number, away: readonly Rect[]) => {
    const inWay = away.filter((r) => r.x < x + w && r.x + r.w > x && r.y + r.h > y)
    if (x < room.x - 1 || x + w > room.x + room.w + 1 || y < room.y) return 0
    return Math.max(0, Math.min(room.y + room.h, ...inWay.map((r) => r.y)) - y)
  }
  const stays = ({ side, x, y }: { side: Side; x: number; y: number }, h: number) => ({ side, x, y, w, h, whole: h >= size.need })
  const fixed = soft.length ? [...blocks, ...soft] : blocks
  if (present?.keyed) {
    // Wait for the conversation itself, not its margin or where it might grow.
    const left = highAt(present, present.x, talk ? [...fixed, talk] : fixed)
    if (left >= size.least) return stays(present, left)
  }
  const tries: [readonly Rect[], number][] = []
  const avoid = (line?: Rect) => {
    const lasting = line ? [...fixed, padded(line, TOOLBAR_EDGE.gap)] : fixed
    if (passing.length) {
      const all = [...lasting, ...passing]
      tries.push([all, size.need], [all, size.least])
    }
    // A toast will go by itself. Never hide behind the conversation just to keep clear of it.
    tries.push([lasting, size.need], [lasting, size.least])
  }
  // Move beyond the whole answer once, not down a line at a time as it arrives.
  if (talk && talk.maxHeight > talk.h) avoid({ ...talk, h: talk.maxHeight })
  avoid(talk)
  if (talk || soft.length) tries.push([blocks, size.need])
  for (const [away, least] of tries) {
    const sides = offers(away, least)
    const own = sides.find((d) => d.side === present?.side) ?? (present?.side === 'over' ? nearest(over(away, least)) : undefined)
    if (present) {
      // At the left its edge goes by its width, which the zoom changes.
      const x = present.side === 'left' ? media.x - GAP.side - w : present.x
      const h = highAt(present, x, away)
      if (h >= size.keep) return stays({ ...present, x }, h)
    }
    const best =
      own ?? sides.reduce<Dock | undefined>((a, b) => (a && covers(a) <= covers(b) ? a : b), undefined) ?? nearest(over(away, least))
    if (best) return pick(best)
  }
  // A window too short for it anywhere: where most of it shows, and it scrolls.
  const most = over(blocks, 1).reduce<Dock | undefined>((a, b) => (a && a.h >= b.h ? a : b), undefined)
  return most ? pick(most) : { ...room, w, side: 'over', whole: false }
}
const pick = ({ side, x, y, w, h, whole }: Dock): Dock => ({ side, x, y, w, h, whole })

/** How many lines of its words a new place has to show, how many the one it has, and how many it shows at most. */
const LINES = { least: 7, keep: 4, most: 14 }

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

const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect()
  return { x: r.left, y: r.top, w: r.width, h: r.height }
}
const padded = ({ x, y, w, h }: Rect, by: number): Rect => ({ x: x - by, y: y - by, w: w + 2 * by, h: h + 2 * by })

/** The open line sets the conversation's limit, which changes with the viewport and the tools at its foot. */
function conversation(page: Document): Conversation | undefined {
  const panel = page.querySelector('.ask-panel:not(:has(> .agent-line[inert]))')
  if (!panel) return
  const box = rectOf(panel)
  if (!box.w || !box.h) return
  const line = panel.querySelector(':scope > .agent-line:not(.folded)')
  return { ...box, maxHeight: line ? parseFloat(getComputedStyle(line).maxHeight) : box.h }
}

/**
 * Keeps what is written on a card, `body`, in the window, at its size on screen whatever the camera's zoom: under its
 * picture where that has room, else beside it. Moves the footer, never the focused textarea: moving it between parents
 * would submit its draft and break composition. While the camera moves or a gesture is under way (`still`) it goes with
 * its card, and after that it takes another place only if the one it has no longer holds it. While the keys are in it and
 * neither the camera nor the room has changed it takes one only from under 小派 or a notice, so it never changes sides under the hand.
 */
function follow(canvas: HTMLElement, view: View, body: HTMLElement, leave: () => void, opens: boolean, still: () => boolean): Followed {
  const card = body.closest<HTMLElement>('.card2d')!
  const media = card.querySelector<HTMLElement>('.card2d-media')!
  // What is written in the picture's place stays there while it is in the window, at a size to read. Read anew each
  // time: a run begun by someone else turns it into a made card's as it is written in.
  const inPlace = () => body.classList.contains('in-place')
  let sliding: Animation | undefined
  let last: Box = body.getBoundingClientRect()
  /** How high it is in its picture's place, in the world. */
  let rest = 0
  const set = (key: string, n: number) => body.style.setProperty(`--prompt-${key}`, `${n}px`)
  const clear = () => {
    delete body.dataset.prompt
    for (const key of ['room', 'x', 'y', 'width', 'height', 'scale']) body.style.removeProperty(`--prompt-${key}`)
  }
  // Where it stands while docked: its side, and how far on screen it is from the picture's edge there.
  let held: { side: Side; x: number; y: number } | undefined
  /** The room it was placed in last, and whether the camera has moved since. */
  let placedIn = ''
  let isMoved = true
  /** Puts it where `held` says at the camera's zoom, which then leaves both its size on screen and its gap to the picture. */
  const hold = () => {
    if (!held) return
    const zoom = media.getBoundingClientRect().width / media.offsetWidth
    set('x', held.x / zoom + (held.side === 'right' ? media.offsetWidth : 0))
    set('y', held.y / zoom - (held.side === 'under' ? 0 : media.offsetHeight))
    body.style.setProperty('--prompt-scale', String(1 / zoom))
  }
  /**
   * How high it has to be, and would be with all its words, `w` wide on screen. Its rows wrap and its words break by
   * that width, so it is measured docked; nothing paints between.
   */
  const measure = (w: number) => {
    set('width', w)
    body.dataset.prompt = 'docked'
    // Looked up each time: a text linked to the card, or let go of, has the field drawn anew. A workflow that takes no
    // words has none.
    const field = body.querySelector<HTMLTextAreaElement>('.card2d-line .card2d-field')
    if (!field) return { need: body.scrollHeight, full: body.scrollHeight, keep: body.scrollHeight, least: body.scrollHeight, rows: 0 }
    const style = getComputedStyle(field)
    const line = parseFloat(style.lineHeight)
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
    const words = field.scrollHeight
    const rows = body.scrollHeight - field.offsetHeight
    const need = Math.ceil(rows + LINES.least * line + padding)
    const high = (lines: number) => Math.ceil(rows + Math.min(words, lines * line + padding))
    return { need, full: high(LINES.most), keep: high(LINES.keep), least: high(1), rows }
  }
  /** Places it in the window, clear of what else stands over the canvas. */
  const place = (anew: boolean) => {
    if (!body.isConnected || !media.offsetWidth) return leave()
    const viewport = canvas.getBoundingClientRect()
    const panel = canvas.querySelector<HTMLElement>(':scope > .inspector')
    const room = clearOfPanel(
      { w: viewport.width, h: viewport.height },
      TOOLBAR_EDGE,
      panel && { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight },
    )
    room.x += viewport.left
    room.y += viewport.top
    const page = canvas.ownerDocument
    // The rail stays in the window while the stage slides home. Reserve its width in the canvas's coordinates;
    // a draft from the model library can already have focus before the slide finishes.
    const rail = page.querySelector('.rail')?.getBoundingClientRect()
    if (rail) {
      const x = Math.max(room.x, viewport.left + rail.right + 8)
      room.w -= x - room.x
      room.x = x
    }
    const shown = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].map(rectOf).filter((r) => r.w > 0 && r.h > 0)
    const blocks = [
      ...shown(canvas, '.zoom-cluster, .minimap.open .minimap-map, .toolbar2d .bar').map((r) => padded(r, 4)),
      ...shown(card, '.card2d-title'),
    ]
    // A conversation on its way out covers nothing by the time this has moved, nor does a notice folded away.
    const spaced = (selector: string) => shown(page, selector).map((r) => padded(r, TOOLBAR_EDGE.gap))
    const talk = conversation(page)
    const soft = spaced('.import-notice:not(.folded)')
    const passing = spaced('.toasts > *')
    const box = rectOf(media)
    const zoom = box.w / media.offsetWidth
    const isSame = !isMoved && placedIn === JSON.stringify(room)
    const focused = body.contains(page.activeElement) ? page.activeElement : null
    const keyed = isSame && !!focused
    placedIn = JSON.stringify(room)
    isMoved = false
    if (body.dataset.prompt !== 'docked') rest = body.getBoundingClientRect().height
    const here = padded(room, 1)
    const holds = (r: Rect) => r.x >= here.x && r.y >= here.y && r.x + r.w <= here.x + here.w && r.y + r.h <= here.y + here.h
    // Moved off its picture's place as it is written in, it does not go back there under the hand.
    const isAway = keyed && !!held && held.side !== 'place'
    const own = { ...box, h: rest }
    const touches = (r: Rect) => intersects(own, r)
    if (inPlace() && !isAway && zoom >= 1 && holds(own) && !(talk && touches(talk)) && !blocks.some(touches) && !soft.some(touches)) {
      held = undefined
      clear()
    } else {
      const w = Math.min(room.w, Math.max(WIDTH.min, Math.min(WIDTH.max, box.w)))
      // What is written in its picture's place grows out of the window from there.
      const was = held?.side ?? (keyed && inPlace() ? 'place' : undefined)
      const stood = rectOf(body)
      // A smaller field need not scroll to its caret on resize. Don't pull someone reading earlier lines back down.
      const atEnd =
        focused instanceof HTMLTextAreaElement &&
        focused.selectionStart === focused.textLength &&
        focused.scrollTop + focused.clientHeight >= focused.scrollHeight - 1
      const { rows, ...size } = measure(w)
      const strip = media.querySelector('.card2d-over')
      const others = [...canvas.querySelectorAll('.card2d-box')].filter((el) => !card.contains(el)).map(rectOf)
      const at = dock(
        room,
        { media: box, blocks, soft, talk, passing, others, strip: strip ? padded(rectOf(strip), 8) : undefined, inPlace: inPlace() },
        { w, ...size },
        anew || !was || (was === 'place' && !inPlace()) ? undefined : { x: stood.x, y: stood.y, side: was, keyed },
      )
      held = {
        side: at.side,
        x: at.x - (at.side === 'right' ? box.x + box.w : box.x),
        y: at.y - (at.side === 'under' ? box.y + box.h : box.y),
      }
      hold()
      set('height', at.h)
      set('room', Math.max(at.h - rows, 0))
      if (atEnd && focused.scrollTop + focused.clientHeight < focused.scrollHeight) focused.scrollTop = focused.scrollHeight
    }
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
    if (live && was !== [body.dataset.prompt, held?.side, held?.x, held?.y].join()) go(from)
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
    isMoved = true
    hold()
    last = body.getBoundingClientRect()
    clearTimeout(resting)
    resting = setTimeout(settle, MOVE_REST)
  }
  const resize = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(check)
  })
  for (const el of [canvas, media, body, canvas.ownerDocument.querySelector('.ask-panel')]) if (el) resize.observe(el)
  // The world transform changes without resizing the card. Read it after all camera listeners have applied it.
  let live = true
  const unsubscribe = view.subscribe(() => queueMicrotask(() => live && moved()))
  if (inPlace()) {
    // Nothing moves under a press in the field, nor before the camera has come to a new picture to write it.
    resting = setTimeout(settle, MOVE_REST)
  } else place(true)
  if (opens && !inPlace()) {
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
    if (closes && !inPlace() && body.isConnected) slide(body, last)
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
  /** A press is under way: words being selected must not move from under it. */
  const pressed = useRef(false)
  const leave = useCallback((closes = false) => {
    active.current?.stop(closes)
    active.current = undefined
    setWriting(null)
  }, [])
  const start = useCallback(
    (body: HTMLElement, opens: boolean) => {
      if (!rootRef.current) return
      // Written in as a run begun by someone else opened it: it makes way for that on its picture.
      if (active.current?.body === body) return active.current.settle()
      active.current?.stop(false)
      active.current = { body, ...follow(rootRef.current, view, body, leave, opens, () => stands.current && !pressed.current) }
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
      if (opened.current === null) return leave()
      setWriting(null)
      // What came over it while it was written in has it move now.
      active.current.settle()
    }
    const press = (e: PointerEvent) => {
      pressed.current = e.type === 'pointerdown'
      if (!pressed.current) active.current?.settle()
    }
    const PRESSES = ['pointerdown', 'pointerup', 'pointercancel'] as const
    canvas.addEventListener('focusin', enter)
    canvas.addEventListener('focusout', blur)
    for (const type of PRESSES) window.addEventListener(type, press, true)
    return () => {
      leave()
      for (const type of PRESSES) window.removeEventListener(type, press, true)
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
