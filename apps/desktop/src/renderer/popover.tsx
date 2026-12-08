/**
 * The window's top layer: the menus the chips open and the tips of the controls the pointer rests on. They are drawn
 * here, over every panel, rather than where they open: there the camera would scale them with the canvas and tilt them
 * with a focused picture, a card or the cluster beside them would draw over them, and a panel that scrolls, such as the
 * inspector, would cut off the part past its edges and scroll sideways to their hidden tips.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as KeyEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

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

/**
 * A menu opened from `anchor`, in the top layer at `where` the window has room for it. It follows its anchor as the
 * camera or a panel's scroll moves it, and as it grows. A press outside both, Escape, or Tab past its first or last
 * control calls `close`.
 *
 * Drawn at the end of the page, it is not next in the order Tab moves in, so it takes the keyboard's focus as it opens:
 * its search field, else the choice picked, else its first control. Closed from the keyboard with the focus inside, it
 * gives the focus back to the anchor's button, from where Tab carries on along the page. Closed by the pointer, it leaves
 * the focus to the page, as before it opened: on the anchor's button, Enter would open it again rather than reach the
 * canvas, which flies into the picture selected.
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
  useEffect(() => {
    const away = (e: PointerEvent) => {
      byKey.current = false
      const target = e.target as Node
      if (!anchor.current?.contains(target) && !ref.current?.contains(target)) latest.current.close()
    }
    const key = (e: KeyboardEvent) => {
      byKey.current = true
      if (e.key !== 'Escape') return
      e.stopPropagation()
      latest.current.close()
    }
    document.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [anchor])
  useLayoutEffect(() => {
    const menu = ref.current
    const back = anchor.current?.querySelector<HTMLElement>(FOCUSABLE)
    const first =
      menu?.querySelector<HTMLElement>('input[type="search"]') ??
      menu?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ??
      menu?.querySelector<HTMLElement>(FOCUSABLE)
    first?.focus({ preventScroll: true })
    // Run before the menu leaves the page, while the focus is still in it.
    return () => {
      const focused = document.activeElement
      if (byKey.current && focused && menu?.contains(focused)) back?.focus({ preventScroll: true })
    }
  }, [anchor])
  // The keys pressed in it are its own: going on to the window, they would also work the canvas's shortcuts, Enter on an
  // item flying into the picture selected. From its last or first control, Tab, or Shift+Tab, moves on as from the
  // anchor, whose button has the focus again before the key's own move.
  const keys = (e: KeyEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (e.key !== 'Tab') return
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)]
    if (document.activeElement === (e.shiftKey ? all[0] : all.at(-1))) latest.current.close()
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

/** The side a control's tip goes on: beside it where its styles' `--tip-side` says `right`, as the rail's do, else above. */
const sideOf = (element: Element): Side => (getComputedStyle(element).getPropertyValue('--tip-side').trim() === 'right' ? 'right' : 'above')

/**
 * The window's one tip: the `data-tip` of the control the pointer rests on, in the top layer, inside the window. A
 * control's tip is also part of what it is read out as (shell.css), so this one is not read out again. It goes on a
 * press, a turn of the wheel or the pointer leaving, and does not show over the menu of a control that has one open.
 */
export function Tips() {
  const [tip, setTip] = useState<{ text: string; anchor: Box; side: Side } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let over: Element | null = null
    const hide = () => {
      clearTimeout(timer)
      over = null
      setTip(null)
    }
    const enter = (e: PointerEvent) => {
      const element = e.target instanceof Element ? e.target.closest('[data-tip]') : null
      if (element === over) return
      hide()
      over = element
      if (!element) return
      timer = setTimeout(() => {
        const text = element.getAttribute('data-tip')
        if (!text || !element.isConnected || element.getAttribute('aria-expanded') === 'true') return
        setTip({ text, anchor: element.getBoundingClientRect(), side: sideOf(element) })
      }, REST_MS)
    }
    // Off the window: no element is under it any more, so no `pointerover` comes to say so.
    const leave = (e: PointerEvent) => {
      if (e.relatedTarget === null) hide()
    }
    document.addEventListener('pointerover', enter)
    document.addEventListener('pointerout', leave)
    document.addEventListener('pointerdown', hide, true)
    window.addEventListener('wheel', hide, { capture: true, passive: true })
    window.addEventListener('blur', hide)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('pointerover', enter)
      document.removeEventListener('pointerout', leave)
      document.removeEventListener('pointerdown', hide, true)
      window.removeEventListener('wheel', hide, { capture: true })
      window.removeEventListener('blur', hide)
    }
  }, [])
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
        {tip.text}
      </div>,
      document.body,
    )
  )
}
