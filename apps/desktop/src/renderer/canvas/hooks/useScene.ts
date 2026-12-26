import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { RunState } from '@picreation/kernel/shared/api'
import { frameBox, membersOf, readFrame } from '@picreation/kernel/shared/frame'
import { readImage } from '@picreation/kernel/shared/image'
import { useMemo, useRef } from 'react'
import { withAddedNodes, type Added } from '../../actions/added'
import { useStore, type State, type Store } from '../../store'
import type { Rect } from '../camera'
import { editShown, type StepKinds } from '../EditLayer'
import { maskIn } from '../editPage'
import { cardRect, nodeRect } from '../geometry'
import type { FramePiece } from '../layers/FramesLayer'
import type { Picture } from '../layers/NodesLayer'
import { blockState, type MapFrame } from '../minimapModel'
import { onCanvas } from '../nodeTypes'
import { runLook } from '../runLook'
import { createIndex, type SpatialIndex } from '../spatial'
import { useView, type View } from '../view'
import type { EditPage } from './useEditPage'

export const NOTHING: ReadonlySet<string> = new Set()

/** Of `ids`, the pictures that have something to show, left to right and top to bottom as they lie on the canvas. */
export function comparableOf(ids: Iterable<string>, byId: ReadonlyMap<string, Picture>): string[] {
  return [...ids]
    .filter((i) => byId.get(i)?.p.results.length)
    .sort((a, b) => {
      const [ra, rb] = [byId.get(a)!.rect, byId.get(b)!.rect]
      return Math.abs(ra.y - rb.y) > Math.min(ra.h, rb.h) / 2 ? ra.y - rb.y : ra.x - rb.x
    })
}

/** A node drawn as neither a picture nor a frame, such as one whose plugin is missing: a card that says why. */
interface Card {
  node: NodeRecord
  rect: Rect
}

/** What the canvas draws, as the document and the selection have it. */
export interface Scene {
  /** The document with the texts and notes being added to it. */
  doc: ProjectDocument
  items: Picture[]
  byId: ReadonlyMap<string, Picture>
  cards: Card[]
  cardById: ReadonlyMap<string, Card>
  frames: FramePiece[]
  frameById: ReadonlyMap<string, FramePiece>
  membersOfFrame(id: string): string[]
  /** Pictures and cards inside a folded frame, with the frame: they are not shown, and lines to them end at the frame. */
  hidden: ReadonlyMap<string, string>
  index: SpatialIndex
  /** The selection, without what is no longer in the document. */
  selected: ReadonlySet<string>
  /** The text or note being added, if it is what is selected: nothing can be done with it yet but write on it. */
  adding: string | null
  /** The one selected picture, if what is selected is one picture. */
  solo: string | null
  /** The one selected frame, if what is selected is one frame. */
  soloFrame: string | null
  /** The selected pictures that have something to show, left to right and top to bottom as they lie on the canvas. */
  comparable: string[]
  /** The part of the world in view and some way around it: what is drawn. */
  near: Rect
  /** What the minimap draws: the pictures and cards not folded away, and the frames. */
  map: { pictures: { id: string; rect: Rect; liked: boolean }[]; frames: MapFrame[] }
}

/**
 * The document as the canvas draws it, with what is being `added`: pieces with their places, folded frames, the selection
 * and the minimap.
 * `editing` is the picture being edited and how it is looked at, its steps of kinds among `steps`.
 */
export function useScene(
  doc: ProjectDocument,
  editing: EditPage | null,
  selection: ReadonlySet<string>,
  view: View,
  steps: StepKinds,
  added: readonly Added[],
): Scene {
  // Adding a wire changes the document the cards read, but not where they lie or which frame holds them.
  const { nodes } = doc
  const drawnNodes = useMemo(() => withAddedNodes(nodes, added), [nodes, added])
  const drawn = useMemo(() => (drawnNodes === doc.nodes ? doc : { ...doc, nodes: drawnNodes }), [doc, drawnNodes])
  const edited = editing?.p
  const at = editing?.node
  const checks = editing?.checks.checks
  // Only the step being run can change the mask. Its progress and previews belong to the live card.
  const running = editing?.run?.state === 'running' ? editing.run.step?.id : undefined
  const { step, held, inHand, peek } = editing?.look ?? {}
  const items = useMemo(
    () =>
      Object.values(nodes).flatMap((node) => {
        const p = readImage(node)
        if (!p) return []
        // The picture being edited takes the shape of the state looked at.
        const rect = nodeRect(node, p)
        const shown =
          at === node.id && edited && checks && step !== undefined
            ? editShown(edited, { step, held: !!held, inHand: !!inHand, ...(peek && { peek }) }, steps, checks, rect)
            : undefined
        const runningStep = at === node.id && running ? edited?.steps.find((s) => s.id === running) : undefined
        const mask = runningStep ? maskIn(steps.get(runningStep.kind), runningStep.settings) : null
        const frame = shown?.frame && mask ? { ...shown.frame, mask } : shown?.frame
        return [{ node, p, rect: shown?.rect ?? rect, frame, box: shown?.box }]
      }),
    [nodes, at, edited, step, held, inHand, peek, steps, checks, running],
  )
  const byId = useMemo(() => new Map(items.map((i) => [i.node.id, i])), [items])
  const cards = useMemo(
    () =>
      Object.values(drawnNodes).flatMap((node) =>
        byId.has(node.id) || readFrame(node) || !onCanvas(node.type) ? [] : [{ node, rect: cardRect(node) }],
      ),
    [drawnNodes, byId],
  )
  const cardById = useMemo(() => new Map(cards.map((c) => [c.node.id, c])), [cards])
  const index = useMemo(() => createIndex([...items, ...cards].map((i) => ({ id: i.node.id, rect: i.rect }))), [items, cards])
  const frames = useMemo(
    () =>
      Object.values(nodes).flatMap((node) => {
        const f = readFrame(node)
        return f ? [{ node, f, box: frameBox(node, f) }] : []
      }),
    [nodes],
  )
  const frameById = useMemo(() => new Map(frames.map((f) => [f.node.id, f])), [frames])
  // `membersOf` takes a document but only reads its nodes, which `frames` already follows.
  const latest = useRef(doc)
  latest.current = doc
  const membersOfFrame = useMemo(() => {
    const rectOf = (n: NodeRecord) => byId.get(n.id)?.rect ?? cardById.get(n.id)?.rect ?? null
    const members = new Map(frames.map(({ node }) => [node.id, membersOf(latest.current, node.id, rectOf)]))
    return (id: string) => members.get(id) ?? []
  }, [frames, byId, cardById])
  const hidden = useMemo(() => {
    const inside = new Map<string, string>()
    for (const { node, f } of frames) if (f.collapsed) for (const id of membersOfFrame(node.id)) inside.set(id, node.id)
    return inside
  }, [frames, membersOfFrame])
  const selected = useMemo(
    () => new Set([...selection].filter((id) => nodes[id] && (byId.has(id) || frameById.has(id) || cardById.has(id)))),
    [nodes, selection, byId, frameById, cardById],
  )

  // The part of the world in view, coarsely: the key changes only when the view moves by half of itself or the zoom
  // changes by half a step, so pictures far out of view are dropped without re-rendering on every frame of a pan.
  const region = useView(view, (v) => {
    const cell = Math.max(v.viewport.w, v.viewport.h) / v.camera.z / 2
    return `${Math.floor(-v.camera.x / v.camera.z / cell)},${Math.floor(-v.camera.y / v.camera.z / cell)},${Math.round(Math.log2(v.camera.z) * 2)}`
  })
  const near = useMemo(() => {
    void region
    const z = view.camera.z
    const reach = Math.max(view.viewport.w, view.viewport.h) / z
    const x = -view.camera.x / z - reach / 2
    const y = -view.camera.y / z - reach / 2
    return { x, y, w: view.viewport.w / z + reach, h: view.viewport.h / z + reach }
  }, [region, view])
  const mapPictures = useMemo(
    () =>
      [
        ...items.map((i) => ({ id: i.node.id, rect: i.rect, liked: !!i.p.results[i.p.current]?.liked })),
        ...cards.map((c) => ({ id: c.node.id, rect: c.rect, liked: false })),
      ].filter((i) => !hidden.has(i.id)),
    [items, cards, hidden],
  )
  const mapFrames = useMemo(() => frames.map((f) => ({ id: f.node.id, box: f.box, name: f.f.name })), [frames])
  const [first = ''] = selection
  const adding = selection.size === 1 && cardById.has(first) && !nodes[first] ? first : null
  const only = selected.size === 1 ? [...selected][0] : undefined
  const comparable = useMemo(() => comparableOf(selected, byId), [selected, byId])

  return {
    doc: drawn,
    items,
    byId,
    cards,
    cardById,
    frames,
    frameById,
    membersOfFrame,
    hidden,
    index,
    selected,
    adding,
    solo: only && byId.has(only) ? only : null,
    soloFrame: only && frameById.has(only) ? only : null,
    comparable,
    near,
    map: { pictures: mapPictures, frames: mapFrames },
  }
}

type Runs = ReadonlyMap<string, RunState>

function sameLooks(a: Runs, b: Runs): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [id, run] of a) {
    const other = b.get(id)
    if (!other || runLook(run) !== runLook(other)) return false
  }
  return true
}

/** The minimap and flowing wires change with a run's state, not with each new percentage or preview. */
export function useSceneActivity(store: Store, { map: { pictures }, selected }: Scene) {
  // Compare once per runs event, not once per store notification. Only the live cards need progress and previews.
  const looks = useMemo(() => {
    let checked = store.state.runs
    let shown = checked
    return ({ runs }: State) => {
      if (checked !== runs) {
        if (!sameLooks(shown, runs)) shown = runs
        checked = runs
      }
      return shown
    }
  }, [store])
  const shown = useStore(store, looks)
  const running = useMemo(() => {
    const ids = new Set<string>()
    for (const run of shown.values()) if (run.state === 'running') ids.add(run.node)
    return ids
  }, [shown])
  const mapPictures = useMemo(
    () => pictures.map((p) => ({ ...p, state: blockState(shown.get(p.id), selected.has(p.id)) })),
    [pictures, shown, selected],
  )
  return { running, mapPictures }
}
