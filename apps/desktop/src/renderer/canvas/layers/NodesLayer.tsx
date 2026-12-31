import { stacked, type NodeRecord, type ProjectDocument } from '@picreation/core'
import { assetUrl, type BackendInfo, type Contribution } from '@picreation/kernel/shared/api'
import type { Presence } from '@picreation/kernel/shared/auth'
import {
  cardTitle,
  connectBlocker,
  freshness,
  readImage,
  shownResult,
  sockets,
  socketsFor,
  type ImageParams,
  type Role,
  type Socket,
} from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import { holdsWords, NOTE } from '@picreation/kernel/shared/text'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import { memo, useEffect, useLayoutEffect, useMemo, type ComponentProps } from 'react'
import { recommendationOf } from '../../agent/results'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import type { Frame } from '../EditLayer'
import { cardKey, type Arriving, type ModelPick } from '../../actions'
import type { CardActions } from '../CardControls'
import { ImageNode, type DropZones } from '../ImageNode'
import { lodOf } from '../lod'
import { MissingNode, NodeBoundary } from '../MissingNode'
import { ArrivingCard, OtherCard, PictureCard, TextCard } from '../NodeCard'
import { resolveNodeType } from '../nodeTypes'
import type { SpatialIndex } from '../spatial'
import type { RunningState } from '../stepState'
import { useView, type Pulse, type View } from '../view'
import { inputsByNode } from '../wires'

/** A picture on the canvas, with the box it takes and, while it is edited, the state looked at. */
export interface Picture {
  node: NodeRecord
  p: ImageParams
  rect: Rect
  frame: Frame | undefined
  /** Where the frame is drawn, when not over `rect`: see `editShown`. */
  box?: Rect | undefined
}

/**
 * `stack` with each shot's note just under its card on a board laid with the note on top, where the two still lie so: the card grows down with who comes along, over a note left less room than that.
 */
function belowTheirCards(stack: readonly NodeRecord[]): NodeRecord[] {
  const drawn = [...stack]
  for (const [i, note] of stack.entries()) {
    const card = stack[i - 1]
    if (note.type !== NOTE || !card || readImage(card)?.shotId === undefined) continue
    if (note.position.x === card.position.x && note.order === (card.order ?? 0) + 1) drawn.splice(i - 1, 2, note, card)
  }
  return drawn
}

/** What is being dragged over the canvas: where it will land, and the picture it would feed, if any. */
export interface Dropping {
  rects: Rect[]
  into: { node: string; zone: Role; choose?: boolean } | null
  /** A model stays under the pointer and is refused where its whole card would cover another, or when it only edits. */
  invalid?: '已有卡片' | '只能编辑图片'
  model?: boolean
}

/**
 * A picture that does not take the others off screen when drawing it throws, rendered again only when what it shows
 * changes. The picture's own memo spares the picture but not its boundary, a class rendered with every render of the
 * layer.
 */
const BoundedImage = memo(function BoundedImage({ store, ...props }: ComponentProps<typeof ImageNode> & { store: Store }) {
  const { node, title, rect, selected } = props
  return (
    <NodeBoundary
      node={node}
      fallback={() => <MissingNode id={node.id} rect={rect} selected={selected} view={{ kind: 'builtin', title }} store={store} />}
    >
      <ImageNode {...props} />
    </NodeBoundary>
  )
})

type DraggedWire = { from: string; target: string | null; zone: Socket; rewire?: string; choose?: boolean }

export function dropZones(
  doc: ProjectDocument,
  backend: BackendInfo,
  link: DraggedWire | null,
  dropping: Dropping | null,
): DropZones | null {
  const target = link?.target ?? dropping?.into?.node
  const zone = link?.zone ?? dropping?.into?.zone
  if (!target || !zone) return null
  return {
    zone,
    choose: !!(link?.choose || dropping?.into?.choose),
    blockers: Object.fromEntries(
      sockets.map((r) => [r, connectBlocker(doc, link?.from ?? null, target, r, backend, link?.rewire)]),
    ) as Record<Socket, string | null>,
  }
}

/**
 * The cards of the pictures in reach of the view and of nodes drawn as neither a picture nor a frame, the picture being
 * edited, the files being brought in, and where a drop or a new picture will land.
 */
export function NodesLayer({
  store,
  view,
  writing,
  doc,
  run,
  state,
  backend,
  items,
  cards,
  rectOf,
  index,
  hidden,
  selected,
  solo,
  open,
  moving,
  near,
  zoom,
  actions,
  editing,
  link,
  picking,
  dropping,
  arriving,
  quiet,
  pulsed,
  found,
  picks,
}: {
  store: Store
  view: View
  /** Keep the active prompt mounted across camera changes, including while an IME holds a composition. */
  writing: string | null
  doc: ProjectDocument
  /** Of the picture being edited: the run that makes the state looked at, and that state (`ImageNode`). */
  run: RunningState | undefined
  state: string | null
  backend: BackendInfo
  items: readonly Picture[]
  cards: readonly { node: NodeRecord }[]
  rectOf(id: string): Rect | null
  index: SpatialIndex
  hidden: ReadonlyMap<string, string>
  selected: ReadonlySet<string>
  solo: string | null
  /** The picture open in depth. */
  open: Picture | undefined
  /** The pictures being dragged. */
  moving: readonly string[]
  /** The pictures near enough to the view to draw. */
  near: ReadonlySet<string>
  /** The zoom in half steps: a picture changes its level of detail only when it changes, not on every frame of a zoom. */
  zoom: number
  actions: CardActions
  /** The picture being edited on its own. */
  editing: string | null
  link: DraggedWire | null
  /** A port of `node` picking, on the canvas, the picture or text to feed it: one of `sources` (`sourcesFor`). */
  picking: { node: string; sources: ReadonlySet<string> } | null
  dropping: Dropping | null
  /** The files being brought in, whose pictures the document does not have yet. */
  arriving: readonly Arriving[]
  /** A picture is being made on this machine's GPU: the veils stand still. */
  quiet: boolean
  pulsed: Pulse | null
  /** The pictures the search finds, while it has a query; null when it has none. */
  found: ReadonlySet<string> | null
  /** The other models each picture's bar picked to make it with too. */
  picks: Readonly<Record<string, ModelPick[]>>
}) {
  const openNode = open?.node.id
  const recommendation = useStore(store, recommendationOf)
  const zones = dropZones(doc, backend, link, dropping)
  const zonesOn = link?.target ?? dropping?.into?.node ?? null
  const entries = useStore(store, (s) => s.contributions.entries)
  const declared = useMemo(() => entries.filter((e): e is Contribution<'nodeTypes'> => e.kind === 'nodeTypes'), [entries])
  const plugins = useStore(store, (s) => s.plugins.plugins)
  // What the others with the project open have selected, each card by the first of them: one's own page is not one.
  const me = useStore(store, (s) => s.principal.id)
  const clients = useStore(store, (s) => s.clients)
  const seen = useMemo(() => {
    const by = new Map<string, Presence>()
    for (const person of clients) if (person.principalId !== me) for (const id of person.selected) if (!by.has(id)) by.set(id, person)
    return by
  }, [clients, me])
  // Use the exact zoom only once it settles: rounding down can leave even a block wider than its thumbnail.
  const settled = useView(view, (v) => v.settledZoom)
  const dpr = window.devicePixelRatio
  const inputs = useMemo(() => inputsByNode(doc.edges), [doc.edges])
  const crowded = useMemo(() => {
    if (!inputs.size) return null
    // Leave room for the input label (84 world px) and the neighbouring card's output (26).
    const gap = 84 + 26
    const ids = new Set<string>()
    for (const { node, rect } of items) {
      if (!inputs.has(node.id) || hidden.has(node.id)) continue
      const left = index.query({ x: rect.x - gap, y: rect.y, w: gap, h: rect.h })
      if (left.some((id) => id !== node.id && !hidden.has(id))) ids.add(node.id)
    }
    return ids
  }, [inputs, index, hidden, items])
  const feeding = useMemo(() => new Set(Object.values(doc.edges).map((e) => e.from.node)), [doc.edges])
  // While a wire is drawn, each card lights the ports it may take it on, and one that may take it on none
  // steps back; while a port picks its picture, so does each card, picture or text, that cannot feed it.
  const [drawnFrom, rewired] = [link?.from, link?.rewire]
  const takes = useMemo(() => {
    if (drawnFrom === undefined) return null
    const on = (id: string, p: ImageParams) =>
      p.recipe ? socketsFor(p.recipe.output).filter((r) => !connectBlocker(doc, drawnFrom, id, r, backend, rewired)) : []
    return new Map(items.map(({ node, p }) => [node.id, on(node.id, p).join(' ')]))
  }, [drawnFrom, rewired, items, doc, backend])
  // The card a port picks for steps back too: it cannot feed itself.
  const pickedAway = (id: string) => !!picking && !picking.sources.has(id)
  const { tiers } = view
  // This layer draws again on its own as a zoom settles; what reads the tiers follows before the page is painted.
  useLayoutEffect(() => tiers.drew())
  // Selected on its own, a picture is the one whose page opens, where it shows its full file. Decoding that file now
  // keeps the decode out of the first frames of the camera's flight.
  const soloPicture = solo !== null && solo !== openNode && solo !== editing ? items.find((i) => i.node.id === solo) : undefined
  const soloResult = soloPicture && shownResult(soloPicture.p)
  const opensNext = soloResult && kindOf(soloResult) === 'image' ? soloResult.asset : undefined
  useEffect(() => {
    if (!opensNext) return
    const image = new Image()
    image.src = assetUrl(opensNext)
    // Only a head start: the picture, once open, loads the file itself and shows when it cannot.
    image.decode().catch(() => undefined)
  }, [opensNext])
  // One stack of pictures and other cards, as the document orders it, so a card lies over or under one it overlaps by
  // that order alone; a selected or hovered card is lifted only while it is, by its class (canvas2d.css).
  const stack = useMemo(() => {
    const pictures = new Map(items.map((i) => [i.node.id, i]))
    const others = new Set(cards.map((c) => c.node.id))
    return belowTheirCards(stacked(doc.nodes)).flatMap((node): (Picture | { node: NodeRecord })[] => {
      const picture = pictures.get(node.id)
      return picture ? [picture] : others.has(node.id) ? [{ node }] : []
    })
  }, [doc.nodes, items, cards])
  const drawPicture = ({ node, p, frame, box }: Picture) => {
    const id = node.id
    if (hidden.has(id)) return null
    // Far out of view and not being worked on: not drawn at all.
    const busyHere = selected.has(id) || openNode === id || moving.includes(id)
    if (!busyHere && !near.has(id)) return null
    // Drawn over `box` without moving the picture's own box, which would glide it there as if the document moved it.
    const rect = box ?? rectOf(id)
    if (!rect) return null
    if (editing !== id) {
      const { tier, titled } = tiers.draw(id, rect.w, settled, busyHere || zonesOn === id, writing === id && solo === id)
      return (
        <NodeBoundary
          key={id}
          node={node}
          fallback={() => (
            <OtherCard
              store={store}
              id={id}
              rect={rect}
              tier={tier}
              titled={titled}
              selected={selected.has(id)}
              view={{ kind: 'builtin', title: cardTitle(doc, p) }}
            />
          )}
        >
          <PictureCard
            store={store}
            id={id}
            rect={rect}
            tier={tier}
            titled={titled}
            thumb={tier === 'dot' ? null : steppedWidth(rect.w * settled, dpr)}
            selected={selected.has(id)}
            solo={solo === id}
            recommended={recommendation?.node === id ? recommendation.asset : undefined}
            freshness={freshness(doc, id)}
            drop={zonesOn === id ? zones : null}
            wired={inputs.get(id) ?? ''}
            crowded={(tier === 'full' || tier === 'compact') && !!crowded?.has(id)}
            feeds={feeding.has(id)}
            takes={takes && id !== drawnFrom ? (takes.get(id) ?? '') : null}
            away={(!!takes && id !== drawnFrom && !takes.get(id)) || pickedAway(id)}
            pulse={pulsed?.id === id ? pulsed : null}
            dimmed={found !== null && !found.has(id)}
            seenBy={seen.get(id)}
            actions={actions}
            also={solo === id ? picks[id] : undefined}
          />
        </NodeBoundary>
      )
    }
    tiers.forget(id)
    return (
      <BoundedImage
        key={id}
        store={store}
        node={node}
        p={p}
        title={cardTitle(doc, p)}
        rect={rect}
        run={run}
        state={state}
        selected={selected.has(id)}
        zoom={settled}
        lod={lodOf(rect.w * zoom, true)}
        show={editing === id ? frame : undefined}
        quiet={quiet}
        pulse={pulsed?.id === id ? pulsed : null}
        dimmed={found !== null && !found.has(id)}
      />
    )
  }
  // A text or note added here keeps its card, and the field typed in on it, as the kernel makes it.
  const added = useStore(store, (s) => s.added)
  const drawCard = (node: NodeRecord) => {
    if (hidden.has(node.id)) return null
    const rect = rectOf(node.id)
    if (rect && holdsWords(node))
      return (
        <TextCard
          key={cardKey(added, node.id)}
          store={store}
          id={node.id}
          rect={rect}
          {...tiers.draw(node.id, rect.w, settled, selected.has(node.id))}
          selected={selected.has(node.id)}
          feeds={feeding.has(node.id)}
          dimmed={found !== null && !found.has(node.id)}
          away={pickedAway(node.id)}
          pulse={pulsed?.id === node.id ? pulsed : null}
          seenBy={seen.get(node.id)}
        />
      )
    return (
      rect && (
        <OtherCard
          key={node.id}
          store={store}
          id={node.id}
          rect={rect}
          {...tiers.draw(node.id, rect.w, settled, selected.has(node.id))}
          selected={selected.has(node.id)}
          view={resolveNodeType(node.type, declared, plugins)}
        />
      )
    )
  }
  return (
    <>
      {stack.map((entry) => ('p' in entry ? drawPicture(entry) : drawCard(entry.node)))}
      {arriving.map((a) => (
        <ArrivingCard key={a.key} store={store} arriving={a} {...tiers.draw(a.key, a.rect.w, settled, true)} />
      ))}
      {dropping?.rects.map((r, i) => (
        <div
          key={i}
          className={`drop-glow${dropping.model ? ' model-drop' : ''}${dropping.invalid ? ' invalid' : ''}`}
          data-reason={dropping.invalid}
          style={{ transform: `translate(${r.x}px, ${r.y}px)`, width: r.w, height: r.h, animationDelay: `${-i * 0.3}s` }}
        >
          {dropping.invalid && <span className="drop-reason">{dropping.invalid}</span>}
        </div>
      ))}
    </>
  )
}
