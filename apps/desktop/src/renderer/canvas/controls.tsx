/**
 * The small controls the recipe bar and the depth layers are made of. Each sends its value once the user is done with
 * it (leaves the field, lets go of the slider), so one edit is one undo step.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { ChevronDown, Off } from '../icons'
import { isEnter } from '../keys'
import { duration } from '../motion'
import { place, Popover, type Box, type Placement, type Size } from '../popover'
import { clearOfPanel } from './geometry'
import { PULSE_MS } from './view'
import { blockedTip, Chip as Tag, StateBadge } from '../ui/labels'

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

// Native sizing also follows soft wraps as a card moves between its narrow and wide layouts.
const sizeToWords: CSSProperties | undefined = globalThis.CSS?.supports?.('field-sizing', 'content')
  ? { fieldSizing: 'content' }
  : undefined

/**
 * Text that grows with what is written and sends it when the user leaves it. With `onSubmit`, Enter submits (after
 * sending) and Shift+Enter starts a new line. It takes the keys as it mounts with `autoFocus`, and each time `focus`
 * turns true, or into another word, once mounted. `onDraft` hears each change as it is written, before any is sent, and
 * whether an input method is still composing it; once that is done it hears the words again. What others make of the text
 * meanwhile takes nothing away from what is being written: both are also given what the text was as the person began.
 */
export function Text({
  value,
  name,
  placeholder,
  autoFocus,
  focus,
  className,
  onCommit,
  onDraft,
  onSubmit,
  deferSubmit,
  onEscape,
}: {
  value: string
  /** What it is read out as, where the example it shows while empty does not name it. */
  name?: string
  placeholder?: string
  autoFocus?: boolean
  focus?: boolean | string
  className?: string
  onCommit: (v: string, was: string) => void
  onDraft?: (v: string, was: string, composing: boolean) => void
  onSubmit?: (v: string) => void
  /** Keep the draft and the caret when the key only reveals what submitting would cost. */
  deferSubmit?: () => boolean
  onEscape?: () => void
}) {
  /** What is being written, and what it was begun on; null while it is what `value` says. */
  const [typed, setTyped] = useState<{ draft: string; was: string } | null>(null)
  const draft = typed?.draft ?? value
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => setTyped((now) => (now?.draft === value || now?.draft === now?.was ? null : now)), [value])
  useEffect(() => {
    const el = ref.current
    if (!focus || !el || el === document.activeElement) return
    // The person goes on after the words it is drawn with, which its caret would stand before. Set first, as taking the
    // keys brings the caret into sight.
    el.setSelectionRange(el.textLength, el.textLength)
    el.focus()
  }, [focus])
  const commit = () => {
    if (typed && typed.draft !== typed.was) onCommit(typed.draft, typed.was)
    setTyped(null)
  }
  useCommitOnLeave(draft, value, commit)
  useEffect(() => {
    const el = ref.current
    if (!el || sizeToWords) return
    el.style.height = '0'
    el.style.height = `${el.scrollHeight}px`
  }, [draft])
  return (
    <textarea
      ref={ref}
      className={className}
      style={sizeToWords}
      rows={1}
      value={draft}
      data-submit-on-enter={onSubmit ? true : undefined}
      aria-label={name}
      placeholder={placeholder}
      autoFocus={autoFocus}
      // Descriptions mix Chinese, English and names a spelling dictionary does not know, so it would mark most words.
      spellCheck={false}
      onChange={(e) => {
        const was = typed?.was ?? value
        setTyped({ draft: e.target.value, was })
        onDraft?.(e.target.value, was, (e.nativeEvent as InputEvent).isComposing)
      }}
      onCompositionEnd={(e) => onDraft?.(e.currentTarget.value, typed?.was ?? value, false)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (onSubmit && isEnter(e) && !e.shiftKey) {
          e.preventDefault()
          if (e.repeat || deferSubmit?.()) return
          commit()
          onSubmit(draft)
        } else if (e.key === 'Escape' && onEscape) {
          e.stopPropagation()
          onEscape()
        }
      }}
    />
  )
}

/**
 * A slider with its value beside it, sent once the user lets go. The value is a field too, for a number copied from
 * elsewhere (`SliderValue`); `name` is what it is read out as. `scale` is how many of what `format` shows make one of
 * the value, as 100 for a percent, so a number is typed as it reads. One with 0 between its ends fills from there, and
 * goes back there with a double press.
 */
export function Slider({
  value,
  min,
  max,
  step,
  format = String,
  scale = 1,
  name,
  onCommit,
}: {
  value: number
  min: number
  max: number
  step: number
  format?: (v: number) => string
  scale?: number
  name?: string
  onCommit: (v: number) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => draft !== value && onCommit(draft)
  const share = (v: number) => (v - min) / (max - min)
  const signed = min < 0 &&
    max > 0 && {
      className: 'signed',
      style: { '--zero': share(0), '--at': share(draft) } as CSSProperties,
      onDoubleClick: () => {
        setDraft(0)
        // Its first press may have moved the thumb, and sent that.
        if (draft !== 0 || value !== 0) onCommit(0)
      },
    }
  return (
    <span className="slider">
      <input
        type="range"
        {...signed}
        min={min}
        max={max}
        step={step}
        value={draft}
        aria-label={name}
        onChange={(e) => setDraft(Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <SliderValue
        value={draft}
        min={min}
        max={max}
        step={step}
        format={format}
        scale={scale}
        name={name && `${name}数值`}
        onDraft={setDraft}
        onCommit={(v) => {
          setDraft(v)
          if (v !== value) onCommit(v)
        }}
      />
    </span>
  )
}

/**
 * How far the wheel turns, in px, to move a slider's value a step: a mouse wheel's notch, which Chromium gives as 100 px
 * on Windows and 120 on Linux. A turn is every wheel event until the wheel rests (`WHEEL_REST_MS`): a trackpad's swipe
 * is one turn of many small events, which move the value by their length together. A turn moves the value a step
 * however short it is, as Chromium on macOS gives a slow notch as about 4 px and the next notch only after the wheel has
 * rested; from the value it moved to, the turn counts px again, so a hand's small back-and-forth moves it no further.
 */
const WHEEL_STEP_PX = 100

/** How long the wheel rests, in ms, before the value it turned to is sent: one turn is one change and one undo step. */
const WHEEL_REST_MS = 200

/**
 * A slider's value as a field: a click selects it to type over; Enter sends it and keeps the field, so the key never
 * reaches the canvas, where it would open the focus view; leaving it sends it too, and Escape takes it back. ↑ and ↓
 * move it a step. So does the wheel, by how far it turns, from when the field gets the keys until Enter sends a value,
 * and again once it is clicked: a pointer left on it after typing a value scrolls the panel, as it would elsewhere. A
 * turn shows as it goes (`onDraft`) and is sent once the wheel rests. What is typed is read as `format` shows it, its
 * unit or sign left off or not, and kept within `min`–`max`, on the slider's steps.
 */
function SliderValue({
  value,
  min,
  max,
  step,
  format,
  scale,
  name,
  onDraft,
  onCommit,
}: {
  value: number
  min: number
  max: number
  step: number
  format: (v: number) => string
  scale: number
  name: string | undefined
  /** Shows the value the wheel has turned to, before it is sent. */
  onDraft: (v: number) => void
  onCommit: (v: number) => void
}) {
  // What is typed, while it is being typed; the value otherwise.
  const [typed, setTyped] = useState<string | null>(null)
  const ref = useRef<HTMLInputElement>(null)
  // Whether the wheel moves the value: on from when the field gets the keys, `sent` once Enter has sent a value, and on
  // again with a click on the field.
  const wheels = useRef<'off' | 'on' | 'sent'>('off')
  // The wheel's turn going on: the value its px count from, how far it has turned since in px, the value that comes to,
  // whether it has moved the value, and the wait for the wheel to rest.
  const turn = useRef<{ from: number; travel: number; to: number; moved: boolean; rest: ReturnType<typeof setTimeout> } | null>(null)
  const decimals = String(step).split('.')[1]?.length ?? 0
  const kept = (v: number) => Number(Math.min(max, Math.max(min, min + Math.round((v - min) / step) * step)).toFixed(decimals))
  /** Ends the wheel's turn, when one goes on, by sending the value it turned to. */
  const rest = () => {
    const t = turn.current
    if (!t) return
    clearTimeout(t.rest)
    turn.current = null
    onCommit(t.to)
  }
  const send = () => {
    rest()
    const n = typed === null ? NaN : Number.parseFloat(typed.replace(/[^\d.+-]/g, ''))
    setTyped(null)
    if (Number.isFinite(n)) onCommit(kept(n / scale))
  }
  const nudge = (by: number) => {
    const from = turn.current?.to ?? value
    rest()
    setTyped(null)
    onCommit(kept(from + by * step))
  }
  const wheel = (deltaY: number, deltaMode: number) => {
    const t = turn.current
    const from = t?.from ?? value
    // In px (DOM_DELTA_PIXEL); a turn counted in lines or pages, as Firefox counts a mouse wheel's, is a notch each.
    const by = deltaMode === 0 ? -deltaY : -Math.sign(deltaY) * WHEEL_STEP_PX
    // Turned past either end it goes no further, so turning back moves the value at once.
    const [down, up] = [Math.round((min - from) / step), Math.round((max - from) / step)]
    const travel = Math.min(up * WHEEL_STEP_PX, Math.max(down * WHEEL_STEP_PX, (t?.travel ?? 0) + by))
    // Whole steps, past the float error that many small events add up to.
    const steps = Math.trunc(travel / WHEEL_STEP_PX + Math.sign(travel) * 1e-9)
    // A step however short the turn, until it has moved the value; the turn counts its px from there on.
    const short = steps === 0 && travel !== 0 && !t?.moved
    const to = short ? kept(from + Math.sign(travel) * step) : steps === 0 ? from : kept(from + steps * step)
    if (t) clearTimeout(t.rest)
    const wait = setTimeout(() => latest.current.rest(), WHEEL_REST_MS)
    turn.current = short
      ? { from: to, travel: 0, to, moved: true, rest: wait }
      : { from, travel, to, moved: !!t?.moved || to !== from, rest: wait }
    setTyped(null)
    onDraft(to)
  }
  const latest = useRef({ wheel, rest })
  latest.current = { wheel, rest }
  // By hand, as React's wheel listener is passive and the panel would scroll as well.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const listen = (e: WheelEvent) => {
      if (wheels.current !== 'on' || e.deltaY === 0) return
      e.preventDefault()
      latest.current.wheel(e.deltaY, e.deltaMode)
    }
    el.addEventListener('wheel', listen, { passive: false })
    return () => {
      el.removeEventListener('wheel', listen)
      // The field goes before the wheel rests, as its panel closes: the value it turned to is sent all the same.
      latest.current.rest()
    }
  }, [])
  return (
    <input
      ref={ref}
      className="num"
      inputMode="decimal"
      aria-label={name}
      value={typed ?? format(value)}
      onFocus={(e) => {
        wheels.current = 'on'
        e.currentTarget.select()
      }}
      onPointerDown={() => {
        if (wheels.current === 'sent') wheels.current = 'on'
      }}
      onChange={(e) => setTyped(e.target.value)}
      onBlur={() => {
        wheels.current = 'off'
        send()
      }}
      onKeyDown={(e) => {
        if (isEnter(e)) {
          e.preventDefault()
          send()
          wheels.current = 'sent'
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          nudge(e.key === 'ArrowUp' ? 1 : -1)
        } else if (e.key === 'Escape' && typed !== null) {
          e.stopPropagation()
          setTyped(null)
        }
      }}
    />
  )
}

/**
 * How long ↑ and ↓ rest, in ms, once let go, before the value they moved a whole number's field to is sent: a key held
 * down, or pressed in a run, is one change and one undo step.
 */
const KEY_REST_MS = 200

/**
 * A whole number to type, sent with Enter or on leaving it: on its steps from `min`, rounded down, so never past `max`;
 * out of `min`–`max`, the field goes back to the value. ↑ and ↓ move it to the next step their way, by `step` from one,
 * and send it once they rest. `tip` says what it takes, such as its limits.
 */
export function NumberField({
  value,
  min,
  max,
  step = 1,
  name,
  tip,
  onCommit,
}: {
  value: number
  min: number
  max: number
  step?: number
  name?: string
  tip?: string
  onCommit: (v: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  // The value ↑ and ↓ moved to, till it is sent once they rest, and the value this field sent, till the next value comes
  // in. A value coming in takes the place of what is shown, except while keys are moving it and except the one sent
  // coming back: what is shown then may be keys pressed or typing done since.
  const moved = useRef<number | null>(null)
  const sent = useRef<number | null>(null)
  useEffect(() => {
    const back = value === sent.current
    sent.current = null
    if (!back && moved.current === null) setDraft(String(value))
  }, [value])
  const n = Math.floor(Number(draft))
  const valid = draft.trim() !== '' && Number.isSafeInteger(n) && n >= min && n <= max
  /** The step at or under `v`. */
  const onStep = (v: number) => min + Math.floor((v - min) / step) * step
  // What is sent: what is typed, on the steps; the value as it is, off a step or not, while that is what shows.
  const to = !valid || n === value ? value : onStep(n)
  useCommitOnLeave(to, value, onCommit)
  // The wait for ↑ and ↓, once let go, to rest.
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined)
  const commit = () => {
    clearTimeout(rest.current)
    const next = moved.current ?? to
    moved.current = null
    setDraft(String(next))
    if (next === value) return
    sent.current = next
    onCommit(next)
  }
  const latest = useRef(commit)
  latest.current = commit
  useEffect(() => () => clearTimeout(rest.current), [])
  return (
    <input
      className="number"
      inputMode="numeric"
      aria-label={name}
      {...(tip === undefined ? {} : { 'data-tip': tip, 'aria-description': tip })}
      value={draft}
      onChange={(e) => {
        // What is typed takes over from where the keys moved it.
        clearTimeout(rest.current)
        moved.current = null
        setDraft(e.target.value)
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (isEnter(e)) commit()
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          // Held, the key repeats: the wait starts once it is let go.
          clearTimeout(rest.current)
          // From off its steps, as a value can be, the first press goes to the step its way, as a number input's does.
          const from = moved.current ?? to
          const below = onStep(from)
          const next = e.key === 'ArrowUp' ? below + step : below < from ? below : from - step
          moved.current = Math.min(onStep(max), Math.max(min, next))
          setDraft(String(moved.current))
        }
      }}
      onKeyUp={(e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
        clearTimeout(rest.current)
        rest.current = setTimeout(() => latest.current(), KEY_REST_MS)
      }}
    />
  )
}

/**
 * A row of choices, one of them picked, named `label` where nothing beside it names it. It is one stop for Tab, on the
 * choice picked, as a group of radio buttons is; ← and → move between its choices, and Enter or Space picks one. Only
 * a pick changes the setting: each choice passed on the way would otherwise be a step to undo.
 */
export function Choice({
  value,
  options,
  label,
  onChange,
}: {
  value: string
  options: { value: string; label: ReactNode }[]
  label?: string
  onChange: (v: string) => void
}) {
  const stop = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  )
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    const buttons = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')]
    const at = buttons.findIndex((b) => b === document.activeElement)
    if (!by || at < 0) return
    // The canvas would take ← and → too, to show another result of the picture selected.
    e.stopPropagation()
    e.preventDefault()
    buttons[(at + by + buttons.length) % buttons.length]?.focus()
  }
  return (
    <div className="choice" role="radiogroup" aria-label={label} onKeyDown={move}>
      {options.map((o, i) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={o.value === value}
          tabIndex={i === stop ? 0 : -1}
          onClick={() => o.value !== value && onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** How far a menu keeps from the window's edges, and from the bar it opens beside. */
const EDGE = 16
const GAP = 8
/** The least room a menu below or above its bar is still used in: a few rows and its search field. */
const USABLE = 160
/**
 * The least room under its chip a tall menu beside its bar opens level with it in: the model picker's search field and
 * two of its rows. With less, as near the window's foot, it would show the field and part of one row.
 */
const LEVEL_ROOM = 200

/**
 * Where on screen a menu goes that must leave every row of its bar in sight, as the model picker and the chooser of
 * where a model runs must, the run button's reason among them: beside the bar where the window has room for the menu,
 * right before left, level with its chip. One too low to show whole there is lifted, as far as it must; but one taller
 * than half the window stays level, scrolling in the room under the chip while that holds its search field and two
 * rows, as lifted it would open far above what opened it. With less room there, as near the window's foot, it opens
 * above the chip itself, by its bottom edge, at the chip rather than across the bar: over the rows above the chip,
 * which a choice of the chip's leaves for a moment, and off those below it, the run button among them. Otherwise
 * below the bar, or above it when that has more room. A menu above is placed
 * by its `bottom` edge, so that rows it gains later, as a list unfolds, push it up, away from the bar; one placed by
 * its `top` grows down. `height` is the room from that edge to the window's far edge, which it scrolls within, so it
 * never covers the bar or runs off the window however much it grows. A bar that leaves too little room on every side,
 * as a card zoomed in to fill the window does, gets its menu below or above the chip itself, over the bar: a menu a
 * few rows tall, or one off the window, could not be used.
 */
export function besideBar(chip: Box, bar: Box, menu: Size, screen: Size): Placement {
  const right = screen.width - EDGE - (bar.right + GAP) >= menu.width
  if (right || bar.left - GAP - EDGE >= menu.width) {
    const tall = 2 * menu.height > screen.height - 2 * EDGE
    const level = tall && screen.height - EDGE - chip.top >= LEVEL_ROOM
    const over = chip.top - GAP - EDGE
    if (tall && !level && over >= LEVEL_ROOM)
      return { x: Math.max(EDGE, Math.min(chip.left, screen.width - EDGE - menu.width)), bottom: chip.top - GAP, height: over }
    const top = Math.max(EDGE, level ? chip.top : Math.min(chip.top, screen.height - EDGE - menu.height))
    return { x: right ? bar.right + GAP : bar.left - GAP - menu.width, top, height: screen.height - EDGE - top }
  }
  const x = Math.max(EDGE, Math.min(chip.left, screen.width - EDGE - menu.width))
  const below = screen.height - EDGE - (bar.bottom + GAP)
  const above = bar.top - GAP - EDGE
  if (Math.max(below, above) < USABLE) return place(chip, menu, screen, 'below', 'start', GAP)
  if (menu.height <= below || below >= above) return { x, top: bar.bottom + GAP, height: below }
  return { x, bottom: bar.top - GAP, height: above }
}

/**
 * Where the menu of what a card lacks to run goes, its 缺 N 项, which the card's run button opens too: off that button,
 * which it would cover, and inside `room`, the window less the inspector, which says the same. Above the chip's row
 * where it fits there, over only the card's own picture and prompt, inside the card's sides, as from the chip it would
 * run over the next card; one wider than the card is centred on it. Otherwise beside the card, as `besideBar` places one.
 */
export function offRun(chip: Box, card: Box, menu: Size, room: Size): Placement {
  const above = chip.top - GAP - EDGE
  if (menu.height > above) return besideBar(chip, card, menu, room)
  const wide = card.right - card.left
  const x = menu.width > wide ? card.left + (wide - menu.width) / 2 : Math.min(Math.max(chip.left, card.left), card.right - menu.width)
  return { x: Math.max(EDGE, Math.min(x, room.width - EDGE - menu.width)), bottom: chip.top - GAP, height: above }
}

/** The window less the canvas's inspector, beside it or, in a narrow window, above it, for a menu that keeps off it. */
function clearOfInspector(from: Element, screen: Size): Size {
  const panel = from.closest('.canvas')?.querySelector(':scope > .inspector')?.getBoundingClientRect()
  const zero = { left: 0, top: 0, right: 0, bottom: 0, gap: 0 }
  const room = clearOfPanel(
    { w: screen.width, h: screen.height },
    zero,
    panel ? { x: panel.left, y: panel.top, w: panel.width, h: panel.height } : null,
  )
  return { width: room.w, height: room.h }
}

/**
 * A chip that shows a setting and opens a small menu to change it, below it, or above when there is more room there;
 * its ⌄ says it opens one, which a static chip (`ui/labels`) has not. The menu closes on a pick, a click elsewhere or
 * Escape. `title` shows as the app's tip and is read out as its
 * description; `name` names a chip whose label is an icon. `warn` marks a setting that keeps the recipe from running;
 * `wide` gives the menu room for rows of details, and opens it where it covers none of the bar's rows (`besideBar`), nor, on a card, the inspector.
 * `ofRun` marks the menu of what a card's run button lacks, which on a card opens off that button (`offRun`).
 * `menuClass` styles a menu that needs more than the others: it opens in the top layer, away from the chip's styles.
 */
export function Chip({
  label,
  title,
  name,
  warn,
  wide,
  ofRun,
  menuClass,
  shown,
  pulse,
  children,
}: {
  label: ReactNode
  title?: string
  name?: string
  warn?: boolean
  wide?: boolean
  ofRun?: boolean
  menuClass?: string
  /** Whether the menu is open and how to open or close it, for a chip whose menu something else opens too. */
  shown?: readonly [boolean, (open: boolean) => void]
  /** Counts the times it was asked to flash, to say "here": each new count flashes it once. */
  pulse?: number | undefined
  children: (close: () => void) => ReactNode
}) {
  const own = useState(false)
  const [open, setOpen] = shown ?? own
  const root = useRef<HTMLSpanElement>(null)
  // On a card, its whole card is its bar: a menu over the card would hide the picture and the prompt it is for. Nor
  // does a card's menu cover the inspector, which shows the same recipe and stays open beside it.
  const where = (chip: Box, menu: Size, screen: Size) => {
    const card = root.current?.closest('.card2d')
    if (ofRun && card) return offRun(chip, card.getBoundingClientRect(), menu, clearOfInspector(card, screen))
    if (wide && card) return besideBar(chip, card.getBoundingClientRect(), menu, clearOfInspector(card, screen))
    return wide
      ? besideBar(chip, root.current?.closest('.bar')?.getBoundingClientRect() ?? chip, menu, screen)
      : place(chip, menu, screen, 'below', 'start', 6)
  }
  return (
    <span className="chip-wrap" ref={root}>
      {pulse !== undefined && <Flash key={pulse} />}
      <button
        className={warn ? 'chip warn' : 'chip'}
        aria-expanded={open}
        aria-label={name}
        aria-description={title}
        data-tip={title}
        onClick={() => setOpen(!open)}
      >
        {label}
        <span className="chip-chevron">
          <ChevronDown />
        </span>
      </button>
      {open && (
        <Popover
          anchor={root}
          where={where}
          className={['menu', wide && 'wide', menuClass].filter(Boolean).join(' ')}
          close={() => setOpen(false)}
        >
          {children(() => setOpen(false))}
        </Popover>
      )}
    </span>
  )
}

/**
 * The glow round a chip flashed once, at the camera's speed as a picture's flash (`View.pulse`). With motion off there
 * is none: a chip flashed says why in its own tone, such as 对比's warn while the model refused is picked.
 */
function Flash() {
  const ms = duration('glide', PULSE_MS)
  return ms > 0 ? <span className="pulse" style={{ animationDuration: `${ms}ms` }} aria-hidden="true" /> : null
}

/**
 * The menu a run button opens itself, for what keeps its run from going that no chip beside it holds, as a workflow its
 * server's owner declined: open while `shown` says, off the button in `anchor` as a chip's `ofRun` menu opens off it.
 * `menuClass` styles it in place of the narrow menu of what a recipe lacks.
 */
export function RunMenu({
  anchor,
  shown: [open, setOpen],
  menuClass = 'lacks',
  children,
}: {
  anchor: RefObject<HTMLElement | null>
  shown: readonly [boolean, (open: boolean) => void]
  menuClass?: string
  children: (close: () => void) => ReactNode
}) {
  const where = (at: Box, menu: Size, screen: Size) => {
    const card = anchor.current?.closest('.card2d')
    return card
      ? offRun(at, card.getBoundingClientRect(), menu, clearOfInspector(card, screen))
      : place(at, menu, screen, 'above', 'start', 6)
  }
  return (
    open && (
      <Popover anchor={anchor} where={where} className={`menu ${menuClass}`} close={() => setOpen(false)}>
        {children(() => setOpen(false))}
      </Popover>
    )
  )
}

/**
 * An icon that opens a menu of actions, for a bar with more than it can show at once; without `icon`, `label` as a
 * text link, which says what it does itself. The menu opens upward, above the bar (below it with no room there), and
 * closes on a pick, a click elsewhere or Escape. `children` gets how to close it and the icon's element, for a card
 * that should unfold from there. `menuClass` styles the menu, as `Chip`'s does.
 */
export function IconMenu({
  label,
  icon,
  name,
  small,
  menuClass,
  children,
}: {
  label: string
  icon?: ReactNode
  /** Shown beside `icon`, as `IconButton`'s is. */
  name?: string
  small?: boolean
  menuClass?: string
  children: (close: () => void, anchor: HTMLElement | null) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  return (
    <span className="chip-wrap icon-menu" ref={root}>
      <button
        ref={button}
        className={icon ? `icon-button${name ? ' named' : ''}${small ? ' small' : ''}` : 'link'}
        aria-label={label}
        aria-expanded={open}
        data-tip={open || !icon || label === name ? undefined : label}
        onClick={() => setOpen(!open)}
      >
        {icon ?? label}
        {icon && name && <span className="button-name">{name}</span>}
      </button>
      {open && (
        <Popover
          anchor={root}
          where={(at, menu, screen) => place(at, menu, screen, 'above', 'center', 8)}
          className={menuClass ? `menu up ${menuClass}` : 'menu up'}
          role="menu"
          close={() => setOpen(false)}
        >
          {children(() => setOpen(false), button.current)}
        </Popover>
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
  badge,
  open,
  inner = false,
  onPick,
  onDrag,
}: {
  icon?: ReactNode
  label: string
  hint?: string
  /**
   * Why it cannot be picked now; it still shows, greyed, with this as its tip. `aria-disabled`, not `disabled`, which
   * would keep the tip, the only place that says why, from both the pointer and the keyboard.
   */
  disabled?: string
  /** The word of the app's set (`BLOCKED`) that says at a glance why it is `disabled`, whose tip opens with it. */
  badge?: string
  /** Whether the choices it asks with show under it, for one that asks. */
  open?: boolean
  /** It is one of those choices. */
  inner?: boolean
  onPick(): void
  /** Dragging the row starts this in place of the page's own drag, which would carry only a picture of the row. */
  onDrag?: () => void
}) {
  const drag = disabled ? undefined : onDrag
  return (
    <button
      className={`menu-item menu-action${inner ? ' menu-choice-row' : ''}`}
      role="menuitem"
      aria-expanded={open}
      aria-disabled={disabled ? 'true' : undefined}
      aria-description={disabled}
      data-tip={disabled}
      onClick={disabled ? undefined : onPick}
      draggable={!!drag}
      onDragStart={
        drag &&
        ((e) => {
          e.preventDefault()
          drag()
        })
      }
    >
      <span className="menu-action-name">
        {icon}
        {label}
        {badge && <MenuBadge word={badge} />}
      </span>
      {hint && <span className="quiet-inline">{hint}</span>}
      {open !== undefined && <ChevronDown />}
    </button>
  )
}

/** A menu row's state word (`MenuAction`'s `badge`), which its tip already reads out. */
export const MenuBadge = ({ word }: { word: string }) => (
  <span className="unavailable-badge" aria-hidden="true">
    <span className="unavailable-word">{word}</span>
  </span>
)

/**
 * A choice's name with one fact about it after it as a chip, such as a model's 质量 or the base model a LoRA is made
 * for: a fact of its own, not words run on into the name.
 */
export const NameChip = ({ name, chip }: { name: string; chip: string | undefined }) => (
  <span className="menu-action-name">
    {name}
    {chip && <Tag>{chip}</Tag>}
  </span>
)

/**
 * One choice in a chip's menu, with `title` as its tip, read out as its description, and ✓ on the one picked, in a column
 * every choice keeps so that the details of all line up. `unsupported` says why what it sets cannot be taken: the choice
 * shows greyed, as 不支持 with that as its tip, so a menu lists the same choices whatever it is for. `taken` greys one
 * that something else holds already, saying where, as it is no lack of support.
 */
export function MenuItem({
  picked,
  onPick,
  title,
  unsupported,
  taken,
  children,
}: {
  picked: boolean
  onPick: () => void
  title?: string | undefined
  unsupported?: string
  taken?: string
  children: ReactNode
}) {
  const tip = unsupported === undefined ? title : blockedTip('unsupported', unsupported)
  const blocked = unsupported !== undefined || taken !== undefined
  return (
    <button
      className="menu-item"
      role="menuitemradio"
      aria-checked={picked}
      aria-disabled={blocked ? 'true' : undefined}
      aria-description={tip}
      data-tip={tip}
      onClick={blocked ? undefined : onPick}
    >
      <span className="menu-choice">{children}</span>
      {unsupported !== undefined && <StateBadge state="unsupported" why={unsupported} icon={<Off />} />}
      {taken !== undefined && <span className="quiet-inline">{taken}</span>}
      <span className="menu-check" aria-hidden="true">
        {picked && '✓'}
      </span>
    </button>
  )
}
