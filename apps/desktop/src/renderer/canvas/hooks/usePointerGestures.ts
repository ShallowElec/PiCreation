import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { kindOf, readImage, roles, shownResult, type Role } from '@picreation/kernel/shared/image'
import { useCallback, useRef, useState, type RefObject } from 'react'
import * as act from '../../actions'
import type { Store } from '../../store'
import { toWorld, type Point, type Rect } from '../camera'
import { bounds, snap, spanned, type Guide } from '../geometry'
import type { FramePiece } from '../layers/FramesLayer'
import type { Picture } from '../layers/NodesLayer'
import type { LibraryState } from '../library/Library'
import type { SpatialIndex } from '../spatial'
import type { View } from '../view'
import type { BringIn } from './useBringIn'
import type { Sockets } from './useLinking'
import type { PositionGlide } from './usePositionGlide'

type Gesture =
  | { kind: 'pan'; last: Point; trail: { t: number; at: Point }[] }
  | { kind: 'move'; ids: string[]; start: Point; delta: Point; moved: boolean; guides: Guide[] }
  | { kind: 'resize'; id: string; start: Point; from: { w: number; h: number }; size: { w: number; h: number } }
  | { kind: 'marquee'; start: Point; now: Point; base: ReadonlySet<string> }
  /** A line being drawn from picture `from`; with `rewire`, an existing line whose end was picked up. */
  | { kind: 'link'; from: string; start: Point; at: Point; target: string | null; zone: Role; rewire?: string }

export const NOTHING: ReadonlySet<string> = new Set()
/** Controls with clicks of their own: the canvas neither captures the pointer there nor treats a double-click as its own. */
const UI =
  'button, input, textarea, select, label, .below, .bar, .ghost, .flyout, .corner, .pulled, .edge-chip, .menu, .frame-name, .minimap, .edit-bar, .edit-tool, .compare, .scrub'
/** How close, in screen pixels, an edge has to come to another's to snap to it. */
const SNAP_EDGE = 8
/** The last part of a pan drag, in ms, whose speed the canvas keeps when let go. */
const COAST_WINDOW = 80

export interface GestureState {
  /** The press going on, as last rendered. */
  gesture: Gesture | null
  /** The press going on, for handlers that run before React renders again. */
  gestureRef: RefObject<Gesture | null>
  track(next: Gesture | null): void
  /** Where the pointer is over the canvas, on screen; null when it is elsewhere. Pasted things land there. */
  pointer: RefObject<Point | null>
}

/**
 * The press going on. Kept apart from its handlers because what it moves is drawn by the position glide, which the
 * handlers in turn lift and leave things in.
 */
export function useGesture(): GestureState {
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const pointer = useRef<Point | null>(null)
  const track = useCallback((next: Gesture | null) => {
    gestureRef.current = next
    setGesture(next)
  }, [])
  return { gesture, gestureRef, track, pointer }
}

interface Gestures {
  state: GestureState
  store: Store
  view: View
  doc: ProjectDocument
  rootRef: RefObject<HTMLDivElement | null>
  local(e: { clientX: number; clientY: number }): Point
  projects: LibraryState
  placed: PositionGlide
  /** Space is held: a drag pans. */
  space: RefObject<boolean>
  /** The picture being edited and the picture being written, each null when there is none. */
  editingRef: RefObject<unknown>
  draftRef: RefObject<unknown>
  finishDraft(start: boolean): Promise<void>
  startDraft(at: Point, inputs?: act.Draft['inputs']): void
  enterEdit(id: string): void
  focusLayer(i: number): void
  selected: ReadonlySet<string>
  setSelection(ids: ReadonlySet<string>): void
  setEdgeSelected(id: string | null): void
  items: readonly Picture[]
  cards: readonly { node: NodeRecord; rect: Rect }[]
  frames: readonly FramePiece[]
  byId: ReadonlyMap<string, Picture>
  cardById: ReadonlyMap<string, { rect: Rect }>
  frameById: ReadonlyMap<string, FramePiece>
  membersOfFrame(id: string): string[]
  /** Pictures and cards inside a folded frame, by the frame. */
  hidden: ReadonlyMap<string, string>
  index: SpatialIndex
  landing: Sockets['landing']
  dragOut: Pick<BringIn, 'armDragOut' | 'releaseDragSource'>
}

/**
 * The pointer on the canvas: a press pans, moves (snapping to the others' edges), resizes a frame, draws or rewires a
 * line, or selects with a box; a double-click edits a picture or starts a new one. The handlers go on the canvas.
 */
export function usePointerGestures(g: Gestures) {
  const { state, store, view, doc, rootRef, local, projects, placed, space, editingRef, draftRef } = g
  const { finishDraft, startDraft, enterEdit, focusLayer, selected, setSelection, setEdgeSelected } = g
  const { items, cards, frames, byId, cardById, frameById, membersOfFrame, hidden, index, landing, dragOut } = g
  const { gestureRef, track, pointer } = state

  const onPointerDown = (e: React.PointerEvent) => {
    const target = e.target as Element
    if (target.closest(UI)) return
    dragOut.releaseDragSource()
    if (projects.shown) {
      // Above the projects, a press selects the island under it, and any drag moves the sky.
      projects.select(target.closest('[data-island]')?.getAttribute('data-island') ?? null)
      if (e.button > 2) return
      if (e.button !== 0) e.preventDefault()
      rootRef.current?.setPointerCapture(e.pointerId)
      const at = local(e)
      track({ kind: 'pan', last: at, trail: [{ t: e.timeStamp, at }] })
      return
    }
    if (dragOut.armDragOut(e)) return
    if (draftRef.current) {
      void finishDraft(false)
      return
    }
    const at = local(e)
    if (view.open) {
      const layerEl = target.closest('[data-layer]')
      if (layerEl) focusLayer(Number(layerEl.getAttribute('data-layer')))
      else view.closeDepth()
      return
    }
    // Editing one picture, the canvas only moves: the picture's own tools take the pointer before it gets here.
    if (e.button === 1 || e.button === 2 || (e.button === 0 && (space.current || editingRef.current))) {
      e.preventDefault()
      rootRef.current?.setPointerCapture(e.pointerId)
      track({ kind: 'pan', last: at, trail: [{ t: e.timeStamp, at }] })
      return
    }
    if (e.button !== 0) return
    rootRef.current?.setPointerCapture(e.pointerId)
    setEdgeSelected(null)
    const picked = target.closest('[data-edge-end]')?.getAttribute('data-edge-end')
    const pickedEdge = picked ? doc.edges[picked] : undefined
    if (picked && pickedEdge) {
      const role = roles.find((r) => r === pickedEdge.to.port) ?? 'reference'
      track({
        kind: 'link',
        from: pickedEdge.from.node,
        start: at,
        at: toWorld(view.camera, at),
        target: pickedEdge.to.node,
        zone: role,
        rewire: picked,
      })
      return
    }
    const port = target.closest('[data-port]')?.getAttribute('data-port')
    if (port) {
      track({ kind: 'link', from: port, start: at, at: toWorld(view.camera, at), target: null, zone: 'reference' })
      return
    }
    const resize = target.closest('[data-frame-resize]')?.getAttribute('data-frame-resize')
    const sized = resize ? frameById.get(resize) : undefined
    if (resize && sized) {
      const from = { w: sized.f.w, h: sized.f.h }
      track({ kind: 'resize', id: resize, start: at, from, size: from })
      return
    }
    const id = target.closest('[data-node]')?.getAttribute('data-node') ?? target.closest('[data-frame]')?.getAttribute('data-frame')
    if (id) {
      let ids = selected
      if (e.shiftKey) {
        const toggled = new Set(selected)
        if (toggled.has(id)) toggled.delete(id)
        else toggled.add(id)
        ids = toggled
      } else if (!selected.has(id)) ids = new Set([id])
      setSelection(ids)
      // A frame carries the pictures and cards in it.
      const moving = new Set([...ids].flatMap((i) => (frameById.has(i) ? [i, ...membersOfFrame(i)] : [i])))
      if (ids.has(id)) {
        track({ kind: 'move', ids: [...moving], start: at, delta: { x: 0, y: 0 }, moved: false, guides: [] })
        placed.lift(moving)
      }
      return
    }
    const edge = target.closest('[data-edge]')?.getAttribute('data-edge')
    if (edge) {
      setEdgeSelected(edge)
      setSelection(NOTHING)
      return
    }
    if (!e.shiftKey) setSelection(NOTHING)
    track({ kind: 'marquee', start: at, now: at, base: e.shiftKey ? selected : NOTHING })
  }

  const onPointerMove = (e: React.PointerEvent) => {
    pointer.current = local(e)
    const g = gestureRef.current
    if (!g) return
    const at = local(e)
    if (g.kind === 'pan') {
      view.setCamera({ ...view.camera, x: view.camera.x + at.x - g.last.x, y: view.camera.y + at.y - g.last.y })
      track({ ...g, last: at, trail: [...g.trail.filter((p) => e.timeStamp - p.t < COAST_WINDOW), { t: e.timeStamp, at }] })
    } else if (g.kind === 'move') {
      const moved = g.moved || Math.hypot(at.x - g.start.x, at.y - g.start.y) > 3
      if (!moved) return
      const z = view.camera.z
      const raw = { x: (at.x - g.start.x) / z, y: (at.y - g.start.y) / z }
      // The moving pictures line up with the others when an edge or middle comes close; ⌘/Ctrl moves freely.
      const moving = new Set(g.ids)
      const box = bounds(g.ids.flatMap((i) => byId.get(i)?.rect ?? frameById.get(i)?.box ?? cardById.get(i)?.rect ?? []))
      const others = [
        ...[...items, ...cards].filter((i) => !moving.has(i.node.id) && !hidden.has(i.node.id)).map((i) => i.rect),
        ...frames.filter((f) => !moving.has(f.node.id)).map((f) => f.box),
      ]
      const snapped = box && !(e.metaKey || e.ctrlKey) ? snap({ ...box, x: box.x + raw.x, y: box.y + raw.y }, others, SNAP_EDGE / z) : null
      track({ ...g, moved, delta: { x: raw.x + (snapped?.dx ?? 0), y: raw.y + (snapped?.dy ?? 0) }, guides: snapped?.guides ?? [] })
    } else if (g.kind === 'resize') {
      const z = view.camera.z
      track({ ...g, size: { w: Math.max(160, g.from.w + (at.x - g.start.x) / z), h: Math.max(120, g.from.h + (at.y - g.start.y) / z) } })
    } else if (g.kind === 'marquee') {
      const box = spanned(toWorld(view.camera, g.start), toWorld(view.camera, at))
      const hit = index.query(box).filter((id) => !hidden.has(id))
      // A frame is taken only when the box holds all of it.
      const inside = (r: Rect) => r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.w && r.y + r.h <= box.y + box.h
      const framesHit = frames.filter((f) => inside(f.box)).map((f) => f.node.id)
      setSelection(new Set([...g.base, ...hit, ...framesHit]))
      track({ ...g, now: at })
    } else {
      track({ ...g, at: toWorld(view.camera, at), ...landing(g.from, at, e.clientX, e.clientY, g.rewire) })
    }
  }

  const onPointerUp = (e: React.PointerEvent) => {
    dragOut.releaseDragSource()
    const g = gestureRef.current
    track(null)
    if (!g) return
    if (g.kind === 'pan') {
      // Thrown: keeps going at the speed of the last moment of the drag.
      const first = g.trail.find((p) => e.timeStamp - p.t < COAST_WINDOW)
      const dt = first ? e.timeStamp - first.t : 0
      if (first && dt > 8) view.coast({ x: (g.last.x - first.at.x) / dt, y: (g.last.y - first.at.y) / dt })
    }
    if (g.kind === 'move' && g.moved) {
      const moves = g.ids.flatMap((id) => {
        const node = doc.nodes[id]
        return node ? [{ id, position: { x: node.position.x + g.delta.x, y: node.position.y + g.delta.y } }] : []
      })
      // Where the drag left them, until the document says so too; otherwise they would glide back for a moment.
      for (const m of moves) {
        const r = byId.get(m.id)?.rect ?? frameById.get(m.id)?.box ?? cardById.get(m.id)?.rect
        if (r) placed.leave(m.id, { x: r.x + g.delta.x, y: r.y + g.delta.y })
      }
      void act.move(moves)
    }
    if (g.kind === 'resize' && (g.size.w !== g.from.w || g.size.h !== g.from.h)) void act.setFrame(g.id, g.size)
    if (g.kind === 'link' && g.rewire) {
      const edge = doc.edges[g.rewire]
      // Let go on a picture: the line now arrives there. Pulled off into empty canvas: the line is taken away.
      if (g.target && edge && (g.target !== edge.to.node || g.zone !== edge.to.port)) void act.rewire(store, g.rewire, g.target, g.zone)
      else if (!g.target) void act.disconnect(g.rewire)
    } else if (g.kind === 'link') {
      const at = local(e)
      if (g.target) void act.connect(store, g.from, g.target, g.zone)
      else if (Math.hypot(at.x - g.start.x, at.y - g.start.y) > 24) {
        // Let go on empty canvas: a new picture starts there, fed by this one.
        const world = toWorld(view.camera, at)
        startDraft({ x: world.x + act.NODE_SIZE / 2 + 8 / view.camera.z, y: world.y }, [{ from: g.from, role: 'reference' }])
      }
    }
  }

  const onDoubleClick = (e: React.MouseEvent) => {
    // The pointer was captured by the canvas on press, which retargets the click there; ask what is really under it.
    const target = document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element)
    if (target.closest(UI) || view.open) return
    if (editingRef.current) return
    if (projects.shown) {
      const dir = target.closest('[data-island]')?.getAttribute('data-island')
      const island = projects.islands.find((i) => i.project.dir === dir)
      if (island) projects.open(island)
      else if (!dir) projects.create(toWorld(view.camera, local(e)))
      return
    }
    const id = target.closest('[data-node]')?.getAttribute('data-node')
    const p = id ? readImage(doc.nodes[id]) : null
    const shown = p && shownResult(p)
    // Edit steps work on pictures; a video is only played, and a card has nothing to edit.
    if (id && p && (!shown || kindOf(shown) === 'image')) enterEdit(id)
    else if (!id) startDraft(toWorld(view.camera, local(e)))
  }

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: () => track(null),
    onPointerLeave: () => (pointer.current = null),
    onDoubleClick,
  }
}
