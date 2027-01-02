import type { Presence } from '@picreation/kernel/shared/auth'
import { PROMPT } from '@picreation/kernel/shared/image'
import { CARD_CHROME } from '@picreation/kernel/shared/layout'
import type { CSSProperties, ReactNode } from 'react'
import * as act from '../../actions'
import { hueOf } from '../../chrome/Header'
import { RenameField } from '../../chrome/ViewMenu'
import { Close, Text as TextGlyph } from '../../icons'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import type { Tier } from '../lod'

export interface CommonCardProps {
  store: Store
  id: string
  /** Where the media is, in the world: the node's box. The title row is drawn above it and the prompt below. */
  rect: Rect
  tier: Tier
  /** Its title row says its name (`Drawn`); true unless it is held while too narrow on screen to read it. */
  titled?: boolean
  selected: boolean
}

/**
 * World px above a card's media that its title row takes at `full`, the row, 20, and the gap under it, 8; and under it
 * that its prompt takes, one 20 px line and its padding. New cards are placed clear of the others by these.
 */
const { top: TITLE_ROW, bottom: PROMPT_ROW } = CARD_CHROME
/** World px around a card's box that its outline, port and the results peeking out behind it reach into. */
const REACH = { x: 30, y: 10 }

/** The world box a card at `tier` takes with its media on `rect`: with its title row above and its prompt below. */
export function cardBox(rect: Rect, tier: Tier): Rect {
  const above = tier === 'full' ? TITLE_ROW : tier === 'compact' ? 2 * TITLE_ROW : 0
  const below = tier === 'full' ? PROMPT_ROW : 0
  return { x: rect.x, y: rect.y - above, w: rect.w, h: rect.h + above + below }
}

/**
 * The world box card `el`, at `tier` with its media on `rect`, takes with all it draws now: a selected or hovered card's
 * control row grows it past `cardBox`. Its height is measured, which a transform does not change. An open one is its
 * title and its picture alone: the rest stands apart from it, at first within it until it is placed (`usePromptEditing`).
 */
export function drawnBox(el: HTMLElement | null, rect: Rect, tier: Tier): Rect {
  const box = cardBox(rect, tier)
  if (el?.querySelector('.card2d-body.open')) return { ...box, h: box.h - PROMPT_ROW }
  return el ? { ...box, h: Math.max(box.h, el.offsetHeight - 2 * REACH.y) } : box
}

/**
 * Where a card is drawn: its wrapper takes in everything the card paints, so it can contain its own layout and paint,
 * and lets the pointer through outside the card itself. `--w`, the card's width, sizes what a block and a dot show,
 * which must still read on screen at the zoom they are drawn at; `--seen` is the hue of `seenBy`, who has it selected.
 */
export function placed(rect: Rect, tier: Tier, seenBy?: Presence): CSSProperties {
  const box = cardBox(rect, tier)
  return {
    transform: `translate(${box.x - REACH.x}px, ${box.y - REACH.y}px)`,
    width: box.w + 2 * REACH.x,
    padding: `${REACH.y}px ${REACH.x}px`,
    '--w': `${rect.w}px`,
    ...(seenBy && { '--seen': hueOf(seenBy.principalId) }),
  } as CSSProperties
}

/**
 * The name of someone else who has the card selected, above its title in their colour, beside the dashed outline the
 * card's `seen` class draws (design §9). Edits are last-writer-wins, so this is the only warning before one person's
 * change overwrites the other's.
 */
export function SeenTag({ by }: { by: Presence | undefined }) {
  return by ? <span className="card2d-seen">{by.name}</span> : null
}

/** Whether two objects hold the same values under the same keys. */
function sameFields(a: object, b: object): boolean {
  const keys = Object.keys(a) as (keyof typeof a)[]
  return keys.length === Object.keys(b).length && keys.every((k) => Object.is(a[k], b[k]))
}

/**
 * A card's rect, and an other card's view of its type, are new objects on every render of the layer; a card draws again
 * only when one of their values changes.
 */
export function sameProps<P extends { rect: Rect }>(a: P, b: P): boolean {
  return (Object.keys(a) as (keyof P)[]).every((k) =>
    k === 'rect' || k === 'view' ? sameFields(a[k] as object, b[k] as object) : Object.is(a[k], b[k]),
  )
}

/**
 * The title row above a card: what it is, its name, and its badges at the end. With `rename`, the card's name is a
 * field while the store asks to rename it (`renameNode`), which a double-click on the name does (usePointerGestures).
 * Not `titled`, it keeps its room and its warnings but draws nothing else (`Drawn`).
 */
export function TitleRow({
  icon,
  name,
  rename,
  renaming = false,
  titled = true,
  children,
}: {
  icon: ReactNode
  name: string
  rename?: { store: Store; id: string }
  /** A requested rename keeps the title visible even when this level of detail normally hides it. */
  renaming?: boolean
  titled?: boolean
  children?: ReactNode
}) {
  return (
    <div className={titled || renaming ? 'card2d-title' : 'card2d-title untitled'}>
      {icon}
      <span className="card2d-name">{rename ? <CardName {...rename} name={name} /> : name}</span>
      {children}
    </div>
  )
}

/** Node `id`'s name, or the field it is renamed in: Enter or leaving it keeps the name, Esc the old one. */
function CardName({ store, id, name }: { store: Store; id: string; name: string }) {
  const renaming = useStore(store, (s) => s.renameNode === id)
  if (!renaming) return name
  return (
    <RenameField
      name={name}
      label="名称"
      done={(next) => {
        store.set({ renameNode: null })
        if (next && next !== name) act.rename(store, id, next)
      }}
    />
  )
}

export function CloseCard({ close }: { close(): void }) {
  return (
    <button className="card2d-icon card2d-drop" aria-label="关闭" data-tip="关闭" onClick={close}>
      <Close />
    </button>
  )
}

export function SnippetPort() {
  return (
    <button
      type="button"
      className="card2d-icon card2d-snippet-add"
      data-port-in={PROMPT}
      aria-label="引入提示词片段"
      data-tip="引入提示词片段"
    >
      <TextGlyph />
    </button>
  )
}
