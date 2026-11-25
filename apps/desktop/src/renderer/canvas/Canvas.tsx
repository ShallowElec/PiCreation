/**
 * The one canvas the whole window is. Input follows design tools: two-finger scroll or the wheel pans, pinch or
 * Ctrl/⌘ + wheel zooms, dragging empty space selects, Space + drag or the middle button pans. Every gesture has a key or
 * a visible control too.
 */
import { StarField } from '@picreation/starry'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { frameBox, membersOf, readFrame } from '@picreation/kernel/shared/frame'
import {
  connectBlocker,
  freshness,
  kindOf,
  readImage,
  roles,
  rolesFor,
  shownResult,
  stillOf,
  type Role,
} from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { api } from '../bridge'
import { roleHue } from '../labels'
import { duration } from '../motion'
import { shell } from '../shell'
import { sparkleOutline, sparkleTrail } from '../sparkle'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import {
  cardCentre,
  clampZoom,
  fit,
  PERSPECTIVE,
  toScreen,
  toWorld,
  worldTransform,
  zoomAt,
  type Camera,
  type Point,
  type Rect,
} from './camera'
import { copy } from './clipboard'
import { FrameBar, FrameNode } from './FrameNode'
import { besides, bounds, edgeEnd, edgePath, intersects, nodeRect, snap, socketAt, spanned, type Guide } from './geometry'
import { incoming, type Incoming } from './incoming'
import { Minimap } from './Minimap'
import { SelectionBar } from './SelectionBar'
import { EdgeChip } from './EdgeChip'
import { openDelivery } from '../chrome/ExportCard'
import { Onboarding } from '../chrome/Onboarding'
import { settle, type Awaiting } from './awaiting'
import { CompareView } from './CompareView'
import { EditBar, editFrame, EditTool } from './EditLayer'
import { ImageNode, type DropZones, type NodeActions } from './ImageNode'
import { CardFlight, LayerCards, LAYERS, type Flight } from './Layers'
import { DraftBar, NodeBar, othersOf } from './RecipeBar'
import { useView, type View } from './view'

type Gesture =
  | { kind: 'pan'; last: Point; trail: { t: number; at: Point }[] }
  | { kind: 'move'; ids: string[]; start: Point; delta: Point; moved: boolean; guides: Guide[] }
  | { kind: 'resize'; id: string; start: Point; from: { w: number; h: number }; size: { w: number; h: number } }
  | { kind: 'marquee'; start: Point; now: Point; base: ReadonlySet<string> }
  /** A line being drawn from picture `from`; with `rewire`, an existing line whose end was picked up. */
  | { kind: 'link'; from: string; start: Point; at: Point; target: string | null; zone: Role; rewire?: string }

const NOTHING: ReadonlySet<string> = new Set()
/** Controls with clicks of their own: the canvas neither captures the pointer there nor treats a double-click as its own. */
const UI =
  'button, input, textarea, select, label, .below, .bar, .ghost, .flyout, .corner, .pulled, .edge-chip, .menu, .frame-name, .minimap, .edit-bar, .edit-tool, .compare, .scrub'
/** How close, in screen pixels, an edge has to come to another's to snap to it. */
const SNAP_EDGE = 8
/** What the first picture is suggested to be, ready to send with Enter or change. */
const FIRST_PROMPT = '黄昏时分海边的灯塔，温暖的光线'
/** Room, in px, the editing layer keeps for its timeline below the picture and the step's settings beside it. */
const EDIT_BOTTOM = 150
const EDIT_SIDE = 380
/** Below this zoom the tags on lines show only for selected pictures and lines, so a far view stays quiet. */
const CHIPS_FROM = 0.35
/** How close, in screen pixels, a dragged line has to come to a picture to land on it: as far as its sockets reach. */
const SNAP = 88
/** Room, in screen pixels, kept at the window's edges for pictures brought in; below them their bar opens. */
const IN_VIEW = { side: 40, top: 40, bottom: 120 }
/** How far, in screen pixels, a picture's left edge takes a picture dropped or pasted there as an input. */
const SOCKET_REACH = 96
/** Wheel travel, in pixels, that moves the camera one layer along an open picture's stack. */
const LAYER_STEP = 90
/** How long, in ms, the wheel rests after moving a layer. */
const LAYER_REST = 320
/** The last part of a pan drag, in ms, whose speed the canvas keeps when let go. */
const COAST_WINDOW = 80
/** A pause, in ms, after which the next wheel event starts a new gesture. */
const WHEEL_GAP = 250

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

/** Distance from `p` to the nearest point of `r`, 0 inside it. */
const distance = (r: Rect, p: Point) => Math.hypot(Math.max(r.x - p.x, 0, p.x - r.x - r.w), Math.max(r.y - p.y, 0, p.y - r.y - r.h))

const draftRect = (d: act.Draft): Rect => {
  const h = (act.NODE_SIZE * d.recipe.height) / d.recipe.width
  return { x: d.at.x - act.NODE_SIZE / 2, y: d.at.y - h / 2, w: act.NODE_SIZE, h }
}

export function Canvas({ store, view }: { store: Store; view: View }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  const backend = useStore(store, (s) => s.backend)
  const openNode = useView(view, (v) => v.open?.node ?? null)
  const layer = useView(view, (v) => v.open?.layer ?? null)
  const [selection, setSelection] = useState<ReadonlySet<string>>(NOTHING)
  const [edgeSelected, setEdgeSelected] = useState<string | null>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [draft, setDraftState] = useState<act.Draft | null>(null)
  // Detail cards out of the open picture's stack, or on their way back into it.
  const [pulled, setPulled] = useState<Flight[]>([])
  const rootRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const skyRef = useRef<HTMLCanvasElement>(null)
  const sky = useRef<StarField | null>(null)
  const space = useRef(false)
  const gestureRef = useRef<Gesture | null>(null)
  /** Where the pointer is over the canvas, on screen; null when it is elsewhere. Pasted things land there. */
  const pointer = useRef<Point | null>(null)
  // The draft is read right after a field's blur has changed it, before React renders again.
  const draftRef = useRef<act.Draft | null>(null)

  /**
   * The picture being edited on its own (the third layer), the step chosen on its timeline, and where the camera was
   * before it pushed in, to go back to.
   */
  const [editing, setEditing] = useState<{ node: string; step: string | null; back: Camera } | null>(null)
  /** The pictures being compared side by side, in canvas order; null when not comparing. */
  const [comparing, setComparing] = useState<string[] | null>(null)
  const comparingRef = useRef(comparing)
  comparingRef.current = comparing
  /**
   * The first-run constellation: shown once the backend's library is known and nothing has been made yet in this
   * project; it hides itself when done. Undecided until the backend has said whether it keeps a library.
   */
  const library = useStore(store, (s) => s.backend.library)
  const [onboarding, setOnboarding] = useState<boolean | null>(null)
  useEffect(() => {
    if (onboarding !== null || !library) return
    const made = Object.values(store.state.doc.nodes).some((n) => (readImage(n)?.results.length ?? 0) > 0)
    setOnboarding(!made)
  }, [library, onboarding, store])
  const editingRef = useRef(editing)
  editingRef.current = editing

  const items = useMemo(
    () =>
      Object.values(doc.nodes).flatMap((node) => {
        const p = readImage(node)
        if (!p) return []
        // The picture being edited takes the shape of the state its timeline shows.
        const frame = editing?.node === node.id ? editFrame(p, editing.step) : undefined
        const rect = nodeRect(node, p)
        return [{ node, p, rect: frame ? { ...rect, h: (rect.w * frame.height) / frame.width } : rect, frame }]
      }),
    [doc, editing],
  )
  const byId = useMemo(() => new Map(items.map((i) => [i.node.id, i])), [items])
  const itemsRef = useRef(byId)
  itemsRef.current = byId
  // The open picture was deleted, by undo for instance: there is nothing left to look into.
  useEffect(() => {
    if (openNode && !byId.has(openNode)) view.setOpen(null)
  }, [openNode, byId, view])
  const frames = useMemo(
    () =>
      Object.values(doc.nodes).flatMap((node) => {
        const f = readFrame(node)
        return f ? [{ node, f, box: frameBox(node, f) }] : []
      }),
    [doc],
  )
  const frameById = useMemo(() => new Map(frames.map((f) => [f.node.id, f])), [frames])
  const membersOfFrame = useCallback((id: string) => membersOf(doc, id, (n) => byId.get(n.id)?.rect ?? null), [doc, byId])
  /** Pictures inside a folded frame, with the frame: they are not shown, and lines to them end at the frame. */
  const hidden = useMemo(() => {
    const inside = new Map<string, string>()
    for (const { node, f } of frames) if (f.collapsed) for (const id of membersOfFrame(node.id)) inside.set(id, node.id)
    return inside
  }, [frames, membersOfFrame])
  const selected = useMemo(() => new Set([...selection].filter((id) => byId.has(id) || frameById.has(id))), [selection, byId, frameById])

  // The part of the world in view, coarsely: the key changes only when the view moves by half of itself or the zoom
  // changes by half a step, so pictures far out of view are dropped without re-rendering on every frame of a pan.
  const region = useView(view, (v) => {
    const cell = Math.max(v.viewport.w, v.viewport.h) / v.camera.z / 2
    return `${Math.floor(-v.camera.x / v.camera.z / cell)},${Math.floor(-v.camera.y / v.camera.z / cell)},${Math.round(Math.log2(v.camera.z) * 2)}`
  })
  /** The zoom in half steps, for choosing between a picture's thumbnail and its full file. */
  const zoom = useView(view, (v) => 2 ** (Math.round(Math.log2(v.camera.z) * 2) / 2))
  const near = useMemo(() => {
    void region
    const z = view.camera.z
    const reach = Math.max(view.viewport.w, view.viewport.h) / z
    const x = -view.camera.x / z - reach / 2
    const y = -view.camera.y / z - reach / 2
    return { x, y, w: view.viewport.w / z + reach, h: view.viewport.h / z + reach }
  }, [region, view])
  const showMinimap = useStore(store, (s) => s.preferences.minimap)
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  const mapPictures = useMemo(() => items.filter((i) => !hidden.has(i.node.id)).map((i) => i.rect), [items, hidden])
  const mapFrames = useMemo(() => frames.map((f) => f.box), [frames])
  // Selected pictures stand out on the map; a selected frame would cover its pictures, so it does not.
  const mapSelected = useMemo(
    () => [...selected].flatMap((id) => (hidden.has(id) ? [] : (byId.get(id)?.rect ?? []))),
    [selected, byId, hidden],
  )
  const only = selected.size === 1 ? [...selected][0] : undefined
  /** The one selected picture, if what is selected is one picture. */
  const solo = only && byId.has(only) ? only : null
  const soloFrame = only && frameById.has(only) ? only : null

  const track = useCallback((next: Gesture | null) => {
    gestureRef.current = next
    setGesture(next)
  }, [])

  const setDraft = useCallback((next: act.Draft | null) => {
    draftRef.current = next
    setDraftState(next)
  }, [])
  const changeDraft = useCallback(
    (update: (d: act.Draft) => act.Draft) => {
      if (draftRef.current) setDraft(update(draftRef.current))
    },
    [setDraft],
  )
  /** The pictures a recipe is being made into with several models, until they are compared or the user moves on. */
  const [awaiting, setAwaiting] = useState<Awaiting | null>(null)
  /**
   * The other models picked in a picture's bar to make its recipe with too, by picture; kept here, since the bar goes
   * away while the picture is dragged or the canvas moves.
   */
  const [picks, setPicks] = useState<Record<string, act.ModelPick[]>>({})
  /**
   * Makes picture `id` with its own model and with each of `others`, each into a picture of its own, and selects them.
   * A picture's picks are spent once it runs with them.
   */
  const runModels = useCallback(
    async (id: string, others: act.ModelPick[]) => {
      const before = readImage(store.state.doc.nodes[id])?.results.length ?? 0
      const ids = await act.runWithModels(store, id, others)
      if (!ids.length) {
        // Nothing ran: the picture stays selected with its picks, as a new picture's draft had them, to try again.
        setPicks((p) => ({ ...p, [id]: others }))
        setSelection(new Set([id]))
        return
      }
      setPicks((p) => Object.fromEntries(Object.entries(p).filter(([key]) => key !== id)))
      setSelection(new Set(ids))
      if (ids.length > 1) setAwaiting({ ids, before: ids.map((i) => (i === id ? before : 0)), seen: new Set() })
    },
    [store],
  )
  /** Runs picture `id` as its run button does: with the other models picked in its bar too, when it has any. */
  const runPicture = (id: string) => {
    const recipe = readImage(store.state.doc.nodes[id])?.recipe
    const others = recipe ? othersOf(picks[id], recipe, store.state.backend) : []
    if (others.length) void runModels(id, others)
    else void act.run(store, [id])
  }
  // A deleted picture's picks go with it.
  useEffect(
    () =>
      setPicks((p) => {
        const kept = Object.entries(p).filter(([id]) => byId.has(id))
        return kept.length === Object.keys(p).length ? p : Object.fromEntries(kept)
      }),
    [byId],
  )
  /** Makes the drafted picture. Leaving a draft with words in it keeps them as a picture not run yet; an empty one goes. */
  const finishDraft = useCallback(
    async (start: boolean, others: act.ModelPick[] = []) => {
      // Sends what is still being typed into the draft.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      const d = draftRef.current
      if (!d) return
      if (!d.recipe.prompt.trim()) {
        if (start) toast('先写一句描述')
        else setDraft(null)
        return
      }
      setDraft(null)
      const several = start && others.length > 0
      const id = await act.createPicture(store, d, start && !several)
      if (id && several) await runModels(id, others)
      else if (id) setSelection(new Set([id]))
    },
    [store, setDraft, runModels],
  )
  const startDraft = useCallback(
    (at: Point, inputs: act.Draft['inputs'] = []) => {
      setSelection(NOTHING)
      setDraft({ at, recipe: act.newRecipe(store), inputs })
    },
    [store, setDraft],
  )

  /**
   * Where each picture and frame should be now: where the document has it, moved by a drag under way, or where a drag
   * just left it while the document catches up.
   */
  const pending = useRef(new Map<string, Point>())
  const targetOf = useCallback(
    (id: string): Rect | null => {
      const base = byId.get(id)?.rect ?? frameById.get(id)?.box
      if (!base) return null
      const g = gestureRef.current
      if (g?.kind === 'move' && g.ids.includes(id)) return { ...base, x: base.x + g.delta.x, y: base.y + g.delta.y }
      if (g?.kind === 'resize' && g.id === id) return { ...base, ...g.size }
      const left = pending.current.get(id)
      return left ? { ...base, ...left } : base
    },
    [byId, frameById],
  )

  /**
   * Where things are drawn while they move. Nothing jumps: a dragged picture eases onto the line it snaps to, and one the
   * document moves (lined up, spread out, undone) glides from where it was. Each entry is a drawn top-left on its way
   * to its target; it goes once it arrives, and as they move they shed a little starlight.
   */
  const shown = useRef(new Map<string, Point>())
  const [, setFrameTick] = useState(0)
  const gliding = useRef(0)
  const glide = useCallback(() => {
    if (gliding.current) return
    let last = performance.now()
    const step = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const g = gestureRef.current
      const z = view.camera.z
      for (const [id, at] of shown.current) {
        const target = targetOf(id)
        const dragged = g?.kind === 'move' && g.ids.includes(id)
        if (!target) {
          shown.current.delete(id)
          continue
        }
        // Tight behind the pointer while dragged, softer when the document moved it.
        const k = 1 - Math.exp(-dt / (dragged ? 0.045 : duration('glide', 0.11) || 1e-3))
        const next = { x: at.x + (target.x - at.x) * k, y: at.y + (target.y - at.y) * k }
        if (Math.hypot(target.x - next.x, target.y - next.y) * z < 0.3) {
          if (dragged) shown.current.set(id, { x: target.x, y: target.y })
          else shown.current.delete(id)
        } else shown.current.set(id, next)
        const vx = ((next.x - at.x) * z) / Math.max(dt, 1e-3)
        const vy = ((next.y - at.y) * z) / Math.max(dt, 1e-3)
        const corner = toScreen(view.camera, next)
        sparkleTrail({ x: corner.x, y: corner.y, w: target.w * z, h: target.h * z }, vx, vy, dt)
      }
      setFrameTick((n) => n + 1)
      const moving = gestureRef.current?.kind === 'move'
      gliding.current = shown.current.size || moving ? requestAnimationFrame(step) : 0
    }
    gliding.current = requestAnimationFrame(step)
  }, [targetOf, view])
  useEffect(() => () => cancelAnimationFrame(gliding.current), [])

  // A picture or frame the document moved, other than by the drag that just ended, glides there from where it was. The
  // drag's own positions are dropped with the first change the document makes after it (its move, or whatever came
  // instead when the move was refused).
  const drawnBefore = useRef(new Map<string, Point>())
  useLayoutEffect(() => {
    const before = drawnBefore.current
    const now = new Map<string, Point>()
    const boxes: [string, Rect][] = [
      ...items.map((i): [string, Rect] => [i.node.id, i.rect]),
      ...frames.map((f): [string, Rect] => [f.node.id, f.box]),
    ]
    for (const [id, rect] of boxes) {
      now.set(id, { x: rect.x, y: rect.y })
      const was = before.get(id)
      if (was && (was.x !== rect.x || was.y !== rect.y) && !pending.current.has(id) && !shown.current.has(id)) shown.current.set(id, was)
    }
    pending.current.clear()
    drawnBefore.current = now
    if (!shown.current.size) return
    // Drawn again before the browser paints, so not one frame shows the picture already where it is going.
    setFrameTick((n) => n + 1)
    glide()
  }, [items, frames, glide])

  const rectOf = useCallback(
    (id: string): Rect | null => {
      const target = targetOf(id)
      const at = shown.current.get(id)
      return target && at ? { ...target, x: at.x, y: at.y } : target
    },
    // The gesture is read through its ref; naming it here redraws every rect with the gesture as it is now.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
    [targetOf, gesture],
  )

  /** The world layer's transform as the camera is now, with `rect` the open picture's. */
  const worldNow = (rect: Rect) => {
    const open = view.open
    return worldTransform(
      view.camera,
      view.viewport,
      open ? { rect, depth: open.depth, focus: open.focus, count: LAYERS.length } : undefined,
    )
  }

  const local = (e: { clientX: number; clientY: number }): Point => {
    const box = rootRef.current?.getBoundingClientRect()
    return { x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) }
  }
  const center = (): Point => toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 })

  // The world layer follows the camera every frame without React re-rendering the pictures.
  useLayoutEffect(() => {
    const apply = () => {
      const world = worldRef.current
      if (!world) return
      const open = view.open
      const rect = open ? itemsRef.current.get(open.node)?.rect : undefined
      world.style.transform = worldTransform(
        view.camera,
        view.viewport,
        open && rect ? { rect, depth: open.depth, focus: open.focus, count: LAYERS.length } : undefined,
      )
      world.style.setProperty('--inv', String(1 / view.camera.z))
      world.style.setProperty('--depth', String(open?.depth ?? 0))
      rootRef.current?.classList.toggle('in-depth', !!open)
      sky.current?.view(view.camera.x, view.camera.y, view.camera.z)
    }
    apply()
    return view.subscribe(apply)
  }, [view, items])

  // The star field, when the user wants it; it starts where the camera is and follows it from then on.
  const showSky = useStore(store, (s) => s.preferences.sky)
  useEffect(() => {
    const canvas = skyRef.current
    if (!showSky || !canvas) return
    const field = new StarField(canvas, { band: true, parallax: 0.04 })
    sky.current = field
    field.view(view.camera.x, view.camera.y, view.camera.z)
    return () => {
      field.destroy()
      sky.current = null
    }
  }, [showSky, view])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const resize = () => view.setViewport({ w: root.clientWidth, h: root.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    // First view: everything in sight, or the world's origin in the middle of an empty canvas.
    const all = bounds([...itemsRef.current.values()].map((i) => i.rect))
    view.setCamera(all ? fit(all, view.viewport) : { x: view.viewport.w / 2, y: view.viewport.h / 2, z: 1 })
    return () => observer.disconnect()
  }, [view])

  const fitTo = useCallback(
    (ids: Iterable<string> | null) => {
      const rects = ids ? [...ids].flatMap((id) => byId.get(id)?.rect ?? []) : items.map((i) => i.rect)
      const box = bounds(rects)
      if (box) view.glide(fit(box, view.viewport, 120, ids ? 2 : 1))
    },
    [byId, items, view],
  )

  const actions: NodeActions = useMemo(
    () => ({
      run: (id) => void act.run(store, [id]),
      cancel: (id) => void api.cancel(id),
    }),
    [store],
  )
  const variant = useCallback(
    (id: string) => void act.createVariant(store, id).then((created) => created && setSelection(new Set([created]))),
    [store],
  )
  /** With the 3D view off, the detail tab open in a picture's bar; it closes when another picture is selected. */
  const [details, setDetails] = useState<{ id: string; tab: number | null }>({ id: '', tab: null })
  const openDepth = useCallback(
    (id: string) => {
      if (!readImage(store.state.doc.nodes[id])?.recipe) return
      if (store.state.preferences.depthView) view.openDepth(id, 1)
      else setDetails((d) => ({ id, tab: d.id === id ? (d.tab ?? 1) : 1 }))
    },
    [store, view],
  )
  /** Pushes the camera into picture `id` until it fills the window above the timeline, and opens its timeline. */
  const enterEdit = useCallback(
    (id: string) => {
      const rect = itemsRef.current.get(id)?.rect
      if (!rect) return
      const { w, h } = view.viewport
      // Centred, with the room the step's settings take on the right kept on the left too, so the picture never moves
      // when a step is chosen and stays the middle of the window.
      const area = { x: EDIT_SIDE, y: 40, w: w - 2 * EDIT_SIDE, h: h - EDIT_BOTTOM - 72 }
      const z = clampZoom(Math.min(area.w / rect.w, area.h / rect.h))
      setSelection(new Set([id]))
      setEditing({ node: id, step: null, back: view.camera })
      view.glide({ x: area.x + area.w / 2 - (rect.x + rect.w / 2) * z, y: area.y + area.h / 2 - (rect.y + rect.h / 2) * z, z }, 420)
    },
    [view],
  )
  const exitEdit = useCallback(() => {
    const e = editingRef.current
    if (!e) return
    setEditing(null)
    view.glide(e.back, 420)
  }, [view])

  /** A new picture beside `id`, with `id` as its reference. */
  const drawFrom = useCallback(
    (id: string) => {
      const item = byId.get(id)
      if (!item) return
      const recipe = act.newRecipe(store)
      const size = { w: act.NODE_SIZE, h: (act.NODE_SIZE * recipe.height) / recipe.width }
      const at = besides(
        item.rect,
        size,
        items.map((i) => i.rect),
      )
      setSelection(NOTHING)
      setDraft({ at: { x: at.x + size.w / 2, y: at.y + size.h / 2 }, recipe, inputs: [{ from: id, role: 'reference' }] })
    },
    [byId, items, store, setDraft],
  )
  // A bar that opens partly off screen, or under the corner buttons, brings the camera along until it is all in sight.
  // Only once per opening, or per detail tab unfolded in it: the bar shows when the press that selected the picture
  // ends, and later pans are the user's. A bar taller than the window keeps its top in sight.
  const drafting = draft !== null
  const still = gesture === null
  const barChecked = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = drafting ? 'draft' : solo === null ? null : `${solo}:${details.id === solo ? details.tab : null}`
    if (key === null) barChecked.current = null
    if (barChecked.current === key) return
    const bar = rootRef.current?.querySelector('.bar')?.getBoundingClientRect()
    if (!bar) return
    barChecked.current = key
    const { w, h } = view.viewport
    const margin = { side: 24, bottom: 64 }
    const dx = Math.max(0, bar.right - (w - margin.side)) || Math.min(0, bar.left - margin.side)
    // The minimap holds the bottom-right corner: a bar that reaches over it stops above it.
    const map = rootRef.current?.querySelector('.minimap')?.getBoundingClientRect()
    const floor = map && bar.right - dx > map.left ? map.top - 12 : h - margin.bottom
    const dy = Math.min(Math.max(0, bar.bottom - floor), Math.max(0, bar.top - margin.side))
    if (dx || dy) view.glide({ ...view.camera, x: view.camera.x - dx, y: view.camera.y - dy }, 240)
  }, [solo, drafting, still, view, details])

  const focusLayer = useCallback(
    (i: number) => {
      view.focusLayer(Math.max(0, Math.min(LAYERS.length - 1, i)))
    },
    [view],
  )

  // The card the camera faces is out of the stack; the others go back. Only once the depth is fully open, so a card
  // leaves from where it is seen to sit.
  const settled = useView(view, (v) => (v.open?.depth ?? 0) >= 1)
  const pulledRef = useRef(pulled)
  pulledRef.current = pulled
  const leaving = useRef(false)
  useEffect(() => {
    if (layer === null || !settled || leaving.current) return
    setPulled((ps) => [
      ...ps.filter((p) => p.layer !== layer).map((p) => ({ ...p, out: false })),
      ...(layer > 0 ? [{ layer, out: true }] : []),
    ])
  }, [layer, settled])
  useEffect(() => {
    if (!openNode) {
      setPulled([])
      leaving.current = false
    }
  }, [openNode])
  useEffect(() => {
    view.beforeClose = () => {
      if (!pulledRef.current.some((p) => p.out)) return false
      leaving.current = true
      setPulled((ps) => ps.map((p) => ({ ...p, out: false })))
      return true
    }
    return () => {
      view.beforeClose = null
    }
  }, [view])
  const back = useCallback(
    (i: number) => {
      // Cards that arrive in the same frame each see the list the one before left.
      setPulled((ps) => {
        const rest = ps.filter((p) => p.layer !== i || p.out)
        if (leaving.current && rest.length === 0) {
          leaving.current = false
          queueMicrotask(() => view.closeDepth(340, true))
        }
        return rest
      })
    },
    [view],
  )

  // Wheel and trackpad. Registered by hand because React's wheel listener is passive and cannot stop the page zooming.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let travel = 0
    let resting = 0
    let last = -Infinity
    let mouse = false
    const wheel = (e: WheelEvent) => {
      // A mouse wheel and a trackpad send the same events. Each gesture is judged by its first event: a mouse notch is
      // whole lines or a big vertical step, a trackpad starts with small ones.
      if (e.timeStamp - last > WHEEL_GAP) mouse = e.deltaMode !== 0 || (e.deltaX === 0 && Math.abs(e.deltaY) >= 50)
      last = e.timeStamp
      if (e.target instanceof Element && e.target.closest('.flyout, .menu')) return
      // Comparing zooms the compared pictures, not the canvas behind them.
      if (e.target instanceof Element && e.target.closest('.compare')) {
        e.preventDefault()
        return
      }
      // A pulled-out card with more settings than fit scrolls them; otherwise the wheel moves along the stack.
      const body = e.target instanceof Element ? e.target.closest('.pulled-body') : null
      if (body && body.scrollHeight > body.clientHeight) return
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : 1
      const zoom = e.ctrlKey || e.metaKey
      if (view.open) {
        // In depth the wheel travels along the stack, and pinching out leaves it.
        if (zoom) {
          if (e.deltaY > 0) view.closeDepth()
          return
        }
        // One layer per flick: a card takes a moment to change places, and a trackpad keeps sending after the fingers lift.
        if (e.timeStamp < resting) return
        travel += e.deltaY * unit
        if (Math.abs(travel) >= LAYER_STEP) {
          focusLayer(view.open.layer + Math.sign(travel))
          travel = 0
          resting = e.timeStamp + LAYER_REST
        }
        return
      }
      travel = 0
      if (zoom) {
        const dy = Math.max(-60, Math.min(60, e.deltaY * unit))
        view.setCamera(zoomAt(view.camera, local(e), Math.exp(-dy * 0.012)))
        return
      }
      if (mouse && store.state.preferences.wheel === 'zoom') {
        // A notch of 100 px zooms by a fifth, about the cursor.
        view.zoomSmoothly(1.2 ** (-(e.deltaY * (e.deltaMode === 1 ? 33 : 1)) / 100), local(e))
        return
      }
      const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX
      const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY
      view.setCamera({ ...view.camera, x: view.camera.x - dx * unit, y: view.camera.y - dy * unit })
    }
    root.addEventListener('wheel', wheel, { passive: false })
    return () => root.removeEventListener('wheel', wheel)
  }, [view, focusLayer, store])

  /** The input sockets a picture shows, by what it makes. */
  const socketsOf = (id: string) => rolesFor(readImage(doc.nodes[id])?.recipe?.output ?? 'image')

  /**
   * The picture a line dragged to `at` (screen) lands on, and the socket on its left edge it snaps to: the nearest one
   * it may take, or, when it may take none, the nearest one, to say why.
   */
  const landing = (from: string, at: Point, clientX: number, clientY: number, rewire?: string): { target: string | null; zone: Role } => {
    const world = toWorld(view.camera, at)
    let target = document.elementFromPoint(clientX, clientY)?.closest('[data-node]')?.getAttribute('data-node') ?? null
    if (target === from) target = null
    if (!target) {
      const near = items
        .filter((i) => i.node.id !== from)
        .map((i) => ({ id: i.node.id, d: distance(i.rect, world) }))
        .sort((a, b) => a.d - b.d)[0]
      if (near && near.d * view.camera.z <= SNAP) target = near.id
    }
    const rect = target ? byId.get(target)?.rect : undefined
    if (!target || !rect) return { target, zone: 'reference' }
    const sockets = socketsOf(target)
    const usable = sockets.filter((r) => !connectBlocker(doc, from, target, r, backend, rewire))
    return { target, zone: socketAt(rect, world.y, usable, sockets) }
  }

  /**
   * The picture whose left edge `world` is at, where a picture dropped or pasted feeds it like a line, and the socket
   * it would take: from a little outside the edge to a fifth of the way in. Imported pictures take no inputs.
   */
  const socketUnder = (world: Point): { node: string; zone: Role } | null => {
    const z = view.camera.z
    const hit = items.find(({ node, p, rect }) => {
      if (!p.recipe || hidden.has(node.id)) return false
      const reach = Math.min(rect.w * 0.2, SOCKET_REACH / z)
      return world.y >= rect.y && world.y <= rect.y + rect.h && world.x >= rect.x - SOCKET_REACH / 2 / z && world.x <= rect.x + reach
    })
    if (!hit) return null
    const sockets = socketsOf(hit.node.id)
    const usable = sockets.filter((r) => !connectBlocker(doc, null, hit.node.id, r, backend))
    return { node: hit.node.id, zone: socketAt(hit.rect, world.y, usable, sockets) }
  }

  /** The part of the world in the window, short of its edges and of the room a bar takes under a picture. */
  const inView = useCallback((): Rect => {
    const { camera: c, viewport: v } = view
    const top = toWorld(c, { x: IN_VIEW.side, y: IN_VIEW.top })
    return { ...top, w: (v.w - 2 * IN_VIEW.side) / c.z, h: (v.h - IN_VIEW.top - IN_VIEW.bottom) / c.z }
  }, [view])

  /** Pasting or dropping does nothing while a picture is open, edited or compared, or a new one is being written. */
  const busyElsewhere = () => !!(view.open || editingRef.current || comparingRef.current || draftRef.current)

  // Pictures made with several models compare side by side once all are done. This runs again whenever a picture is
  // opened, edited or compared or a new one started, and on every run's progress, which is when a panel open over the
  // canvas is seen; any of these while they wait drops them for good, as does selecting something else.
  useEffect(() => {
    if (!awaiting) return
    const now = settle(awaiting, {
      selection,
      runs,
      results: (id) => byId.get(id)?.p.results.length ?? 0,
      elsewhere: !!(openNode || editing || comparing || draft) || document.documentElement.dataset['modal'] !== undefined,
    })
    if (!now) setAwaiting(null)
    else if ('compare' in now) {
      setAwaiting(null)
      setComparing(now.compare)
    } else if (now.wait !== awaiting) setAwaiting(now.wait)
  }, [awaiting, selection, runs, byId, openNode, editing, comparing, draft])

  /**
   * Pictures that appear while something is brought in, or that it said it made, rise into place one after another
   * with a little starlight. They are animated when they first show, before the browser paints them.
   */
  const bringing = useRef(0)
  const awaited = useRef(new Set<string>())
  const known = useRef<Set<string> | null>(null)
  useLayoutEffect(() => {
    const ids = new Set(items.map((i) => i.node.id))
    const before = known.current
    known.current = ids
    if (!before) return
    const arrived = [...ids].filter((id) => !before.has(id) && (bringing.current > 0 || awaited.current.has(id)))
    // Pictures that found no room in sight bring the camera along, so they are never brought in unseen.
    const box = bounds(arrived.flatMap((id) => byId.get(id)?.rect ?? []))
    const seen = inView()
    if (box && (box.x < seen.x || box.y < seen.y || box.x + box.w > seen.x + seen.w || box.y + box.h > seen.y + seen.h)) {
      const z = view.camera.z
      const dx = box.w > seen.w ? null : Math.min(0, seen.x + seen.w - box.x - box.w) || Math.max(0, seen.x - box.x)
      const dy = box.h > seen.h ? null : Math.min(0, seen.y + seen.h - box.y - box.h) || Math.max(0, seen.y - box.y)
      if (dx === null || dy === null) view.glide(fit(box, view.viewport, 120))
      else view.glide({ ...view.camera, x: view.camera.x + dx * z, y: view.camera.y + dy * z }, 360)
    }
    const ms = duration('develop', 560)
    arrived.forEach((id, i) => {
      awaited.current.delete(id)
      const pile = rootRef.current?.querySelector(`[data-node="${CSS.escape(id)}"] .pile`)
      if (!ms || !pile) return
      const delay = Math.min(i, 8) * 70
      pile.animate(
        [
          { opacity: 0, transform: 'translateY(18px) scale(0.92)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: ms, delay, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' },
      )
      setTimeout(
        () => {
          const box = pile.getBoundingClientRect()
          sparkleOutline({ x: box.x, y: box.y, w: box.width, h: box.height }, 12)
        },
        delay + ms * 0.4,
      )
    })
  }, [items, byId, inView, view])

  /** Waits for what bringing something in made, animates it in as it shows, and selects it. */
  const arrive = useCallback(async (made: Promise<string[]>) => {
    bringing.current++
    try {
      const ids = await made
      for (const id of ids) if (!known.current?.has(id)) awaited.current.add(id)
      if (ids.length) setSelection(new Set(ids))
    } finally {
      bringing.current--
    }
  }, [])

  /** Brings in what a paste or a drop holds, at `at` in the world: pictures, a recipe file, or words for a new picture. */
  const bringIn = (what: Incoming, at: Point) => {
    if (what.kind === 'copied') void arrive(act.paste(store, what.copied, at))
    else if (what.kind === 'recipes') void arrive(act.pasteRecipes(store, what.text, at))
    else if (what.kind === 'pictures') {
      const into = socketUnder(at)
      void arrive(act.importPictures(store, what.sources, into ? { into: into.node, role: into.zone } : { at }, inView()))
    } else {
      setSelection(NOTHING)
      setDraft({ at, recipe: act.newRecipe(store, what.text), inputs: [] })
    }
  }

  /** While something is dragged over the canvas: the glow where it will land, and the picture it would feed, if any. */
  const [dropping, setDropping] = useState<{ rects: Rect[]; into: { node: string; zone: Role } | null } | null>(null)
  const dragOver = (e: React.DragEvent) => {
    e.preventDefault()
    const { items: dragged, types } = e.dataTransfer
    const files = [...dragged].filter((i) => i.kind === 'file').length
    const count = files || (['text/uri-list', 'text/html', 'text/plain'].some((t) => types.includes(t)) ? 1 : 0)
    if (busyElsewhere() || !count) {
      e.dataTransfer.dropEffect = 'none'
      if (dropping) setDropping(null)
      return
    }
    e.dataTransfer.dropEffect = 'copy'
    const world = toWorld(view.camera, local(e))
    const into = socketUnder(world)
    // The sizes are not known until the pictures are read; most pictures are wider than tall.
    const size = { w: act.NODE_SIZE, h: act.NODE_SIZE * 0.75 }
    const sizes = Array.from({ length: Math.min(count, 24) }, () => size)
    const places = act.placeIncoming(store, sizes, into ? { into: into.node, role: into.zone } : { at: world }, inView())
    const next = { rects: places.map((p) => ({ ...p, ...size })), into }
    if (JSON.stringify(next) !== JSON.stringify(dropping)) setDropping(next)
  }
  // Entering a picture leaves the canvas under it, so the drag has left only when every enter has had its leave.
  const dragDepth = useRef(0)
  const dragEnter = () => void dragDepth.current++
  const dragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (!dragDepth.current) setDropping(null)
  }
  const drop = (e: React.DragEvent) => {
    e.preventDefault()
    dragDepth.current = 0
    setDropping(null)
    if (busyElsewhere()) return
    const data = e.dataTransfer
    const what = incoming([...data.files], (type) => data.getData(type))
    if (what) bringIn(what, toWorld(view.camera, local(e)))
  }

  /**
   * Alt + drag on a picture drags its file out of the window, to the desktop or another app; a plain drag still moves
   * it. Only the desktop app can hand the system a file. The card becomes draggable for that one press.
   */
  const dragSource = useRef<HTMLElement | null>(null)
  const releaseDragSource = () => {
    if (dragSource.current) dragSource.current.draggable = false
    dragSource.current = null
  }
  const dragStart = (e: React.DragEvent) => {
    const source = dragSource.current
    if (!source || !(e.target instanceof Node) || !source.contains(e.target)) return
    const id = source.closest('[data-node]')?.getAttribute('data-node')
    releaseDragSource()
    // The system's own drag takes over, with the file; the page's would carry only a picture of the card.
    e.preventDefault()
    const p = id ? readImage(doc.nodes[id]) : null
    const shown = p && shownResult(p)
    if (shell && p && shown) void shell.dragOut(store.state.project.dir, shown.asset, p.name).catch(act.failed)
  }

  const pointerDown = (e: React.PointerEvent) => {
    const target = e.target as Element
    if (target.closest(UI)) return
    releaseDragSource()
    if (e.altKey && e.button === 0 && shell && !view.open && !editingRef.current) {
      const card = target.closest('[data-node] .card')
      const id = target.closest('[data-node]')?.getAttribute('data-node')
      const p = id ? readImage(doc.nodes[id]) : null
      if (card instanceof HTMLElement && p && shownResult(p)) {
        card.draggable = true
        dragSource.current = card
        return
      }
    }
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
        ids = new Set(selected)
        if (ids.has(id)) ids.delete(id)
        else ids.add(id)
      } else if (!selected.has(id)) ids = new Set([id])
      setSelection(ids)
      // A frame carries the pictures in it.
      const moving = new Set([...ids].flatMap((i) => (frameById.has(i) ? [i, ...membersOfFrame(i)] : [i])))
      if (ids.has(id)) {
        track({ kind: 'move', ids: [...moving], start: at, delta: { x: 0, y: 0 }, moved: false, guides: [] })
        for (const m of moving) {
          const r = targetOf(m)
          if (r) shown.current.set(m, { x: r.x, y: r.y })
        }
        glide()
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

  const pointerMove = (e: React.PointerEvent) => {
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
      const box = bounds(g.ids.flatMap((i) => byId.get(i)?.rect ?? frameById.get(i)?.box ?? []))
      const others = [
        ...items.filter((i) => !moving.has(i.node.id) && !hidden.has(i.node.id)).map((i) => i.rect),
        ...frames.filter((f) => !moving.has(f.node.id)).map((f) => f.box),
      ]
      const snapped = box && !(e.metaKey || e.ctrlKey) ? snap({ ...box, x: box.x + raw.x, y: box.y + raw.y }, others, SNAP_EDGE / z) : null
      track({ ...g, moved, delta: { x: raw.x + (snapped?.dx ?? 0), y: raw.y + (snapped?.dy ?? 0) }, guides: snapped?.guides ?? [] })
    } else if (g.kind === 'resize') {
      const z = view.camera.z
      track({ ...g, size: { w: Math.max(160, g.from.w + (at.x - g.start.x) / z), h: Math.max(120, g.from.h + (at.y - g.start.y) / z) } })
    } else if (g.kind === 'marquee') {
      const box = spanned(toWorld(view.camera, g.start), toWorld(view.camera, at))
      const hit = items.filter((i) => !hidden.has(i.node.id) && intersects(box, i.rect)).map((i) => i.node.id)
      // A frame is taken only when the box holds all of it.
      const inside = (r: Rect) => r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.w && r.y + r.h <= box.y + box.h
      const framesHit = frames.filter((f) => inside(f.box)).map((f) => f.node.id)
      setSelection(new Set([...g.base, ...hit, ...framesHit]))
      track({ ...g, now: at })
    } else {
      track({ ...g, at: toWorld(view.camera, at), ...landing(g.from, at, e.clientX, e.clientY, g.rewire) })
    }
  }

  const pointerUp = (e: React.PointerEvent) => {
    releaseDragSource()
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
        const r = byId.get(m.id)?.rect ?? frameById.get(m.id)?.box
        if (r) pending.current.set(m.id, { x: r.x + g.delta.x, y: r.y + g.delta.y })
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

  const doubleClick = (e: React.MouseEvent) => {
    // The pointer was captured by the canvas on press, which retargets the click there; ask what is really under it.
    const target = document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element)
    if (target.closest(UI) || view.open) return
    if (editingRef.current) return
    const id = target.closest('[data-node]')?.getAttribute('data-node')
    const p = id ? readImage(doc.nodes[id]) : null
    const shown = p && shownResult(p)
    // Edit steps work on pictures; a video is only played.
    if (id && (!shown || kindOf(shown) === 'image')) enterEdit(id)
    else if (!id) startDraft(toWorld(view.camera, local(e)))
  }

  // Keys. Typing in a field keeps its keys, except Escape.
  useEffect(() => {
    // Settings open over the canvas: its keys are the settings card's.
    const covered = () => document.documentElement.dataset['modal'] !== undefined
    const down = (e: KeyboardEvent) => {
      // Settings or the comparison over the canvas: the keys are theirs.
      if (covered() || comparingRef.current) return
      const mod = e.metaKey || e.ctrlKey
      const typing = isTyping(e.target)
      if (e.key === 'Escape') {
        if (draftRef.current) setDraft(null)
        else if (editingRef.current) exitEdit()
        else if (view.open) view.closeDepth()
        else {
          setSelection(NOTHING)
          setEdgeSelected(null)
        }
        return
      }
      if (typing) return
      const key = e.key.toLowerCase()
      if (e.code === 'Space') {
        space.current = true
        rootRef.current?.classList.add('panning')
        e.preventDefault()
      } else if (mod && key === 'z') {
        e.preventDefault()
        void (e.shiftKey ? act.redo() : act.undo())
      } else if (mod && key === 'y') {
        e.preventDefault()
        void act.redo()
      } else if (view.open) {
        const digit = Number(e.key)
        if (digit >= 1 && digit <= LAYERS.length) focusLayer(digit - 1)
        else if (e.key === 'ArrowDown') focusLayer(view.open.layer + 1)
        else if (e.key === 'ArrowUp') focusLayer(view.open.layer - 1)
        else if (mod && e.key === 'Enter') runPicture(view.open.node)
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (edgeSelected) void act.disconnect(edgeSelected).then(() => setEdgeSelected(null))
        else if (selected.size) void act.remove([...selected])
      } else if (mod && e.key === 'Enter') {
        e.preventDefault()
        if (solo) runPicture(solo)
        else void act.run(store, [...selected])
      } else if (e.key === 'Enter' && solo) {
        openDepth(solo)
      } else if (key === 'c' && !mod && !e.shiftKey) {
        compareSelected()
      } else if (key === 'l' && e.shiftKey && !mod) {
        store.set({ onlyLiked: !store.state.onlyLiked })
      } else if (key === 'l' && !mod && selected.size) {
        // Liked if any was not: one key both marks a selection and, pressed again, clears it.
        const ids = [...selected].filter((i) => byId.has(i))
        const all = ids.every((i) => {
          const p = byId.get(i)?.p
          return p?.results[p.current]?.liked
        })
        void act.like(store, ids, !all)
      } else if (mod && key === 'e' && selected.size) {
        e.preventDefault()
        openDelivery(store, 'export', [...selected])
      } else if (mod && key === 'd') {
        e.preventDefault()
        if (solo) variant(solo)
      } else if (mod && key === 'g') {
        e.preventDefault()
        if (e.shiftKey) {
          const ungroup = [...selected].filter((i) => frameById.has(i))
          if (ungroup.length) void act.remove(ungroup)
        } else groupSelected()
      } else if (mod && key === 'a') {
        e.preventDefault()
        setSelection(new Set(items.map((i) => i.node.id)))
      } else if (e.shiftKey && e.code === 'Digit1') fitTo(null)
      else if (e.shiftKey && e.code === 'Digit2') fitTo(selected.size ? selected : null)
      else if (mod && e.key === '0') {
        e.preventDefault()
        const c = center()
        const at = toScreen(view.camera, c)
        view.glide(zoomAt(view.camera, at, 1 / view.camera.z))
      } else if (mod && (e.key === '=' || e.key === '+' || e.key === '-')) {
        e.preventDefault()
        view.glide(zoomAt(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, e.key === '-' ? 1 / 1.5 : 1.5), 200)
      }
    }
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        space.current = false
        rootRef.current?.classList.remove('panning')
      }
    }
    // Pictures go to the clipboard as text, so a copy can be pasted into another project.
    const copyOut = (e: ClipboardEvent, cut: boolean) => {
      if (covered() || isTyping(e.target) || view.open) return
      const copied = copy(doc, selected, store.state.project.dir)
      if (!copied || !e.clipboardData) return
      e.preventDefault()
      const text = JSON.stringify(copied)
      e.clipboardData.setData('text/plain', text)
      // One picture also goes as an image, for chat apps and image editors; pasting here still takes the pictures.
      const [only] = copied.nodes
      if (only && copied.nodes.length === 1) void act.copyImage(store, only.key, text).catch(act.failed)
      if (cut) void act.remove(copied.nodes.map((n) => n.key))
    }
    const onCopy = (e: ClipboardEvent) => copyOut(e, false)
    const onCut = (e: ClipboardEvent) => copyOut(e, true)
    const paste = (e: ClipboardEvent) => {
      const data = e.clipboardData
      if (covered() || isTyping(e.target) || busyElsewhere() || !data) return
      const what = incoming([...data.files], (type) => data.getData(type))
      if (!what) return
      e.preventDefault()
      bringIn(what, pointer.current ? toWorld(view.camera, pointer.current) : center())
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('paste', paste)
    window.addEventListener('copy', onCopy)
    window.addEventListener('cut', onCut)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('paste', paste)
      window.removeEventListener('copy', onCopy)
      window.removeEventListener('cut', onCut)
    }
  })

  /** Compares the selected pictures, left to right and top to bottom as they lie on the canvas. */
  const compareSelected = () => {
    const ids = [...selected]
      .filter((i) => byId.get(i)?.p.results.length)
      .sort((a, b) => {
        const [ra, rb] = [byId.get(a)!.rect, byId.get(b)!.rect]
        return Math.abs(ra.y - rb.y) > Math.min(ra.h, rb.h) / 2 ? ra.y - rb.y : ra.x - rb.x
      })
    if (ids.length >= 2) setComparing(ids)
  }

  /** Puts the selected pictures in a new frame around them, and selects it. */
  const groupSelected = () => {
    const rects = [...selected].flatMap((i) => byId.get(i)?.rect ?? [])
    if (rects.length) void act.group(store, rects).then((frame) => frame && setSelection(new Set([frame])))
  }

  const ghost = draft ? draftRect(draft) : null
  // Several pictures selected: the bar under them acts on all of them.
  const multiple = [...selected].flatMap((id) => {
    const rect = byId.get(id)?.rect
    return rect && !hidden.has(id) ? [{ id, rect }] : []
  })
  const multipleBox = bounds(multiple.map((m) => m.rect))
  const soloFrameItem = soloFrame ? frameById.get(soloFrame) : undefined
  // A line to a picture in a folded frame ends at the frame; a line within one is not drawn.
  const end = (id: string) => rectOf(hidden.get(id) ?? id)
  const edges = [
    ...Object.values(doc.edges).flatMap((edge) => {
      if (hidden.has(edge.from.node) && hidden.get(edge.from.node) === hidden.get(edge.to.node)) return []
      const a = end(edge.from.node)
      const b = end(edge.to.node)
      const role = roles.find((r) => r === edge.to.port)
      return a && b && role ? [{ id: edge.id, from: edge.from.node, to: edge.to.node, a, b, role, real: true }] : []
    }),
    ...(draft && ghost
      ? draft.inputs.flatMap((input) => {
          const a = rectOf(input.from)
          return a ? [{ id: `draft-${input.from}`, from: input.from, to: '', a, b: ghost, role: input.role, real: false }] : []
        })
      : []),
  ]
  const link = gesture?.kind === 'link' ? gesture : null
  const linkFrom = link ? rectOf(link.from) : null
  const linkTo = link?.target ? rectOf(link.target) : null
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
  const marquee = gesture?.kind === 'marquee' ? spanned(gesture.start, gesture.now) : null
  const soloRect = solo && !openNode && !draft ? rectOf(solo) : null
  const openItem = openNode ? byId.get(openNode) : undefined

  return (
    <div
      ref={rootRef}
      className={`canvas${editing ? ' editing' : ''}${comparing ? ' comparing' : ''}${onlyLiked ? ' only-liked' : ''}`}
      style={{ perspective: PERSPECTIVE }}
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onPointerUp={pointerUp}
      onPointerCancel={() => track(null)}
      onPointerLeave={() => (pointer.current = null)}
      onDoubleClick={doubleClick}
      onContextMenu={(e) => e.preventDefault()}
      onDragStart={dragStart}
      onDragOver={dragOver}
      onDragEnter={dragEnter}
      onDragLeave={dragLeave}
      onDrop={drop}
    >
      {showSky && <canvas ref={skyRef} className="sky" aria-hidden="true" />}
      <div ref={worldRef} className="world">
        {frames.map(({ node, f }) => {
          const box = rectOf(node.id)
          const members = f.collapsed ? membersOfFrame(node.id) : []
          return box ? (
            <FrameNode
              key={node.id}
              node={node}
              f={f}
              box={box}
              selected={selected.has(node.id)}
              count={members.length}
              thumbs={members
                .flatMap((m) => {
                  const p = byId.get(m)?.p
                  const r = p?.results[p.current]
                  const still = r && stillOf(r)
                  return still ? [still] : []
                })
                .slice(0, 3)}
            />
          ) : null
        })}
        <svg className="edges" width="1" height="1" aria-hidden="true">
          {edges.map(({ id, a, b, role, real }) => {
            const d = edgePath(a, b, role)
            return (
              <g
                key={id}
                data-edge={real ? id : undefined}
                style={{ '--hue': roleHue[role] } as React.CSSProperties}
                className={`${edgeSelected === id ? 'selected' : ''}${real ? '' : ' pending'}${link?.rewire === id ? ' moving' : ''}`}
              >
                {real && <path className="hit" d={d} />}
                <path className="line" d={d} />
                <path className="flow" d={d} />
              </g>
            )
          })}
          {link && linkFrom && (
            <path
              className="line preview"
              style={linkTo ? ({ '--hue': roleHue[link.zone] } as React.CSSProperties) : undefined}
              d={edgePath(linkFrom, linkTo ?? link.at, linkTo ? link.zone : undefined)}
            />
          )}
        </svg>
        {!openNode &&
          edges
            .filter(
              (e) =>
                e.real &&
                link?.rewire !== e.id &&
                (zoom >= CHIPS_FROM || edgeSelected === e.id || selected.has(e.from) || selected.has(e.to)),
            )
            .map(({ id, a, b, role, to }) => {
              const tip = edgeEnd(b, role)
              const at = { x: (a.x + a.w + tip.x) / 2, y: (a.y + a.h / 2 + tip.y) / 2 }
              return <EdgeChip key={id} store={store} id={id} role={role} to={to} at={at} />
            })}
        {items.map(({ node, p }) => {
          const id = node.id
          const rect = rectOf(id)
          if (!rect || hidden.has(id)) return null
          // Far out of view and not being worked on: not drawn at all.
          const busyHere = selected.has(id) || openNode === id || (gesture?.kind === 'move' && gesture.ids.includes(id))
          if (!busyHere && !intersects(rect, near)) return null
          const open = openNode === id
          return (
            <ImageNode
              key={id}
              node={node}
              p={p}
              rect={rect}
              freshness={freshness(doc, id)}
              run={runs.get(id)}
              selected={selected.has(id)}
              solo={solo === id}
              open={open}
              focused={open && layer === 0}
              drop={zonesOn === id ? zones : null}
              actions={actions}
              zoom={zoom}
              show={editing?.node === id ? byId.get(id)?.frame : undefined}
            />
          )
        })}
        {openItem && layer !== null && (
          <LayerCards store={store} id={openItem.node.id} rect={openItem.rect} focused={layer} out={new Set(pulled.map((p) => p.layer))} />
        )}
        {dropping?.rects.map((r, i) => (
          <div
            key={i}
            className="drop-glow"
            style={{ transform: `translate(${r.x}px, ${r.y}px)`, width: r.w, height: r.h, animationDelay: `${-i * 0.3}s` }}
          />
        ))}
        {draft && ghost && (
          <>
            <div className="ghost" style={{ transform: `translate(${ghost.x}px, ${ghost.y}px)`, width: ghost.w, height: ghost.h }} />
            <div
              className="bar-anchor"
              style={
                {
                  transform: `translate(${ghost.x}px, ${ghost.y + ghost.h}px) scale(var(--inv))`,
                  '--w': `${ghost.w}px`,
                } as React.CSSProperties
              }
            >
              <DraftBar
                store={store}
                draft={draft}
                change={changeDraft}
                create={(start, others) => void finishDraft(start, others)}
                cancel={() => setDraft(null)}
              />
            </div>
          </>
        )}
        {solo && soloRect && !gesture && (
          <div
            className="bar-anchor"
            style={
              {
                transform: `translate(${soloRect.x}px, ${soloRect.y + soloRect.h}px) scale(var(--inv))`,
                '--w': `${soloRect.w}px`,
              } as React.CSSProperties
            }
          >
            <NodeBar
              key={solo}
              store={store}
              id={solo}
              tab={details.id === solo ? details.tab : null}
              onTab={(tab) => setDetails({ id: solo, tab })}
              onVariant={() => variant(solo)}
              onOpen={() => openDepth(solo)}
              onDraw={() => drawFrom(solo)}
              also={picks[solo] ?? []}
              setAlso={(also) => setPicks((p) => ({ ...p, [solo]: also }))}
              onModels={(others) => void runModels(solo, others)}
            />
          </div>
        )}
        {/* Above the pictures, so the end of a line on a picture's edge can be picked up rather than the picture. */}
        {!openNode && (
          <svg className="edges ends" width="1" height="1" aria-hidden="true">
            {edges.map(({ id, b, role, real }) =>
              real && link?.rewire !== id ? (
                <circle
                  key={id}
                  className="end"
                  data-edge-end={id}
                  style={{ '--hue': roleHue[role] } as React.CSSProperties}
                  cx={edgeEnd(b, role).x}
                  cy={edgeEnd(b, role).y}
                />
              ) : null,
            )}
          </svg>
        )}
        {editing && byId.get(editing.node) && (
          <EditTool
            store={store}
            id={editing.node}
            step={editing.step}
            rect={byId.get(editing.node)!.rect}
            frame={byId.get(editing.node)!.frame}
          />
        )}
        {gesture?.kind === 'move' && <Guides guides={gesture.guides} />}
        {!gesture && !openNode && !draft && multiple.length >= 2 && multipleBox && (
          <div
            className="bar-anchor"
            style={
              {
                transform: `translate(${multipleBox.x}px, ${multipleBox.y + multipleBox.h}px) scale(var(--inv))`,
                '--w': '0px',
              } as React.CSSProperties
            }
          >
            <SelectionBar store={store} items={multiple} onGroup={groupSelected} onCompare={compareSelected} />
          </div>
        )}
        {!gesture && !openNode && !draft && soloFrameItem && (
          <div
            className="bar-anchor"
            style={
              {
                transform: `translate(${soloFrameItem.box.x}px, ${soloFrameItem.box.y + soloFrameItem.box.h}px) scale(var(--inv))`,
                '--w': '0px',
              } as React.CSSProperties
            }
          >
            <FrameBar store={store} id={soloFrameItem.node.id} f={soloFrameItem.f} members={membersOfFrame(soloFrameItem.node.id)} />
          </div>
        )}
      </div>
      {showMinimap && items.length > 0 && !openNode && (
        <Minimap view={view} pictures={mapPictures} frames={mapFrames} selected={mapSelected} />
      )}
      {editing && (
        <EditBar
          store={store}
          id={editing.node}
          step={editing.step}
          onStep={(step) => setEditing((e) => (e ? { ...e, step } : e))}
          onExit={exitEdit}
        />
      )}
      {comparing && (
        <CompareView
          store={store}
          ids={comparing}
          viewport={view.viewport}
          from={(id) => {
            const r = rectOf(id)
            if (!r) return null
            const at = toScreen(view.camera, r)
            return { x: at.x, y: at.y, w: r.w * view.camera.z, h: r.h * view.camera.z }
          }}
          onClose={() => setComparing(null)}
        />
      )}
      {marquee && <div className="marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />}
      {openItem &&
        worldRef.current &&
        pulled.map((flight) => (
          <CardFlight
            key={flight.layer}
            store={store}
            id={openItem.node.id}
            flight={flight}
            rect={openItem.rect}
            run={runs.get(openItem.node.id)}
            freshness={freshness(doc, openItem.node.id)}
            world={worldRef.current as HTMLElement}
            worldMatrix={() => new DOMMatrix(worldNow(openItem.rect))}
            centre={() =>
              cardCentre(view.camera, view.viewport, openItem.rect, flight.layer, view.open?.layer ?? flight.layer, LAYERS.length)
            }
            viewport={view.viewport}
            onBack={() => back(flight.layer)}
          />
        ))}
      {onboarding && !draft && (
        <Onboarding
          store={store}
          onDone={() => setOnboarding(false)}
          onFirstPicture={() => {
            setSelection(NOTHING)
            const recipe = { ...act.newRecipe(store), prompt: FIRST_PROMPT }
            setDraft({ at: toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 - 40 }), recipe, inputs: [] })
          }}
        />
      )}
      {items.length === 0 && !draft && !onboarding && (
        <div className="empty">
          <p>双击任意处，新建一张图</p>
          <p className="hint">或者把图片拖进来、粘贴进来</p>
        </div>
      )}
    </div>
  )
}

/** The lines that show what a dragged picture lined up with, a hairline at any zoom. */
function Guides({ guides }: { guides: Guide[] }) {
  return (
    <svg className="guides" width="1" height="1" aria-hidden="true">
      {guides.map((g) =>
        g.axis === 'x' ? (
          <line key={`x${g.at}`} x1={g.at} x2={g.at} y1={g.from} y2={g.to} />
        ) : (
          <line key={`y${g.at}`} y1={g.at} y2={g.at} x1={g.from} x2={g.to} />
        ),
      )}
    </svg>
  )
}
