/**
 * The small controls the recipe bar and the depth layers are made of. Each sends its value once the user is done with
 * it (leaves the field, lets go of the slider), so one edit is one undo step.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { isEnter } from '../keys'

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="field">
      <span className="label">{label}</span>
      {children}
    </div>
  )
}

/**
 * Sends a field's unsent draft when the field goes away: closing the depth with Escape or a click on the canvas removes
 * the field before its blur could send it.
 */
function useCommitOnLeave<T>(draft: T, value: T, onCommit: (v: T) => void): void {
  const latest = useRef({ draft, value, onCommit })
  latest.current = { draft, value, onCommit }
  useEffect(
    () => () => {
      const { draft: d, value: v, onCommit: commit } = latest.current
      if (d !== v) commit(d)
    },
    [],
  )
}

/**
 * Text that grows with what is written and sends it when the user leaves it. With `onSubmit`, Enter submits (after
 * sending) and Shift+Enter starts a new line.
 */
export function Text({
  value,
  placeholder,
  autoFocus,
  className,
  onCommit,
  onSubmit,
  onEscape,
}: {
  value: string
  placeholder?: string
  autoFocus?: boolean
  className?: string
  onCommit: (v: string) => void
  onSubmit?: (v: string) => void
  onEscape?: () => void
}) {
  const [draft, setDraft] = useState(value)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => setDraft(value), [value])
  useCommitOnLeave(draft, value, onCommit)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0'
    el.style.height = `${el.scrollHeight}px`
  }, [draft])
  return (
    <textarea
      ref={ref}
      className={className}
      rows={1}
      value={draft}
      placeholder={placeholder}
      autoFocus={autoFocus}
      // Descriptions mix Chinese, English and names a spelling dictionary does not know, so it would mark most words.
      spellCheck={false}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft)}
      onKeyDown={(e) => {
        if (onSubmit && isEnter(e) && !e.shiftKey) {
          e.preventDefault()
          if (draft !== value) onCommit(draft)
          onSubmit(draft)
        } else if (e.key === 'Escape' && onEscape) {
          e.stopPropagation()
          onEscape()
        }
      }}
    />
  )
}

/** A slider with its value beside it, sent once the user lets go. */
export function Slider({
  value,
  min,
  max,
  step,
  format = String,
  onCommit,
}: {
  value: number
  min: number
  max: number
  step: number
  format?: (v: number) => string
  onCommit: (v: number) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => draft !== value && onCommit(draft)
  return (
    <span className="slider">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={draft}
        onChange={(e) => setDraft(Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <span className="num">{format(draft)}</span>
    </span>
  )
}

export function NumberField({ value, min, max, onCommit }: { value: number; min: number; max: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const n = Math.floor(Number(draft))
  const valid = draft.trim() !== '' && Number.isSafeInteger(n) && n >= min && n <= max
  useCommitOnLeave(valid ? n : value, value, onCommit)
  const commit = () => {
    if (valid && n !== value) onCommit(n)
    else setDraft(String(value))
  }
  return (
    <input
      className="number"
      inputMode="numeric"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => isEnter(e) && commit()}
    />
  )
}

/** A row of choices, one of them picked. */
export function Choice({
  value,
  options,
  onChange,
}: {
  value: string
  options: { value: string; label: ReactNode }[]
  onChange: (v: string) => void
}) {
  return (
    <div className="choice" role="radiogroup">
      {options.map((o) => (
        <button key={o.value} role="radio" aria-checked={o.value === value} onClick={() => o.value !== value && onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/** How far a menu keeps from the window's edges, and from the bar it opens beside. */
const EDGE = 16
const GAP = 8

/**
 * Where on screen a menu goes that must leave every row of its bar in sight, as the model picker and the chooser of
 * where a model runs must, the run button's reason among them: beside the bar where the window has room for the menu,
 * right before left, level with its chip; otherwise below the bar, or above it when that has more room. A menu above
 * is placed by its `bottom` edge, so that rows it gains later, as a list unfolds, push it up, away from the bar; one
 * placed by its `top` grows down. `height` is the room from that edge to the window's far edge, which it scrolls
 * within, so it never covers the bar or runs off the window however much it grows.
 */
export function besideBar(
  chip: Box,
  bar: Box,
  menu: { width: number; height: number },
  screen: { width: number; height: number },
): { x: number; height: number } & ({ top: number } | { bottom: number }) {
  const right = screen.width - EDGE - (bar.right + GAP) >= menu.width
  if (right || bar.left - GAP - EDGE >= menu.width) {
    const top = Math.max(EDGE, Math.min(chip.top, screen.height - EDGE - menu.height))
    return { x: right ? bar.right + GAP : bar.left - GAP - menu.width, top, height: screen.height - EDGE - top }
  }
  const x = Math.max(EDGE, Math.min(chip.left, screen.width - EDGE - menu.width))
  const below = screen.height - EDGE - (bar.bottom + GAP)
  const above = bar.top - GAP - EDGE
  if (menu.height <= below || below >= above) return { x, top: bar.bottom + GAP, height: below }
  return { x, bottom: bar.top - GAP, height: above }
}

/**
 * The part of the window an element is seen in: the window, cut to the nearest part around the element that scrolls,
 * such as a card or a panel, which hides what runs past its edges.
 */
function shownIn(element: Element | null) {
  const scrolls = (e: Element) => {
    const { overflowX, overflowY } = getComputedStyle(e)
    return /auto|scroll/.test(`${overflowX} ${overflowY}`)
  }
  let at = element?.parentElement
  while (at && !scrolls(at)) at = at.parentElement
  const box = at?.getBoundingClientRect()
  return {
    top: Math.max(0, box?.top ?? 0),
    left: Math.max(0, box?.left ?? 0),
    bottom: Math.min(innerHeight, box?.bottom ?? innerHeight),
    right: Math.min(innerWidth, box?.right ?? innerWidth),
  }
}

/**
 * A chip that shows a setting and opens a small menu to change it. The menu closes on a pick, a click elsewhere or
 * Escape. `title` shows as the app's tip and is read out as its description; `name` names a chip whose label is an
 * icon. `warn` marks a setting that keeps the recipe from running; `wide` gives the menu room for rows of details, and
 * opens it where it covers none of the bar's rows (`besideBar`).
 */
export function Chip({
  label,
  title,
  name,
  warn,
  wide,
  shown,
  children,
}: {
  label: ReactNode
  title?: string
  name?: string
  warn?: boolean
  wide?: boolean
  /** Whether the menu is open and how to open or close it, for a chip whose menu something else opens too. */
  shown?: readonly [boolean, (open: boolean) => void]
  children: (close: () => void) => ReactNode
}) {
  const own = useState(false)
  const [open, setOpen] = shown ?? own
  const [up, setUp] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [open, setOpen])
  // A menu opens below its chip, or above when it would not fit below and there is more room above, and scrolls within
  // that room rather than running off the window, or off the card or panel it is in (`shownIn`); one wider than the
  // room right of its chip moves left. On the canvas the camera scales it, so the room is measured on screen and divided
  // by that scale.
  const fit = useCallback(
    (menu: HTMLDivElement | null) => {
      const chip = root.current?.getBoundingClientRect()
      if (!menu || !chip) return
      const box = menu.getBoundingClientRect()
      const scale = box.height / menu.offsetHeight || 1
      if (wide) {
        // On a card, its whole card is its bar: a menu over the card would hide the picture and the prompt it is for.
        const bar = root.current?.closest('.bar, .card2d')?.getBoundingClientRect() ?? chip
        const at = besideBar(chip, bar, box, { width: innerWidth, height: innerHeight })
        menu.style.left = `${(at.x - chip.left) / scale}px`
        menu.style.top = 'top' in at ? `${(at.top - chip.top) / scale}px` : 'auto'
        menu.style.bottom = 'bottom' in at ? `${(chip.bottom - at.bottom) / scale}px` : 'auto'
        menu.style.maxHeight = `${Math.max(160, at.height) / scale}px`
        return
      }
      const shown = shownIn(root.current)
      const below = shown.bottom - chip.bottom - 16
      const above = chip.top - shown.top - 16
      const flip = box.height > below && above > below
      setUp(flip)
      const room = flip ? above : below
      menu.style.maxHeight = `${Math.max(160, room / scale)}px`
      const over = Math.min(box.right - (shown.right - 16), box.left - shown.left - 16)
      if (over > 0) menu.style.left = `${-over / scale}px`
    },
    [wide],
  )
  return (
    <span className="chip-wrap" ref={root}>
      <button
        className={warn ? 'chip warn' : 'chip'}
        aria-expanded={open}
        aria-label={name}
        aria-description={title}
        data-tip={title}
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {open && (
        <div className={['menu', up && 'flip', wide && 'wide'].filter(Boolean).join(' ')} ref={fit}>
          {children(() => setOpen(false))}
        </div>
      )}
    </span>
  )
}

/**
 * An icon that opens a menu of actions, for a bar with more than it can show at once; without `icon`, `label` as a
 * text link, which says what it does itself. The menu opens upward, above the bar (below it with no room there), and closes on a pick, a click
 * elsewhere or Escape. `children` gets how to close it and the icon's element, for a card that should unfold from there.
 */
export function IconMenu({
  label,
  icon,
  children,
}: {
  label: string
  icon?: ReactNode
  children: (close: () => void, anchor: HTMLElement | null) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [open])
  // A bar near the window's top edge, as a picture's toolbar is over a picture zoomed in, has its menu open below it.
  const [below, setBelow] = useState(false)
  const fit = useCallback((menu: HTMLDivElement | null) => {
    const at = button.current?.getBoundingClientRect()
    if (!menu || !at) return
    setBelow(menu.offsetHeight + 24 > at.top && innerHeight - at.bottom > at.top)
  }, [])
  return (
    <span className="chip-wrap icon-menu" ref={root}>
      <button
        ref={button}
        className={icon ? 'icon-button' : 'link'}
        aria-label={label}
        aria-expanded={open}
        data-tip={open || !icon ? undefined : label}
        onClick={() => setOpen(!open)}
      >
        {icon ?? label}
      </button>
      {open && (
        <div className={below ? 'menu up opens-down' : 'menu up'} role="menu" ref={fit}>
          {children(() => setOpen(false), button.current)}
        </div>
      )}
    </span>
  )
}

/** An action in an icon menu: its icon and its name, with a key hint on the right when it has one. */
export function MenuAction({
  icon,
  label,
  hint,
  disabled,
  onPick,
  onDrag,
}: {
  icon: ReactNode
  label: string
  hint?: string
  /** Why it cannot be picked now; it still shows. */
  disabled?: string
  onPick(): void
  /** Dragging the row starts this in place of the page's own drag, which would carry only a picture of the row. */
  onDrag?: () => void
}) {
  return (
    <button
      className="menu-item menu-action"
      role="menuitem"
      disabled={!!disabled}
      title={disabled}
      onClick={onPick}
      draggable={!!onDrag}
      onDragStart={
        onDrag &&
        ((e) => {
          e.preventDefault()
          onDrag()
        })
      }
    >
      <span className="menu-action-name">
        {icon}
        {label}
      </span>
      {hint && <span className="quiet-inline">{hint}</span>}
    </button>
  )
}

/** One choice in a chip's menu; `disabled` with `title` saying why. */
export function MenuItem({
  picked,
  onPick,
  disabled,
  title,
  children,
}: {
  picked: boolean
  onPick: () => void
  disabled?: boolean
  title?: string
  children: ReactNode
}) {
  return (
    <button className="menu-item" role="menuitemradio" aria-checked={picked} disabled={disabled} title={title} onClick={onPick}>
      {children}
    </button>
  )
}
