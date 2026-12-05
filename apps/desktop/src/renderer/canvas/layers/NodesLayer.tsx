import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { BackendInfo, Contribution, RunState } from '@picreation/kernel/shared/api'
import { connectBlocker, freshness, roles, type ImageParams, type Role } from '@picreation/kernel/shared/image'
import { memo, useMemo, type ComponentProps } from 'react'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import type { Frame } from '../EditLayer'
import { ImageNode, type DropZones, type NodeActions } from '../ImageNode'
import { LayerCards, type Flight } from '../Layers'
import { lodOf } from '../lod'
import { MissingNode, NodeBoundary } from '../MissingNode'
import { resolveNodeType } from '../nodeTypes'
import type { Pulse } from '../view'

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
  dropping,
  pulled,
  ghost,
  quiet,
  pulsed,
  found,
}: {
  store: Store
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
  actions: NodeActions
  /** The picture being edited on its own. */
  editing: string | null
  link: { from: string; target: string | null; zone: Role; rewire?: string } | null
  dropping: Dropping | null
  pulled: readonly Flight[]
  /** Where the picture being drafted will be. */
  ghost: Rect | null
  /** A picture is being made on this machine's GPU: the veils stand still. */
  quiet: boolean
  pulsed: Pulse | null
  /** The pictures the search finds, while it has a query; null when it has none. */
  found: ReadonlySet<string> | null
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
      {open && layer !== null && (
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
