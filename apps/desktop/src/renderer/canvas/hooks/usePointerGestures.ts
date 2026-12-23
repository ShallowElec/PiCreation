import type { ProjectDocument } from '@picreation/core'
import { PROMPT, readImage, sockets, takes, type Socket } from '@picreation/kernel/shared/image'
import { readText, readWords } from '@picreation/kernel/shared/text'
import { useCallback, useRef, useState, type RefObject } from 'react'
import * as act from '../../actions'
import { holds, type Store } from '../../store'
import { toast } from '../../toast'
import { ASK_TO_EDIT } from '../../ui/labels'
import { pinch, toWorld, type Point, type Rect } from '../camera'
import { bounds, sameGuides, snap, spanned, type Guide } from '../geometry'
import type { LibraryState } from '../library/Library'
import { isDoubleTap, press, TOUCH_SLOP, type Stamp } from '../touch'
import type { View } from '../view'
import type { BringIn } from './useBringIn'
import { DRAFT } from './useDraft'
import type { Sockets } from './useLinking'
import type { PositionGlide } from './usePositionGlide'
import { NOTHING, type Scene } from './useScene'

type Gesture =
  | { kind: 'pan'; last: Point; trail: { t: number; at: Point }[] }
  /** With `narrow`, the press was on that card of a wider selection: let go without moving, it alone stays selected. */
  | { kind: 'move'; ids: string[]; start: Point; delta: Point; moved: boolean; guides: Guide[]; narrow?: string }
  | { kind: 'resize'; id: string; start: Point; from: { w: number; h: number }; size: { w: number; h: number } }
  | { kind: 'marquee'; start: Point; now: Point; base: ReadonlySet<string> }
  /** A line being drawn from picture or text `from`; with `rewire`, an existing line whose end was picked up. */
  | { kind: 'link'; from: string; start: Point; at: Point; target: string | null; zone: Socket; rewire?: string; choose?: boolean }
  /** Two fingers zooming and moving the canvas; where they are is in the fingers being tracked. */
  | { kind: 'pinch' }

/** Controls with clicks of their own: the canvas neither captures the pointer there nor treats a double-click as its own. */
export const UI =
  'button, input, textarea, select, label, .prompt-full-preview, .bar, .draft-card, .flyout, .corner, .edge-chip, .menu, .minimap, .zoom-cluster, .edit-page, .edit-tool, .compare, .review, .scrub, .inspector, .add-panel, .context-menu, .focus-card, .port-pop, .pick-banner, .start-ask'
/** How close, in screen pixels, an edge has to come to another's to snap to it. */
const SNAP_EDGE = 8
/** The last part of a pan drag, in ms, whose speed the canvas keeps when let go. */
const COAST_WINDOW = 80

/** A finger on the canvas: where it is now, and where and when it went down, while its press can still be a tap. */
interface Finger {
  at: Point
  down: Stamp | null
}

export interface GestureState {
  /**
   * The press going on, as last rendered: when it began, ended or turned into another, and on each move only while it
   * resizes a frame or draws a line, which React draws.
   */
  gesture: Gesture | null
  /** The press going on as it is now, every move included. */
  gestureRef: RefObject<Gesture | null>
  /** Starts, changes or ends the press, and renders the canvas with it. */
  track(next: Gesture | null): void
  /**
   * Moves the press on without rendering the canvas. A pan moves the camera, a drag is drawn by the position glide and
   * a box by its own element, all outside React: rendering the whole canvas on every move cost more than a frame has.
   */
  follow(next: Gesture): void
  /** Calls `listener` after every change to the press, moves included; returns what stops it. */
  subscribe(listener: () => void): () => void
  /** The box being dragged to select, which each move sizes directly. */
  marquee: RefObject<HTMLDivElement | null>
}

/**
 * The press going on. Kept apart from its handlers because what it moves is drawn by the position glide, which the
 * handlers in turn lift and leave things in.
 */
export function useGesture(): GestureState {
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const marquee = useRef<HTMLDivElement>(null)
  const listeners = useRef(new Set<() => void>()).current
  const follow = useCallback(
    (next: Gesture | null) => {
      gestureRef.current = next
      for (const listener of listeners) listener()
    },
    [listeners],
  )
  const track = useCallback(
    (next: Gesture | null) => {
      follow(next)
      setGesture(next)
    },
    [follow],
  )
  const subscribe = useCallback(
    (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    [listeners],
  )
  return { gesture, gestureRef, track, follow, subscribe, marquee }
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
  /**
   * A card is being picked for a port of the picture being written: a press the canvas takes then pans, as picking for
   * any port does, and leaves that picture as it is.
   */
  pickingForDraft(): boolean
  startDraft(at: Point, inputs?: act.Draft['inputs'], recipe?: act.Draft['recipe']): void
  enterEdit(id: string): void
  /** Opens picture `id`'s page in 3D where it can, as a double-click on its media does. */
  focus(id: string): void
  /** Puts down the card chosen in the 3D view; false with none. */
  putDown(): boolean
  scene: Scene
  setSelection(ids: ReadonlySet<string>): void
  setEdgeSelected(id: string | null): void
  landing: Sockets['landing']
  /** Connects a line from picture or text `from` into port `role` of `to`, the picture being written included. */
  connect(from: string, to: string, role: Socket, moving?: string, choose?: boolean): void
  /** The wire under screen point `at`, which no element stands for; null when none is. */
  wireAt(at: Point): string | null
  dragOut: Pick<BringIn, 'armDragOut' | 'releaseDragSource'>
  /**
   * The right-click: the right button let go where it was pressed, or a finger held still and lifted, at screen point
   * `at` on `target`.
   */
  contextMenu(at: Point, target: Element): void
  /** A wire from picture `from` let go on empty canvas at screen point `at`, a new picture's place being `world`. */
  wireDropped(at: Point, from: string, world: Point): void
  /**
   * Connected port `role` of picture `node` pressed and let go without moving: a click on it. The canvas took the press
   * to pick up the port's line, so the click comes to the canvas, not to the port.
   */
  portClicked(node: string, role: Socket): void
}

/** How far, in screen pixels, the right button may move and still be a click rather than a pan. */
const CLICK_SLOP = 4

/**
 * The pointer on the canvas: a press pans, moves (snapping to the others' edges), resizes a frame, draws or rewires a
 * line, or selects with a box; a double-click edits a picture or starts a new one. The handlers go on the canvas.
 */
export function usePointerGestures(input: Gestures) {
  const { state, store, view, doc, rootRef, local, projects, placed, space, editingRef, draftRef } = input
  const {
    finishDraft,
    pickingForDraft,
    startDraft,
    enterEdit,
    focus,
    putDown,
    scene,
    setSelection,
    setEdgeSelected,
    landing,
    wireAt,
    dragOut,
  } = input
  const { items, cards, frames, byId, cardById, frameById, membersOfFrame, hidden, index, selected } = scene
  const { gestureRef, track, follow } = state
  /** The fingers on the canvas, two at most, in the order they went down. */
  const fingers = useRef(new Map<number, Finger>()).current
  /** The last tap let go, which the next may make a double tap with. */
  const lastTap = useRef<Stamp | null>(null)
  /** What pressed last: a double tap is the canvas's own, so the browser's double-click after one is not taken again. */
  const lastPointer = useRef('')
  /**
   * What the box being dragged selected last, and the frame that will select what it holds by then: a box selects at
   * most once a frame, and only when what it holds changed, since each selection renders the canvas.
   */
  const boxed = useRef<{ made: ReadonlySet<string>; frame: number }>({ made: NOTHING, frame: 0 })
  /** A right press or a finger that may still turn out a right-click, until it moves away. */
  const contextPress = useRef<(Stamp & { touch: boolean }) | null>(null)

  const onPointerDown = (e: React.PointerEvent) => {
    lastPointer.current = e.pointerType
    const target = e.target as Element
    if (target.closest(UI)) return
    // A press on the scroll bar of what an empty canvas starts with, right of what it holds, drags the bar rather than
    // the canvas.
    if (target.closest('.starters') === target && e.nativeEvent.offsetX >= target.clientWidth) return
    const touch = e.pointerType === 'touch'
    contextPress.current = !projects.shown && (e.button === 2 || (touch && e.isPrimary)) ? { at: local(e), t: e.timeStamp, touch } : null
    if (e.pointerType === 'touch') {
      // The first finger down while no other is: any finger still listed lifted where the canvas did not hear it.
      if (e.isPrimary) fingers.clear()
      // A picture open in depth has no zoom of its own to pinch.
      if (fingers.size >= 2 || (fingers.size === 1 && view.open)) return
      // No mouse events after the finger's: their press, coming after the finger is lifted, would take the focus off a
      // bar a double tap just opened. The finger takes the focus off whatever had it now, as that press would have.
      e.preventDefault()
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      const at = local(e)
      fingers.set(e.pointerId, { at, down: { at, t: e.timeStamp } })
      if (fingers.size === 2) {
        for (const [id, finger] of fingers) {
          finger.down = null
          rootRef.current?.setPointerCapture(id)
        }
        track({ kind: 'pinch' })
        return
      }
    }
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
    const port = target.closest('[data-port]')?.getAttribute('data-port')
    // A press on a port starts a line, which may end on the picture being written: that picture stays to take it.
    if (draftRef.current && !pickingForDraft() && !(port && e.button === 0)) {
      void finishDraft(false)
      return
    }
    const at = local(e)
    // Beside the cards of the 3D view: one step out at a time, as Escape goes, the last laying the picture flat.
    if (view.open) {
      if (!putDown()) view.closeDepth()
      return
    }
    // Editing one picture, the canvas only moves: the picture's own tools take the pointer before it gets here. The pan
    // tool pans from anywhere, as a design tool's hand does. With a mask tool in hand, a stroke begun beside the
    // picture pans no more than one on it: only Space, or the middle or right button, moves the canvas then.
    const panTool = store.state.tool === 'pan'
    const brush = !!editingRef.current && store.state.focus.mask
    const panning = space.current || (!!editingRef.current && !brush) || panTool
    if (e.button === 1 || e.button === 2 || (e.button === 0 && panning)) {
      e.preventDefault()
      rootRef.current?.setPointerCapture(e.pointerId)
      track({ kind: 'pan', last: at, trail: [{ t: e.timeStamp, at }] })
      return
    }
    if (e.button !== 0 || brush) return
    rootRef.current?.setPointerCapture(e.pointerId)
    setEdgeSelected(null)
    // A page that may not edit selects and looks; nothing it presses moves, links or resizes.
    const editable = holds(store.state, 'edit')
    const picked = target.closest('[data-edge-end]')?.getAttribute('data-edge-end')
    const pickedEdge = picked ? doc.edges[picked] : undefined
    if (editable && picked && pickedEdge) {
      const role = sockets.find((r) => r === pickedEdge.to.port) ?? 'reference'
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
    if (editable && port) {
      track({ kind: 'link', from: port, start: at, at: toWorld(view.camera, at), target: null, zone: 'reference' })
      return
    }
    const resize = target.closest('[data-frame-resize]')?.getAttribute('data-frame-resize')
    const sized = resize ? frameById.get(resize) : undefined
    if (editable && resize && sized) {
      const from = { w: sized.f.w, h: sized.f.h }
      track({ kind: 'resize', id: resize, start: at, from, size: from })
      return
    }
    const onNode = target.closest('[data-node]')?.getAttribute('data-node')
    // A wire is drawn under the frames, but a press on it takes it rather than the frame round it.
    const edge = onNode ? null : (target.closest('[data-edge]')?.getAttribute('data-edge') ?? wireAt(at))
    if (edge) {
      setEdgeSelected(edge)
      setSelection(NOTHING)
      return
    }
    const id = onNode ?? target.closest('[data-frame]')?.getAttribute('data-frame')
    if (id) {
      let ids = selected
      if (e.shiftKey) {
        const toggled = new Set(selected)
        if (toggled.has(id)) toggled.delete(id)
        else toggled.add(id)
        ids = toggled
      } else if (!selected.has(id) || !editable) ids = new Set([id])
      setSelection(ids)
      // A frame carries the pictures and cards in it.
      const moving = new Set([...ids].flatMap((i) => (frameById.has(i) ? [i, ...membersOfFrame(i)] : [i])))
      if (editable && ids.has(id)) {
        // The whole selection stays while the press may still become a drag of all of it, as in Figma or Finder.
        const narrow = !e.shiftKey && ids.size > 1 ? id : undefined
        track({ kind: 'move', ids: [...moving], start: at, delta: { x: 0, y: 0 }, moved: false, guides: [], narrow })
        placed.lift(moving)
      }
      return
    }
    if (!e.shiftKey) setSelection(NOTHING)
    // A finger on empty canvas moves it, as on a phone; boxing pictures in is the mouse's.
    if (e.pointerType === 'touch') track({ kind: 'pan', last: at, trail: [{ t: e.timeStamp, at }] })
    else {
      const base = e.shiftKey ? selected : NOTHING
      cancelAnimationFrame(boxed.current.frame)
      boxed.current = { made: base, frame: 0 }
      track({ kind: 'marquee', start: at, now: at, base })
    }
  }

  /** Selects what the box `g` holds, unless it is what it selected last. */
  const selectBoxed = (g: Extract<Gesture, { kind: 'marquee' }>) => {
    const box = spanned(toWorld(view.camera, g.start), toWorld(view.camera, g.now))
    const hit = index.query(box).filter((id) => !hidden.has(id))
    // A frame is taken only when the box holds all of it.
    const inside = (r: Rect) => r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.w && r.y + r.h <= box.y + box.h
    const framesHit = frames.filter((f) => inside(f.box)).map((f) => f.node.id)
    const next = new Set([...g.base, ...hit, ...framesHit])
    const { made } = boxed.current
    if (next.size === made.size && [...next].every((id) => made.has(id))) return
    boxed.current.made = next
    setSelection(next)
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const at = local(e)
    const held = contextPress.current
    if (held && Math.hypot(at.x - held.at.x, at.y - held.at.y) > (held.touch ? TOUCH_SLOP : CLICK_SLOP)) contextPress.current = null
    if (e.pointerType === 'touch') {
      const finger = fingers.get(e.pointerId)
      if (!finger) return
      if (gestureRef.current?.kind === 'pinch') {
        const [a, b] = fingers.values()
        if (!a || !b) return
        const before = [a.at, b.at] as const
        finger.at = at
        // Both fingers' moves arrive in one task, before the frame is drawn, so the frame shows them as one step.
        view.setCamera(pinch(before, [a.at, b.at], view.camera), { zooming: true })
        return
      }
      finger.at = at
      const now = { at, t: e.timeStamp }
      const was = finger.down && press(finger.down, now)
      if (was && was !== 'tap') {
        finger.down = null
        // Held, then moved: what the right button's press does, which is to move the canvas.
        if (was === 'held' && gestureRef.current && gestureRef.current.kind !== 'pan') track({ kind: 'pan', last: at, trail: [now] })
      }
    }
    const g = gestureRef.current
    if (!g) return
    if (g.kind === 'pan') {
      view.setCamera({ ...view.camera, x: view.camera.x + at.x - g.last.x, y: view.camera.y + at.y - g.last.y })
      follow({ ...g, last: at, trail: [...g.trail.filter((p) => e.timeStamp - p.t < COAST_WINDOW), { t: e.timeStamp, at }] })
    } else if (g.kind === 'move') {
      const moved = g.moved || Math.hypot(at.x - g.start.x, at.y - g.start.y) > (e.pointerType === 'touch' ? TOUCH_SLOP : 3)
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
      const guides = snapped?.guides ?? []
      // The same guides kept as they were, so what draws them (BarsLayer's Guides) does not draw them again for nothing.
      follow({
        ...g,
        moved,
        delta: { x: raw.x + (snapped?.dx ?? 0), y: raw.y + (snapped?.dy ?? 0) },
        guides: sameGuides(g.guides, guides) ? g.guides : guides,
      })
    } else if (g.kind === 'resize') {
      const z = view.camera.z
      track({ ...g, size: { w: Math.max(160, g.from.w + (at.x - g.start.x) / z), h: Math.max(120, g.from.h + (at.y - g.start.y) / z) } })
    } else if (g.kind === 'marquee') {
      follow({ ...g, now: at })
      const drawn = state.marquee.current
      if (drawn) {
        const r = spanned(g.start, at)
        Object.assign(drawn.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` })
      }
      boxed.current.frame ||= requestAnimationFrame(() => {
        boxed.current.frame = 0
        const now = gestureRef.current
        if (now?.kind === 'marquee') selectBoxed(now)
      })
    } else if (g.kind === 'link') {
      const next = { ...g, at: toWorld(view.camera, at), ...landing(g.from, at, e.clientX, e.clientY, g.rewire) }
      // The ground draws the wire itself from the press as it is; the canvas renders only for what lights the ports, the
      // card it lands on and the port.
      if (next.target === g.target && next.zone === g.zone && !!g.choose === next.choose) follow(next)
      else track(next)
    }
  }

  const onPointerUp = (e: React.PointerEvent) => {
    const finger = e.pointerType === 'touch' ? fingers.get(e.pointerId) : undefined
    if (finger) {
      fingers.delete(e.pointerId)
      const [rest] = fingers.values()
      if (gestureRef.current?.kind === 'pinch') {
        // One finger lifted out of a pinch: the other goes on moving the canvas.
        track(rest ? { kind: 'pan', last: rest.at, trail: [] } : null)
        return
      }
    } else if (e.pointerType === 'touch') return
    endGesture(e)
    const up = { at: local(e), t: e.timeStamp }
    const held = contextPress.current
    contextPress.current = null
    // A finger has to be held as long as a long press; the right button opens the menu as it is let go.
    if (held && (!held.touch || press(held, up) === 'held')) {
      input.contextMenu(held.at, document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element))
    }
    if (!finger?.down || press(finger.down, up) !== 'tap') return
    const before = lastTap.current
    lastTap.current = up
    if (before && isDoubleTap(before, finger.down)) {
      lastTap.current = null
      doubleClick(e)
    }
  }

  const endGesture = (e: React.PointerEvent) => {
    dragOut.releaseDragSource()
    const last = gestureRef.current
    const g =
      last?.kind === 'link' && Math.hypot(local(e).x - last.start.x, local(e).y - last.start.y) > CLICK_SLOP
        ? { ...last, ...landing(last.from, local(e), e.clientX, e.clientY, last.rewire) }
        : last
    track(null)
    if (!g) return
    // Let go between frames: the box selects what it holds as it was let go.
    if (g.kind === 'marquee' && boxed.current.frame) {
      cancelAnimationFrame(boxed.current.frame)
      boxed.current.frame = 0
      selectBoxed(g)
    }
    if (g.kind === 'pan') {
      // On Linux a middle-button release pastes the primary selection even after a cancelled pointerdown.
      if (e.button === 1) e.preventDefault()
      // Thrown: keeps going at the speed of the last moment of the drag.
      const first = g.trail.find((p) => e.timeStamp - p.t < COAST_WINDOW)
      const dt = first ? e.timeStamp - first.t : 0
      if (first && dt > 8) view.coast({ x: (g.last.x - first.at.x) / dt, y: (g.last.y - first.at.y) / dt })
    }
    if (g.kind === 'move' && !g.moved && g.narrow) setSelection(new Set([g.narrow]))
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
      const at = local(e)
      if (edge && Math.hypot(at.x - g.start.x, at.y - g.start.y) <= CLICK_SLOP) {
        input.portClicked(edge.to.node, g.zone)
        return
      }
      // Let go on a picture: the line now arrives there. Pulled off into empty canvas: the line is taken away.
      if (g.target && edge && (g.choose || g.target !== edge.to.node || g.zone !== edge.to.port))
        input.connect(g.from, g.target, g.zone, g.rewire, g.choose)
      else if (!g.target) void act.disconnect(store, g.rewire)
    } else if (g.kind === 'link') {
      const at = local(e)
      const land = () => {
        if (g.target) input.connect(g.from, g.target, g.zone, undefined, g.choose)
        else if (Math.hypot(at.x - g.start.x, at.y - g.start.y) > 24) {
          // Let go on empty canvas: a new picture there, its ports where the line ends, fed by this one.
          const world = toWorld(view.camera, at)
          const middle = { x: world.x + act.NODE_SIZE / 2 + 8 / view.camera.z, y: world.y }
          // A text feeds pictures only, so its line makes a new picture's card at once, its words going after the card's
          // own; a picture's asks in the add panel what to make.
          if (readText(doc.nodes[g.from])) {
            const recipe = act.newRecipe(store)
            if (!takes(store.state.backend, recipe).prompt) return toast('当前工作流不接收提示词')
            startDraft(middle, [{ from: g.from, role: PROMPT }], recipe)
          } else input.wireDropped(at, g.from, middle)
        }
      }
      // The picture being written stayed only for a line that might end on it. One that ends elsewhere leaves it as any
      // press away from it does, first: a new picture's card started here would otherwise replace it, and what was
      // typed into it, with nothing for undo to bring back.
      if (draftRef.current && g.target !== DRAFT) void finishDraft(false).then(land)
      else land()
    }
  }

  /** A double-click, or a double tap, at the screen point of `e`: edits a picture or starts a new one. */
  const doubleClick = (e: React.MouseEvent) => {
    // The pointer was captured by the canvas on press, which retargets the click there; ask what is really under it.
    const target = document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element)
    if (target.closest(UI) || view.open || editingRef.current) return
    // Above the projects, what the page may do to the open one does not count: any island opens, and a new project is
    // the person's own to make.
    if (projects.shown) {
      const dir = target.closest('[data-island]')?.getAttribute('data-island')
      const island = projects.islands.find((i) => i.project.dir === dir)
      if (island) projects.open(island)
      else if (!dir && projects.creates) projects.create(toWorld(view.camera, local(e)))
      return
    }
    // A frame's name renames it, as a card's does; a press on it, as on the frame, selected the frame.
    const frame = target.closest('.frame-name') && target.closest('[data-frame]')?.getAttribute('data-frame')
    const id = target.closest('[data-node]')?.getAttribute('data-node')
    const p = id ? readImage(doc.nodes[id]) : null
    // A double-click on a card's name renames it, a picture, a text or a note alike; on a picture's media it looks into
    // it; elsewhere on it, it opens to edit when a step can edit it (enterEdit). A card of another node has nothing to edit.
    const renamed = frame || (id && (p || readWords(doc.nodes[id])) && target.closest('.card2d-name') ? id : null)
    // Looking into a picture changes nothing, so a page that may only look does it too.
    if (!renamed && id && p && target.closest('.card2d-media')) return focus(id)
    if (!renamed && id && !p) return
    // The rest makes or changes something in the project, which a page that may only look says it may not.
    if (!holds(store.state, 'edit')) toast(ASK_TO_EDIT)
    else if (renamed) store.set({ renameNode: renamed })
    else if (id) enterEdit(id)
    // A press leaves the new picture being written. One still there, as the kernel did not make it, stays as it is:
    // another would take its place.
    else if (!draftRef.current) startDraft(toWorld(view.camera, local(e)))
  }

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: (e: React.PointerEvent) => {
      fingers.delete(e.pointerId)
      track(null)
    },
    onDoubleClick: (e: React.MouseEvent) => {
      if (lastPointer.current !== 'touch') doubleClick(e)
    },
  }
}
