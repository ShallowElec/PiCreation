/**
 * The canvas's one add panel (addRows.ts says what it lists), and the menus a right-click on a card or a wire opens.
 * Both sit over the canvas at the point they opened from, kept inside the window, and hold the keys while they show.
 */
import { newPictureRecipe } from '@picreation/kernel/shared/standing'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { failed } from '../actions'
import { api } from '../bridge'
import * as icon from '../icons'
import { isEnter } from '../keys'
import { holdModal } from '../modal'
import { jump, placeAt } from '../places/places'
import { moveInMenu } from '../popover'
import { useKeymap, useWhenContext } from '../registry'
import { holds, useStore, type Store } from '../store'
import { toast } from '../toast'
import { Chip, Stat } from '../ui/labels'
import { addRows, chipsOf, SECTIONS, shownRows, type AddFrom, type AddRow, type Category } from './addRows'
import type { Point, Rect } from './camera'
import { MenuBadge } from './controls'
import { intersects } from './geometry'
import { PlaceChooser, useOnlyPlace, type SinglePlace } from './ModelPicker'

/** The panel's width and its greatest height. */
export const PANEL = { w: 340, h: 460 }
const CARD_W = 260
const GAP = 8

/** What each kind of row is drawn as in its tinted tile. */
export const TILES: Record<AddRow['tile'], () => ReactNode> = {
  image: icon.Picture,
  video: icon.Film,
  audio: icon.Headphones,
  text: icon.Text,
  note: icon.Note,
  frame: icon.Frame,
  plugin: icon.Plugin,
  step: icon.Pencil,
  command: icon.Spark,
  paste: icon.Copy,
  import: icon.Import,
}
const RUNS_ON: Record<NonNullable<AddRow['runsOn']>, { name: string; Icon: () => ReactNode }> = {
  local: { name: '本机', Icon: () => <icon.Monitor /> },
  cloud: { name: '云端', Icon: icon.Globe },
  machine: { name: '远程', Icon: () => <icon.Machine /> },
}

/**
 * `at` (on the canvas's screen) moved in as far as a box of `size` needs to stay `GAP` inside `room`, which starts at
 * the screen's corner unless it says where. A box too wide for the room, as in a phone's window, reaches out of it on
 * the left, over the toolbar's edge, rather than past the window's right one.
 */
export const inside = (
  at: Point,
  size: { w: number; h: number },
  { x = 0, y = 0, w, h }: { x?: number; y?: number; w: number; h: number },
): Point => ({
  x: Math.min(Math.max(at.x, x + GAP), x + w - size.w - GAP),
  y: Math.max(y + GAP, Math.min(at.y, y + h - size.h - GAP)),
})

/** The box round a wire's end at `at` that the panel and its preview keep off: there the new card's preview shows. */
const wireEnd = (at: Point): Rect => ({ x: at.x - GAP, y: at.y - GAP, w: 2 * GAP, h: 2 * GAP })

/**
 * Where the panel opened by a wire let go at `at` goes (its top-left corner): right of that point, else left of it, else
 * above it and above `source`, the card the wire came from; else, where those leave none clear, beside any side of the
 * point, the card or any of `others`, the other cards drawn in the window and the selection's toolbar, so a gap between
 * them is found wherever it is. Each is kept inside `room`. It takes the spot that covers least of the source card,
 * then leaves the point, where the wire ends and the new card's preview is, uncovered, then covers least of the others'
 * pictures and controls, then is nearest the point: the source card's run button and chips matter most, and a panel
 * over another card's controls far away is worse than one in a free gap a little further off.
 */
export function panelSpot(at: Point, room: Rect, source: Rect | null | undefined, others: readonly Rect[] = []): Point {
  const top = Math.min(at.y, source?.y ?? at.y) - GAP - PANEL.h
  const point = wireEnd(at)
  const overlap = (p: Point, r: Rect) => {
    const w = Math.min(p.x + PANEL.w, r.x + r.w) - Math.max(p.x, r.x)
    const h = Math.min(p.y + PANEL.h, r.y + r.h) - Math.max(p.y, r.y)
    return w > 0 && h > 0 ? w * h : 0
  }
  const away = (p: Point) => Math.hypot(Math.max(p.x - at.x, 0, at.x - (p.x + PANEL.w)), Math.max(p.y - at.y, 0, at.y - (p.y + PANEL.h)))
  const near = source ? [source, ...others] : []
  const xs = [at.x + GAP, at.x - GAP - PANEL.w, at.x - PANEL.w / 2, ...near.flatMap((r) => [r.x - GAP - PANEL.w, r.x + r.w + GAP])]
  const ys = [
    at.y,
    at.y - PANEL.h,
    at.y + GAP,
    top,
    ...(source ? [Math.max(at.y, source.y + source.h) + GAP] : []),
    ...near.flatMap((r) => [r.y - GAP - PANEL.h, r.y + r.h + GAP]),
  ]
  const spots = source
    ? xs.flatMap((x) => ys.map((y) => ({ x, y })))
    : [
        { x: at.x + GAP, y: at.y },
        { x: at.x - GAP - PANEL.w, y: at.y },
        { x: at.x - PANEL.w / 2, y: top },
      ]
  return spots
    .map((p) => inside(p, PANEL, room))
    .map((p) => ({
      p,
      card: source ? overlap(p, source) : 0,
      point: intersects({ ...p, ...PANEL }, point) ? 1 : 0,
      others: others.reduce((sum, r) => sum + overlap(p, r), 0),
      away: away(p),
    }))
    .reduce((best, s) => {
      const order = s.card - best.card || s.point - best.point || s.others - best.others || s.away - best.away
      return order < 0 ? s : best
    }).p
}

/**
 * Where the panel, `h` tall, goes when a control asked for it (its top-left corner): `by` is that control's box on
 * screen, or the empty one where a right-click menu stood. Under it, else over it, else at its level beside both it and
 * `source`, the card it is asked for, on the nearer side: the first of these in `room` that leaves both in sight, or,
 * where the card leaves no room for that, the control.
 */
function panelBy(by: Rect, h: number, room: Rect, source: Rect | null | undefined): Point {
  const size = { w: PANEL.w, h }
  const y = by.y + by.h + GAP
  const far = (x: number) => Math.abs(x + (PANEL.w - by.w) / 2 - by.x)
  // Zoomed out, a card is narrower than the toolbar over it.
  const sides = source
    ? [Math.max(source.x + source.w, by.x + by.w) + GAP, Math.min(source.x, by.x) - GAP - PANEL.w].sort((a, b) => far(a) - far(b))
    : []
  const spots = [{ x: by.x, y }, { x: by.x, y: by.y - GAP - h }, ...sides.map((x) => ({ x, y }))].map((p) => inside(p, size, room))
  const leaves = (r: Rect) => (p: Point) => !intersects({ ...p, ...size }, r)
  const seen = spots.filter(leaves(by))
  return (source && seen.find(leaves(source))) ?? seen[0] ?? spots[0]!
}

/** Closes on a press anywhere outside `ref`'s element, and holds the canvas's keys while open. */
function useDismiss(ref: { current: HTMLElement | null }, close: () => void) {
  useEffect(() => holdModal('add'), [])
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close()
    }
    window.addEventListener('pointerdown', outside, true)
    return () => window.removeEventListener('pointerdown', outside, true)
  }, [ref, close])
}

/**
 * The add panel opened `from` somewhere, at `at` on the canvas's screen, or by `by`, the box there of what asked for it
 * (`panelBy`), kept in `room` there, the part the inspector leaves. On a drop from a picture, each model row carries its
 * own input role.
 */
export function AddPanel({
  store,
  from,
  at,
  by,
  room,
  source,
  others,
  solo,
  canEdit,
  close,
  pick,
  pasteBlocked,
}: {
  store: Store
  from: AddFrom
  at: Point
  by?: Rect | undefined
  room: Rect
  /** Where the card it was opened from is drawn on the screen, with its controls, which the preview keeps off. */
  source?: Rect | null
  /** The other cards drawn in the window and the selection's toolbar, on the screen, which it keeps off where it can. */
  others?: readonly Rect[]
  /** The one picture selected, whose edit steps it lists. */
  solo: string | null
  /** Whether picture `id` can be edited now. */
  canEdit(id: string): boolean
  close(): void
  pick(row: AddRow): void
  /** Why 粘贴 cannot read the clipboard on this page; undefined when it can. */
  pasteBlocked?: string
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const { entries } = useStore(store, (s) => s.contributions)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayInstall = useStore(store, (s) => holds(s, 'admin'))
  const recent = useStore(store, (s) => s.preferences.recentAdds)
  const context = useWhenContext(store)
  const keymap = useKeymap(store)
  const [query, setQuery] = useState('')
  const shortcut = from.from === 'output' && from.category
  const [category, setCategory] = useState<Category | 'all'>('all')
  const [active, setActive] = useState(0)
  const [asking, setAsking] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [now] = useState(() => Date.now())
  const model = useStore(store, (s) => newPictureRecipe(s.settings, s.backend).model)
  const rows = useMemo(
    () =>
      addRows({ from, mayEdit, mayInstall, doc, backend, envs, entries, context, keymap, solo, canEdit, query, model, now, pasteBlocked }),
    [from, mayEdit, mayInstall, doc, backend, envs, entries, context, keymap, solo, canEdit, query, model, now, pasteBlocked],
  )
  const shown = shownRows(rows, shortcut || category, query, recent)
  const current = shown[Math.min(active, shown.length - 1)]?.row
  const tier = useStore(store, (s) => s.settings.tier)
  const onlyPlace = useOnlyPlace(store, backend)
  const direct = (row: AddRow) =>
    row.places && row.action.do === 'picture' && row.action.model ? onlyPlace(row.action.model, tier, undefined, row.places) : undefined
  const target = current && direct(current)
  const ref = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const activeRow = useRef<HTMLButtonElement>(null)
  // What had the keyboard's focus as it opened, as the button that asked for it: its field takes the focus from there.
  const [before] = useState(() => document.activeElement as HTMLElement | null)
  useDismiss(ref, close)
  // Its greatest height so far: over the control that asked, its foot stands right at it, and a search that shortens its
  // list does not move it.
  const [tall, setTall] = useState(0)
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0
    if (h > tall) setTall(h)
  }, [shown, asking, tall])
  // In braces: Chromium's scrollIntoView now returns a promise, which React would take for the effect's cleanup.
  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const select = async (row: AddRow, id: string, where: string) => {
    if (saving) return
    const { here } = store.operation()
    const live = () => {
      const s = store.state
      return !!ref.current && here() && s.online && !s.paused && !s.signedOut && holds(s, 'edit') && holds(s, 'run')
    }
    const chosen = () => store.state.backend.runsOn[id]
    setSaving(true)
    try {
      await api.runOn(id, where)
      // The RPC and the backend channel arrive independently. An inferred default is not a saved choice.
      await store.until(() => !live() || chosen() !== undefined)
      if (!live()) return
      if (chosen() === where) pick(row)
      else toast('运行位置已更改，请重新选择')
      setAsking(null)
    } finally {
      setSaving(false)
    }
  }
  const choose = (row: AddRow | undefined) => {
    if (saving || !row || row.disabled) return
    if (!row.places || row.action.do !== 'picture' || !row.action.model) return pick(row)
    const only = row === current ? target : direct(row)
    // Without a wire, a draft can still be opened before a choice is made.
    if (!only && !row.action.role) return pick(row)
    if (!holds(store.state, 'run')) return toast('需要运行权限才能指定运行位置')
    if (only) void select(row, row.action.model, only.backend).catch(failed)
    else setAsking(row.key)
  }
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const n = shown.length
      if (n) setActive((a) => (Math.min(a, n - 1) + (e.key === 'ArrowDown' ? 1 : -1) + n) % n)
    } else if (isEnter(e)) {
      // What the row adds takes the focus before the key's default lands, as a new picture's description does, which
      // would start with a new line.
      e.preventDefault()
      if (!e.repeat) choose(current)
    } else if (e.key === 'Tab') {
      e.preventDefault()
      if (current) setQuery(current.name)
    } else if (e.key === 'Escape') {
      // One step out at a time: the words typed, then the chip, then the panel, which gives the focus back.
      e.stopPropagation()
      if (query) setQuery('')
      else if (category !== 'all') setCategory('all')
      else {
        close()
        before?.focus({ preventScroll: true })
      }
    }
  }
  const narrow = (next: () => void) => {
    next()
    setActive(0)
  }

  // Only a wire's end is a point to keep clear; elsewhere `at` is where the panel's corner was asked to be.
  const box = by ? panelBy(by, tall, room, source) : from.from === 'output' ? panelSpot(at, room, source, others) : inside(at, PANEL, room)
  const requested = asking && rows.find((row) => row.key === asking)
  if (requested && requested.action.do === 'picture' && requested.action.model && (requested.places || saving)) {
    const id = requested.action.model
    return (
      <div
        ref={ref}
        className="add-panel add-places"
        style={{ left: box.x, top: box.y }}
        role="dialog"
        aria-label="在哪里运行"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            if (!saving) setAsking(null)
          } else if ((e.key === 'Enter' && e.repeat) || moveInMenu(e.currentTarget, e.key)) e.preventDefault()
        }}
      >
        <button className="menu-item" autoFocus disabled={saving} onClick={() => setAsking(null)}>
          <icon.ArrowBack />
          返回
        </button>
        <div inert={saving} aria-busy={saving}>
          <PlaceChooser
            store={store}
            info={backend}
            doc={doc}
            library={store.state.models.models}
            gpu={store.state.gpu}
            model={id}
            tier={tier}
            ask
            places={requested.places}
            close={close}
            choose={(where) => void select(requested, id, where).catch(failed)}
            onKeys={(plugin) => {
              close()
              jump(store, placeAt('engine', plugin))
            }}
          />
        </div>
      </div>
    )
  }
  // Beside the panel on the right, or on its left where the room has none there. Where both would cover the card it was
  // opened from, its run button and chips among them, or the wire's end, which the panel was placed off, it does not
  // show: the rows still say what each adds.
  const sides = [PANEL.w + GAP, -CARD_W - GAP]
  const kept = [source, from.from === 'output' ? wireEnd(at) : null].filter((r): r is Rect => !!r)
  const fits = (left: number) => box.x + left >= room.x + GAP && box.x + left + CARD_W <= room.x + room.w - GAP
  const clear = (left: number) => kept.every((r) => !intersects({ x: box.x + left, y: box.y, w: CARD_W, h: PANEL.h }, r))
  const cardLeft = kept.length ? sides.find((l) => fits(l) && clear(l)) : (sides.find(fits) ?? -CARD_W - GAP)
  let section: string | null = null
  const searchLabel = shortcut ? '搜索模型' : '搜索卡片、模型、步骤、命令'
  return (
    <div
      ref={ref}
      className="add-panel"
      style={{ left: box.x, top: box.y } as CSSProperties}
      role="dialog"
      aria-label="添加"
      aria-busy={saving}
      // The keys are the search field's: a press on a chip or a row leaves the focus there, where a browser
      // would move it to the button pressed, or to the page.
      onMouseDown={(e) => e.target !== field.current && e.preventDefault()}
    >
      <input
        ref={field}
        className="add-search"
        autoFocus
        readOnly={saving}
        value={query}
        placeholder={searchLabel}
        aria-label={searchLabel}
        onChange={(e) => narrow(() => setQuery(e.target.value))}
        onKeyDown={keys}
      />
      {!shortcut && (
        <div className="add-chips">
          {chipsOf(rows).map(([c, name]) => (
            <Chip key={c} selected={c === category} onClick={() => narrow(() => setCategory(c))}>
              {name}
            </Chip>
          ))}
        </div>
      )}
      <div className="add-list" role="listbox" aria-label="可以添加的">
        {shown.length === 0 && <p className="add-none">{query ? '没有找到' : '这里没有可以添加的'}</p>}
        {shown.map(({ row, section: s }, i) => {
          const label = s !== section && SECTIONS[s]
          section = s
          const Tile = TILES[row.tile]
          const where = row.runsOn && RUNS_ON[row.runsOn]
          const input = row.action.do === 'picture' && row.action.role
          // Clip a long model name before the role so that two frame choices stay distinguishable.
          const split = input ? row.name.lastIndexOf(' · ') : -1
          const only = row === current ? target : direct(row)
          const location = only
            ? `选用${only.kind}「${only.name}」${only.away ? '（未连接）' : ''}`
            : [where?.name, row.about.place].filter((n, i, all) => n && all.indexOf(n) === i).join(' · ')
          return (
            <div key={`${s} ${row.key}`} className="add-group">
              {label && <h4>{label}</h4>}
              <button
                ref={row === current ? activeRow : undefined}
                role="option"
                aria-selected={row === current}
                aria-disabled={saving || !!row.disabled}
                aria-label={row.disabled || row.unable ? `${row.name}：${row.disabled ?? row.unable}` : row.name}
                aria-description={input || only ? `${location}，${only?.cost ?? row.about.cost}` : undefined}
                data-tip={only?.away ?? only?.label ?? row.unable ?? (row.needs && row.disabled)}
                className={`add-item tile-${row.tile}${row === current ? ' on' : ''}${row.unable ? ' unable' : ''}`}
                onPointerMove={() => i !== active && setActive(i)}
                onClick={() => choose(row)}
              >
                <span className="add-tile">
                  <Tile />
                </span>
                <span className="add-name">
                  {split < 0 ? (
                    row.name
                  ) : (
                    <span className="add-input-title">
                      <span>{row.name.slice(0, split)}</span>
                      <span>{row.name.slice(split)}</span>
                    </span>
                  )}
                  {(input || only) && <small className="add-location">{location}</small>}
                </span>
                {row.needs ? (
                  <NeedsBadge needs={row.needs} />
                ) : row.disabled ? (
                  <small className="add-why">{row.disabled}</small>
                ) : input || only ? (
                  <small className="add-price">{only?.cost ?? row.about.cost}</small>
                ) : where ? (
                  <span className="add-where" data-tip={`运行于${where.name}`}>
                    <where.Icon />
                  </span>
                ) : (
                  row.hint && <kbd>{row.hint}</kbd>
                )}
              </button>
            </div>
          )
        })}
      </div>
      <footer className="add-footer">
        {[
          ['↑↓', '选择'],
          ['↵', saving ? '正在保存…' : target ? '选用' : '添加'],
          ['Esc', '关闭'],
        ].map(([key, what]) => (
          <span key={key}>
            <kbd>{key}</kbd>
            {what}
          </span>
        ))}
      </footer>
      {current && cardLeft !== undefined && <AboutCard row={current} left={cardLeft} only={target} />}
    </div>
  )
}

/** The kind of media a row waits for to be selected, as its tile draws it, with the kind's name. */
const NeedsBadge = ({ needs }: { needs: NonNullable<AddRow['needs']> }) => {
  const Tile = TILES[needs]
  return (
    <span className="unavailable-badge add-needs">
      <Tile />
      <span className="unavailable-word">{needs === 'image' ? '图片' : '视频'}</span>
    </span>
  )
}

/** What the active row is, beside the panel: a preview, a line on it, what a model can do, where it runs and its price. */
function AboutCard({ row, left, only }: { row: AddRow; left: number; only: SinglePlace | undefined }) {
  const about = only ? { ...row.about, place: only.name, cost: only.cost } : row.about
  const Tile = TILES[row.tile]
  return (
    <aside className={`add-about tile-${row.tile}`} style={{ left }}>
      {about.preview ? (
        <img src={about.preview} alt="" draggable={false} />
      ) : (
        <span className="add-tile">
          <Tile />
        </span>
      )}
      <b>{row.name}</b>
      {about.text && <p>{about.text}</p>}
      {(row.disabled ?? row.unable) && <p className="add-why">{row.disabled ?? row.unable}</p>}
      {!!about.tags?.length && (
        <div className="add-tags">
          {about.tags.map((t) => (
            <Chip key={t}>{t}</Chip>
          ))}
        </div>
      )}
      {(about.place || about.cost || about.seconds !== undefined) && (
        <div className="add-stats">
          {about.place && <Stat label="运行于">{about.place}</Stat>}
          {about.cost ? (
            <Stat label="价格">{about.cost}</Stat>
          ) : (
            about.seconds !== undefined && (
              <Stat label="模型估算" mono>
                约 {Math.max(1, Math.round(about.seconds))} 秒
              </Stat>
            )
          )}
        </div>
      )}
    </aside>
  )
}

/** One entry of a right-click menu: what it does, its key, and whether it is the current choice. */
export interface MenuEntry {
  label: string
  hint?: string
  picked?: boolean
  disabled?: string
  /** The state word that says why it is `disabled` (MenuAction's `badge`). */
  badge?: string
  run(): void
  /** What it asks first (`CardAction.choices`): picking it opens them under it. */
  choices?: readonly MenuEntry[]
  /** Dragging the entry starts this in place of the page's own drag (MenuAction's `onDrag`). */
  drag?: () => void
}

/**
 * A right-click menu at `at` on the canvas whose size is `room`: it closes as an entry is picked, or on Escape. ↓ and ↑
 * reach its entries from the canvas, as it opens without taking the focus.
 */
export function ContextMenu({
  label,
  entries,
  at,
  room,
  close,
}: {
  label: string
  entries: readonly (MenuEntry | 'line')[]
  at: Point
  room: { w: number; h: number }
  close(): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, close)
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') close()
      else if (ref.current && moveInMenu(ref.current, e.key)) e.preventDefault()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [close])
  const [asking, setAsking] = useState<string | null>(null)
  const rows = entries.flatMap((e) => (e !== 'line' && e.choices && e.label === asking ? [e, ...e.choices] : [e]))
  const inner = new Set(entries.flatMap((e) => (e === 'line' ? [] : (e.choices ?? []))))
  const box = inside(at, { w: 200, h: rows.length * 30 }, room)
  return (
    <div ref={ref} className="context-menu" role="menu" aria-label={label} style={{ left: box.x, top: box.y }}>
      {rows.map((e, i) =>
        e === 'line' ? (
          <hr key={i} />
        ) : (
          <button
            key={`${inner.has(e)}${e.label}`}
            className={inner.has(e) ? 'menu-choice-row' : undefined}
            aria-expanded={e.choices && e.label === asking}
            role={e.picked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={e.picked}
            disabled={!!e.disabled}
            data-tip={e.disabled}
            onClick={() => {
              if (e.choices) return setAsking(e.label === asking ? null : e.label)
              close()
              e.run()
            }}
            draggable={!!e.drag}
            onDragStart={(event) => {
              if (!e.drag) return
              event.preventDefault()
              e.drag()
              close()
            }}
          >
            <span>
              {e.label}
              {e.badge && <MenuBadge word={e.badge} />}
            </span>
            {e.hint && <kbd>{e.hint}</kbd>}
            {e.choices && <icon.ChevronDown />}
          </button>
        ),
      )}
    </div>
  )
}
