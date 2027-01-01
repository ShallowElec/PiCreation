/**
 * The window's top layer: the menus the chips open and the tips of the controls the pointer rests on. They are drawn
 * here, over every panel, rather than where they open: there the camera would scale them with the canvas, a card or the
 * cluster beside them would draw over them, and a panel that scrolls, such as the inspector, would cut off the part past
 * its edges and scroll sideways to their hidden tips.
 */
import { thumbUrl } from '@picreation/kernel/shared/api'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as KeyEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { escapes, holdModal, ownsKeys } from './modal'

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

export interface Size {
  width: number
  height: number
}

/**
 * Where a box goes on screen: `x` its left edge, and the edge held nearest what it opens from, `top` below it or
 * `bottom` above it, so that a menu that grows, as a list unfolds, grows away from it. `height` is the room from that
 * edge to the window's far edge, which it scrolls within.
 */
export type Placement = { x: number; height: number } & ({ top: number } | { bottom: number })

/** Which side of what it opens from a box goes on, where the window has room for it. */
export type Side = 'below' | 'above' | 'right'

/** How far a box keeps from the window's edges. */
const EDGE = 8

const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(v, high))

/**
 * Where a box of `size` goes `gap` from `anchor` on `side`: on the other side when it does not fit and the other has more
 * room, and moved along its side as far as it must to stay inside `screen`. Above or below it starts at the anchor's
 * left edge, or is centred on it; beside it, level with the anchor's middle.
 */
export function place(anchor: Box, size: Size, screen: Size, side: Side, align: 'start' | 'center', gap: number): Placement {
  if (side === 'right') {
    const room = screen.width - EDGE - (anchor.right + gap)
    const left = anchor.left - gap - EDGE
    const x = size.width <= room || room >= left ? anchor.right + gap : anchor.left - gap - size.width
    const top = clamp((anchor.top + anchor.bottom - size.height) / 2, EDGE, screen.height - EDGE - size.height)
    return { x: clamp(x, EDGE, screen.width - EDGE - size.width), top, height: screen.height - EDGE - top }
  }
  const below = screen.height - EDGE - (anchor.bottom + gap)
  const above = anchor.top - gap - EDGE
  const down = side === 'below' ? size.height <= below || below >= above : size.height > above && below > above
  const wanted = align === 'center' ? (anchor.left + anchor.right - size.width) / 2 : anchor.left
  const x = Math.max(EDGE, Math.min(wanted, screen.width - EDGE - size.width))
  return down ? { x, top: anchor.bottom + gap, height: below } : { x, bottom: anchor.top - gap, height: above }
}

const screen = (): Size => ({ width: innerWidth, height: innerHeight })

function put(element: HTMLElement, at: Placement) {
  element.style.left = `${at.x}px`
  element.style.top = 'top' in at ? `${at.top}px` : 'auto'
  element.style.bottom = 'bottom' in at ? `${innerHeight - at.bottom}px` : 'auto'
  element.style.maxHeight = `${at.height}px`
}

/** What in a menu takes the keyboard's focus. */
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]'

/** A menu's rows, which ↑, ↓, Home and End move between. */
const ITEMS = '[role^="menuitem"]:not(:disabled)'

/**
 * Moves the keyboard's focus between the rows of `menu` as `key` asks, as menus do everywhere: ↑ and ↓ to the row before
 * or after the focused one, round past either end, Home and End to the first and the last. From outside the rows, from
 * the menu's search field or from the page behind a menu that does not take the focus as it opens, ↓ goes to the first
 * row and ↑ to the last; any other control keeps its keys, as a slider in the menu does. Returns whether it moved, so
 * the key does not also scroll the menu or the page.
 */
export function moveInMenu(menu: Element, key: string): boolean {
  const items = [...menu.querySelectorAll<HTMLElement>(ITEMS)]
  const focused = document.activeElement
  const at = items.findIndex((item) => item === focused)
  const n = items.length
  const outside = !focused || !menu.contains(focused) || focused.matches('input[type="search"]')
  const moves: Record<string, number> =
    at >= 0 ? { ArrowDown: (at + 1) % n, ArrowUp: (at - 1 + n) % n, Home: 0, End: n - 1 } : outside ? { ArrowDown: 0, ArrowUp: n - 1 } : {}
  const to = moves[key]
  const item = to === undefined ? undefined : items[to]
  item?.focus()
  return !!item
}

/**
 * Closes `menu` for a press outside it or Tab past its end. A field in it is left first: it keeps what was typed as it
 * is left, which it does not hear of when it goes with the menu.
 */
function leave(menu: HTMLElement | null, close: () => void): void {
  const focused = document.activeElement as HTMLElement | null
  if (focused && menu?.contains(focused)) focused.blur()
  close()
}

/**
 * A menu opened from `anchor`, in the top layer at `where` the window has room for it. It follows its anchor as the
 * camera or a panel's scroll moves it, and as it grows. A press outside both, Escape, or Tab past its first or last
 * control calls `close`. While open it holds the keyboard, above what it opened in, so Escape closes only the menu and
 * not also the card, the question or the browser it is part of.
 *
 * Drawn at the end of the page, it is not next in the order Tab moves in, so it takes the keyboard's focus as it opens:
 * its search field, else the choice picked, else what says it comes first (`data-first`), else its first control. Closed from the keyboard with the focus inside, or
 * nowhere since a field inside let go of it on Enter, it gives the focus back to the anchor's button, from where Tab
 * carries on along the page. Closed by the pointer, it leaves the focus to the page, as before it opened: on the anchor's
 * button, Enter would open it again rather than reach the canvas, which flies into the picture selected.
 */
export function Popover({
  anchor,
  where,
  className,
  role,
  close,
  children,
}: {
  anchor: RefObject<HTMLElement | null>
  where: (anchor: Box, size: Size, screen: Size) => Placement
  className: string
  role?: string
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const latest = useRef({ where, close })
  latest.current = { where, close }
  // Whether the keyboard, not the pointer, was last used: what closes the menu, from where the focus goes on.
  const byKey = useRef(false)
  // Its own name, so that of two menus open, the one opened last takes Escape.
  const name = `menu ${useId()}`
  useEffect(() => {
    // Drawn in the top layer, over every card and question, it is `above` them. It covers no more of the canvas than
    // its own box, so the canvas's keys and the pictures waiting there to be compared carry on.
    const release = holdModal(name, { above: true, covers: false })
    const away = (e: PointerEvent) => {
      byKey.current = false
      const target = e.target as Node
      if (anchor.current?.contains(target) || ref.current?.contains(target)) return
      leave(ref.current, latest.current.close)
    }
    const key = (e: KeyboardEvent) => {
      byKey.current = true
      if (!escapes(e) || !ownsKeys(name)) return
      // Also from the window's other listeners: the card around the menu may hear the key after this one, by when the
      // menu has closed and, its hold released between the two, Escape would seem the card's own.
      e.stopImmediatePropagation()
      latest.current.close()
    }
    document.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', key, true)
    return () => {
      release()
      document.removeEventListener('pointerdown', away, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [anchor, name])
  useLayoutEffect(() => {
    const menu = ref.current
    const back = anchor.current?.querySelector<HTMLElement>(FOCUSABLE)
    const first =
      menu?.querySelector<HTMLElement>('input[type="search"]') ??
      menu?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ??
      menu?.querySelector<HTMLElement>('[data-first]') ??
      menu?.querySelector<HTMLElement>(FOCUSABLE)
    first?.focus({ preventScroll: true })
    // Run before the menu leaves the page, while the focus is still in it.
    return () => {
      const focused = document.activeElement
      if (byKey.current && focused && (focused === document.body || menu?.contains(focused))) back?.focus({ preventScroll: true })
    }
  }, [anchor])
  // The keys pressed in it are its own: going on to the window, they would also work the canvas's shortcuts, Enter on an
  // item flying into the picture selected. From its last or first control, Tab, or Shift+Tab, moves on as from the
  // anchor, whose button has the focus again before the key's own move.
  const keys = (e: KeyEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (moveInMenu(e.currentTarget, e.key)) e.preventDefault()
    // Enter on which a field let go of the focus ends here. As the menu closes its button gets the focus, and the rest
    // of the key would press that and open the menu again.
    if (e.key === 'Enter' && document.activeElement !== e.target) e.preventDefault()
    if (e.key !== 'Tab') return
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)]
    if (document.activeElement === (e.shiftKey ? all[0] : all.at(-1))) leave(ref.current, latest.current.close)
  }
  // Placed before it is first drawn, then again on each frame its anchor, its own size or the window has changed: the
  // canvas moves a card's chip by a transform, which no event reports.
  useLayoutEffect(() => {
    let frame = 0
    let last = ''
    const follow = () => {
      const menu = ref.current
      const at = anchor.current?.getBoundingClientRect()
      if (menu && at) {
        const size = { width: menu.offsetWidth, height: menu.scrollHeight }
        const seen = [at.left, at.top, at.right, at.bottom, size.width, size.height, innerWidth, innerHeight].join()
        if (seen !== last) {
          last = seen
          put(menu, latest.current.where(at, size, screen()))
        }
      }
      frame = requestAnimationFrame(follow)
    }
    follow()
    return () => cancelAnimationFrame(frame)
  }, [anchor])
  return createPortal(
    <div className={className} role={role} ref={ref} onKeyDown={keys}>
      {children}
    </div>,
    document.body,
  )
}

/** How long the pointer rests on a control before its tip shows. */
const REST_MS = 350

/**
 * The side a control's tip goes on: where its styles' `--tip-side` says, beside it (`right`), as the rail's do, or
 * `below`, as a card's last control row's do, which above would cover the row over it; else above.
 */
const sideOf = (element: Element): Side => {
  const side = getComputedStyle(element).getPropertyValue('--tip-side').trim()
  return side === 'right' || side === 'below' ? side : 'above'
}

/**
 * What a tip of control `element` on `side` keeps clear of. Beside it, that is also the rest of the box that puts its
 * tips there, as far right as it reaches: the rail, however many columns its buttons stand in, so a tip covers none of
 * them.
 */
export function anchorOf(element: Element, side: Side): Box {
  const { left, top, right, bottom } = element.getBoundingClientRect()
  if (side !== 'right') return { left, top, right, bottom }
  let outer = element
  for (let up = element.parentElement; up && sideOf(up) === 'right'; up = up.parentElement) outer = up
  return { left, top, right: Math.max(right, outer.getBoundingClientRect().right), bottom }
}

/**
 * The window's one tip: the `data-tip` of the control the pointer rests on, or that the keyboard has moved the focus to,
 * in the top layer, inside the window. A control's tip is also part of what it is read out as (shell.css), so this one
 * is not read out again. It goes on a press, a turn of the wheel, Escape, the pointer or the focus leaving, and when
 * its control leaves the page or moves, as when a view lays itself out again; it does not show over the menu of a
 * control that has one open. `data-tip-pictures` names the files of pictures it shows over the words.
 */
export function Tips() {
  const [tip, setTip] = useState<{ text: string; pictures: string[]; anchor: Box; side: Side; element: Element } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let over: Element | null = null
    const hide = () => {
      clearTimeout(timer)
      over = null
      setTip(null)
    }
    const show = (element: Element) => {
      const text = element.getAttribute('data-tip')
      if (!text || !element.isConnected || element.getAttribute('aria-expanded') === 'true') return
      const side = sideOf(element)
      const pictures = element.getAttribute('data-tip-pictures')?.split(' ') ?? []
      setTip({ text, pictures, anchor: anchorOf(element, side), side, element })
    }
    const enter = (e: PointerEvent) => {
      const element = e.target instanceof Element ? e.target.closest('[data-tip]') : null
      if (element === over) return
      hide()
      over = element
      if (element) timer = setTimeout(() => show(element), REST_MS)
    }
    // Only where the browser shows the focus, as after Tab: a click focuses its button too, and its tip waits for the
    // pointer to rest. A greyed control's tip is the only place that says why, so the keyboard must reach it as well.
    const focused = (e: FocusEvent) => {
      if (!(e.target instanceof Element) || !e.target.matches(':focus-visible')) return
      const element = e.target.closest('[data-tip]')
      hide()
      if (element) show(element)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide()
    }
    // Off the window: no element is under it any more, so no `pointerover` comes to say so.
    const leave = (e: PointerEvent) => {
      if (e.relatedTarget === null) hide()
    }
    document.addEventListener('pointerover', enter)
    document.addEventListener('pointerout', leave)
    document.addEventListener('pointerdown', hide, true)
    document.addEventListener('focusin', focused)
    document.addEventListener('focusout', hide)
    // Before a menu or the canvas takes Escape for its own and stops it.
    window.addEventListener('keydown', key, true)
    window.addEventListener('wheel', hide, { capture: true, passive: true })
    window.addEventListener('blur', hide)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('pointerover', enter)
      document.removeEventListener('pointerout', leave)
      document.removeEventListener('pointerdown', hide, true)
      document.removeEventListener('focusin', focused)
      document.removeEventListener('focusout', hide)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('wheel', hide, { capture: true })
      window.removeEventListener('blur', hide)
    }
  }, [])
  // Looked at on each frame: a control re-rendered away or with another tip, or moved by a transform, tells no event the
  // tip hears.
  useEffect(() => {
    if (!tip) return
    let frame = 0
    const watch = () => {
      const at = tip.element.isConnected && tip.element.getBoundingClientRect()
      if (!at || Math.abs(at.left - tip.anchor.left) > 1 || Math.abs(at.top - tip.anchor.top) > 1) return setTip(null)
      const text = tip.element.getAttribute('data-tip')
      if (text !== tip.text) return setTip(text ? { ...tip, text } : null)
      frame = requestAnimationFrame(watch)
    }
    frame = requestAnimationFrame(watch)
    return () => cancelAnimationFrame(frame)
  }, [tip])
  useLayoutEffect(() => {
    const element = ref.current
    if (!tip || !element) return
    const size = { width: element.offsetWidth, height: element.offsetHeight }
    put(element, place(tip.anchor, size, screen(), tip.side, 'center', 8))
  }, [tip])
  return (
    tip &&
    createPortal(
      <div className="tip" aria-hidden="true" ref={ref}>
        {tip.pictures.length > 0 && (
          <span className="tip-pictures">
            {/* Two cards can show the same file. */}
            {tip.pictures.map((asset, index) => (
              <img key={`${index}:${asset}`} src={thumbUrl(asset, 128)} alt="" />
            ))}
          </span>
        )}
        {tip.text}
      </div>,
      document.body,
    )
  )
}
