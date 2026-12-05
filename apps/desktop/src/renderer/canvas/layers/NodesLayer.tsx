import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { assetUrl, type BackendInfo, type Contribution, type RunState } from '@picreation/kernel/shared/api'
import { connectBlocker, freshness, roles, rolesFor, shownResult, type ImageParams, type Role } from '@picreation/kernel/shared/image'
import { steppedWidth, THUMB_WIDTHS } from '@picreation/kernel/shared/thumbs'
import { memo, useEffect, useLayoutEffect, useMemo, type ComponentProps } from 'react'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import type { Frame } from '../EditLayer'
import type { ModelPick } from '../../actions'
import type { CardActions } from '../CardControls'
import { ImageNode, type DropZones } from '../ImageNode'
import { LayerCards, type Flight } from '../Layers'
import { lodOf, type CardTiers } from '../lod'
import { MissingNode, NodeBoundary } from '../MissingNode'
import { OtherCard, PictureCard } from '../NodeCard'
import { resolveNodeType } from '../nodeTypes'
import { useView, type Pulse, type View } from '../view'
import { inputsByNode } from '../wires'

/** A picture on the canvas, with the box it takes and, while it is edited, the state its timeline shows. */
export interface Picture {
  node: NodeRecord
  p: ImageParams
  rect: Rect
  frame: Frame | undefined
  /** Where the frame is drawn, when not over `rect`: see `editShown`. */
  box?: Rect | undefined
}

/** What is being dragged over the canvas: where it will land, and the picture it would feed, if any. */
export interface Dropping {
  rects: Rect[]
  into: { node: string; zone: Role } | null
}

/**
 * A picture that does not take the others off screen when drawing it throws, rendered again only when what it shows
 * changes. The picture's own memo spares the picture but not its boundary, a class rendered with every render of the
 * layer.
 */
const BoundedImage = memo(function BoundedImage(props: ComponentProps<typeof ImageNode>) {
  const { store, node, p, rect, selected } = props
  return (
    <NodeBoundary
      node={node}
      fallback={() => <MissingNode id={node.id} rect={rect} selected={selected} view={{ kind: 'builtin', title: p.name }} store={store} />}
    >
      <ImageNode {...props} />
    </NodeBoundary>
  )
})

/**
 * The pictures in reach of the view, the cards of nodes drawn as neither a picture nor a frame, the open picture's
 * detail cards, and where a drop or a new picture will land.
 */
export function NodesLayer({
  store,
  view,
  tiers,
  doc,
  runs,
  backend,
  items,
  cards,
  rectOf,
  hidden,
  selected,
  solo,
  open,
  layer,
  moving,
  near,
  zoom,
  settledZoom,
  actions,
  editing,
  link,
  picking,
  dropping,
  pulled,
  ghost,
  quiet,
  pulsed,
  found,
  picks,
}: {
  store: Store
  view: View
  /** The tier each card is drawn at, which the recipe bar reads too. */
  tiers: CardTiers
  doc: ProjectDocument
  runs: ReadonlyMap<string, RunState>
  backend: BackendInfo
  items: readonly Picture[]
  cards: readonly { node: NodeRecord }[]
  rectOf(id: string): Rect | null
  hidden: ReadonlyMap<string, string>
  selected: ReadonlySet<string>
  solo: string | null
  /** The picture open in depth. */
  open: Picture | undefined
  layer: number | null
  /** The pictures being dragged. */
  moving: readonly string[]
  /** The pictures near enough to the view to draw. */
  near: ReadonlySet<string>
  /** The zoom in half steps: a picture changes its level of detail only when it changes, not on every frame of a zoom. */
  zoom: number
  /** The settled zoom in half steps, which picks the width of a picture's thumbnail once a zoom stops. */
  settledZoom: number
  actions: CardActions
  /** The picture being edited on its own. */
  editing: string | null
  link: { from: string; target: string | null; zone: Role; rewire?: string } | null
  /** An empty port of `node` picking, on the canvas, the picture to feed it in `role`. */
  picking: { node: string; role: Role } | null
  dropping: Dropping | null
  pulled: readonly Flight[]
  /** Where the picture being drafted will be. */
  ghost: Rect | null
  /** A picture is being made on this machine's GPU: the veils stand still. */
  quiet: boolean
  pulsed: Pulse | null
  /** The pictures the search finds, while it has a query; null when it has none. */
  found: ReadonlySet<string> | null
  /** The other models each picture's bar picked to make it with too. */
  picks: Readonly<Record<string, ModelPick[]>>
}) {
  const openNode = open?.node.id
  const zones: DropZones | null =
    link?.target != null
      ? {
          zone: link.zone,
          blockers: Object.fromEntries(
            roles.map((r) => [r, connectBlocker(doc, link.from, link.target ?? '', r, backend, link.rewire)]),
          ) as Record<Role, string | null>,
        }
      : dropping?.into
        ? {
            zone: dropping.into.zone,
            blockers: Object.fromEntries(roles.map((r) => [r, connectBlocker(doc, null, dropping.into?.node ?? '', r, backend)])) as Record<
              Role,
              string | null
            >,
          }
        : null
  const zonesOn = link?.target ?? dropping?.into?.node ?? null
  const entries = useStore(store, (s) => s.contributions.entries)
  const declared = useMemo(() => entries.filter((e): e is Contribution<'nodeTypes'> => e.kind === 'nodeTypes'), [entries])
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const touched = useStore(store, (s) => s.agentTouched)
  // The 2D canvas draws node cards, whose tiers follow the zoom once it settles. The picture edited on its own is drawn
  // as before, as editing is still the old canvas's; the one in focus stays a card, which its focus view covers.
  const canvas2d = useStore(store, (s) => s.preferences.canvas2d)
  const settled = useView(view, (v) => v.settledZoom)
  const inputs = useMemo(() => inputsByNode(doc.edges), [doc.edges])
  const feeding = useMemo(() => new Set(Object.values(doc.edges).map((e) => e.from.node)), [doc.edges])
  // While a wire is drawn on the 2D canvas, each card lights the ports it may take it on, and one that may take it on none
  // steps back; while a port picks its picture, so does each card that cannot feed it.
  const [drawnFrom, rewired] = [link?.from, link?.rewire]
  const takes = useMemo(() => {
    if (!canvas2d || drawnFrom === undefined) return null
    const on = (id: string, p: ImageParams) =>
      p.recipe ? rolesFor(p.recipe.output).filter((r) => !connectBlocker(doc, drawnFrom, id, r, backend, rewired)) : []
    return new Map(items.map(({ node, p }) => [node.id, on(node.id, p).join(' ')]))
  }, [canvas2d, drawnFrom, rewired, items, doc, backend])
  const sources = useMemo(
    () =>
      picking && new Set(items.flatMap(({ node }) => (connectBlocker(doc, node.id, picking.node, picking.role, backend) ? [] : [node.id]))),
    [picking, items, doc, backend],
  )
  // This layer draws again on its own as a zoom settles; what reads the tiers follows before the page is painted.
  useLayoutEffect(() => tiers.drew())
  // Selected on its own, a picture is the one that opens in depth, where it shows its full file whether it is drawn as
  // a card or a picture until then. Decoding that file now keeps the decode out of the first frames of the camera's turn.
  // The 2D canvas opens its focus view flat with the 3D view off, so there it is decoded either way.
  const depthView = useStore(store, (s) => s.preferences.depthView || s.preferences.canvas2d)
  const soloPicture =
    depthView && solo !== null && solo !== openNode && solo !== editing ? items.find((i) => i.node.id === solo) : undefined
  const soloResult = soloPicture && shownResult(soloPicture.p)
  const opensNext = soloResult?.kind === 'video' ? undefined : soloResult?.asset
  useEffect(() => {
    if (!opensNext) return
    const image = new Image()
    image.src = assetUrl(opensNext)
    // Only a head start: the picture, once open, loads the file itself and shows when it cannot.
    image.decode().catch(() => undefined)
  }, [opensNext])
  return (
    <>
      {items.map(({ node, p, frame, box }) => {
        const id = node.id
        if (hidden.has(id)) return null
        // Far out of view and not being worked on: not drawn at all.
        const busyHere = selected.has(id) || openNode === id || moving.includes(id)
        if (!busyHere && !near.has(id)) return null
        // Drawn over `box` without moving the picture's own box, which would glide it there as if the document moved it.
        const rect = box ?? rectOf(id)
        if (!rect) return null
        const isOpen = openNode === id
        if (canvas2d && editing !== id) {
          const tier = tiers.draw(id, rect.w * settled, busyHere || zonesOn === id)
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
                  selected={selected.has(id)}
                  view={{ kind: 'builtin', title: p.name }}
                />
              )}
            >
              <PictureCard
                store={store}
                id={id}
                rect={rect}
                tier={tier}
                thumb={tier === 'full' || tier === 'compact' ? steppedWidth(rect.w * settled, window.devicePixelRatio) : THUMB_WIDTHS[0]}
                selected={selected.has(id)}
                solo={solo === id}
                freshness={freshness(doc, id)}
                drop={zonesOn === id ? zones : null}
                wired={inputs.get(id) ?? ''}
                feeds={feeding.has(id)}
                takes={takes && id !== drawnFrom ? (takes.get(id) ?? '') : null}
                away={(!!takes && id !== drawnFrom && !takes.get(id)) || (!!sources && id !== picking?.node && !sources.has(id))}
                pulse={pulsed?.id === id ? pulsed : null}
                dimmed={found !== null && !found.has(id)}
                agent={touched.has(id)}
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
            rect={rect}
            freshness={freshness(doc, id)}
            run={runs.get(id)}
            selected={selected.has(id)}
            solo={solo === id}
            open={isOpen}
            focused={isOpen && layer === 0}
            drop={zonesOn === id ? zones : null}
            actions={actions}
            zoom={settledZoom}
            lod={lodOf(rect.w * zoom, busyHere || zonesOn === id)}
            show={editing === id ? frame : undefined}
            quiet={quiet}
            pulse={pulsed?.id === id ? pulsed : null}
            dimmed={found !== null && !found.has(id)}
            agent={touched.has(id)}
          />
        )
      })}
      {cards.map(({ node }) => {
        if (hidden.has(node.id)) return null
        const rect = rectOf(node.id)
        if (rect && canvas2d)
          return (
            <OtherCard
              key={node.id}
              store={store}
              id={node.id}
              rect={rect}
              tier={tiers.draw(node.id, rect.w * settled, selected.has(node.id))}
              selected={selected.has(node.id)}
              view={resolveNodeType(node.type, declared, plugins)}
            />
          )
        return (
          rect && (
            <MissingNode
              key={node.id}
              id={node.id}
              rect={rect}
              selected={selected.has(node.id)}
              view={resolveNodeType(node.type, declared, plugins)}
              store={store}
            />
          )
        )
      })}
      {open && layer !== null && !canvas2d && (
        <LayerCards store={store} id={open.node.id} rect={open.rect} focused={layer} out={new Set(pulled.map((p) => p.layer))} />
      )}
      {dropping?.rects.map((r, i) => (
        <div
          key={i}
          className="drop-glow"
          style={{ transform: `translate(${r.x}px, ${r.y}px)`, width: r.w, height: r.h, animationDelay: `${-i * 0.3}s` }}
        />
      ))}
      {ghost && <div className="ghost" style={{ transform: `translate(${ghost.x}px, ${ghost.y}px)`, width: ghost.w, height: ghost.h }} />}
    </>
  )
}
