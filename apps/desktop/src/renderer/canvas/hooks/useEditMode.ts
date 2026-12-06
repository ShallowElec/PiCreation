import { readImage } from '@picreation/kernel/shared/image'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import * as act from '../../actions'
import { api } from '../../bridge'
import { motionOff } from '../../motion'
import { isNarrow } from '../../narrow'
import { useStore, type Store } from '../../store'
import { centreIn, fitInto, type Camera, type Rect, type Viewport } from '../camera'
import { editable, moveStep, newStep, padOf, railTool, stepForTool, taskBlocker, type StepKinds } from '../EditLayer'
import { besides } from '../geometry'
import type { NodeActions } from '../ImageNode'
import { chooseMaskMode } from '../MaskTool'
import type { Picture } from '../layers/NodesLayer'
import { FOCUS_SWING, swingOver, type Swing } from '../flight'
import type { View } from '../view'
import type { DraftState } from './useDraft'

/** Room, in px, the editing layer keeps for its timeline below the picture and the step's settings beside it. */
const EDIT_BOTTOM = 150
const EDIT_SIDE = 380
/** How long, in ms, the 2D canvas's camera takes to flatten a picture's focus view to edit it, and to go back. */
const FLATTEN_MS = 420
/** Room, in px, kept around a picture brought above the docked bar on a phone, and the least room worth bringing it to. */
const NARROW_MARGIN = 16
const NARROW_ROOM = 96

/**
 * Where the edited picture fits on screen: centred, with the room the step's settings take on the right kept on the left
 * too, so the picture never moves when a step is chosen and stays the middle of the window.
 */
const editArea = ({ w, h }: Viewport): Rect => ({ x: EDIT_SIDE, y: 40, w: w - 2 * EDIT_SIDE, h: h - EDIT_BOTTOM - 72 })

/**
 * How the 2D canvas's camera swings into a focus view: it flies and tilts, or, with the 3D view off or motion reduced
 * (which keep the view flat, FocusScene.tsx), only flies.
 */
const focusSwing = (store: Store): Swing =>
  store.state.preferences.depthView && !motionOff() ? FOCUS_SWING : { fly: FOCUS_SWING.fly, tilt: 0 }

/**
 * The picture being edited on its own (the third layer), the step chosen on its timeline, whether its other side is held
 * up to compare, and where the camera was before it pushed in, to go back to.
 */
interface Editing {
  node: string
  step: string | null
  held: boolean
  back: Camera
  /** It was opened from the picture's focus view, which leaving it goes back to. */
  focused?: boolean
}

interface EditingState {
  editing: Editing | null
  /** The same, for handlers that run before React renders again. */
  editingRef: RefObject<Editing | null>
  setEditing: Dispatch<SetStateAction<Editing | null>>
}

/**
 * The picture being edited. Kept apart from the verbs that open it, since what the canvas draws depends on it, and the
 * verbs in turn on what is drawn.
 */
export function useEditing(): EditingState {
  const [editing, setEditing] = useState<Editing | null>(null)
  const editingRef = useRef(editing)
  editingRef.current = editing
  return { editing, editingRef, setEditing }
}

interface EditMode {
  store: Store
  view: View
  state: EditingState
  rootRef: RefObject<HTMLDivElement | null>
  /** The pictures as last rendered, for handlers that run before React renders again. */
  itemsRef: RefObject<ReadonlyMap<string, Picture>>
  items: readonly Picture[]
  byId: ReadonlyMap<string, Picture>
  /** The one selected picture, if what is selected is one picture. */
  solo: string | null
  /** Where the new picture being written will be, while one is. */
  ghost: Rect | null
  /** No press is going on. */
  still: boolean
  setSelection(ids: ReadonlySet<string>): void
  startDraft: DraftState['startDraft']
  /** The edit steps plugins contribute. */
  steps: StepKinds
}

/** What a picture can be asked to do from its card and its bar: run, vary, open its depth, be edited or drawn from. */
export function useEditMode(m: EditMode) {
  const { store, view, state, rootRef, itemsRef, items, byId, solo, ghost, still, setSelection, startDraft, steps } = m
  const { editing, editingRef, setEditing } = state

  const actions: NodeActions = useMemo(
    () => ({
      run: (id) => void act.run(store, [id]),
      cancel: (id) => void api.cancel(id),
      fix: (id, index) => void act.applyFix(id, index),
    }),
    [store],
  )
  const variant = useCallback(
    (id: string) => void act.createVariant(store, id).then((created) => created && setSelection(new Set([created]))),
    [store, setSelection],
  )
  /** With the 3D view off, the detail tab open in a picture's bar; it closes when another picture is selected. */
  const [details, setDetails] = useState<{ id: string; tab: number | null }>({ id: '', tab: null })
  const openDepth = useCallback(
    (id: string) => {
      const { preferences } = store.state
      // The 2D canvas looks into any picture, flat with the 3D view off; its settings are the inspector's.
      if (preferences.canvas2d && !isNarrow()) {
        setSelection(new Set([id]))
        view.openFocus(id, focusSwing(store))
        return
      }
      if (!readImage(store.state.doc.nodes[id])?.recipe) return
      // A phone's screen has no room for the stack beside its cards, so there the details are always the bar's tabs.
      if (preferences.depthView && !isNarrow()) view.openDepth(id, 1)
      else setDetails((d) => ({ id, tab: d.id === id ? (d.tab ?? 1) : 1 }))
    },
    [store, view, setSelection],
  )
  /**
   * Pushes the camera into picture `id` until it fills the window above the timeline, and opens its timeline at `step`;
   * nothing for one no step can edit, which it returns false for. From the picture's focus view the camera untilts on
   * its way there, as the focus view flattens into the editor.
   */
  const enterEdit = useCallback(
    (id: string, step: string | null = null) => {
      const item = itemsRef.current.get(id)
      if (!item || !editable(item.p, steps)) return false
      const target = fitInto(item.rect, editArea(view.viewport))
      const focused = view.open?.node === id
      setSelection(new Set([id]))
      // The camera behind the focus view is the canvas's as it was before; that is where leaving both goes back to.
      setEditing({ node: id, step, held: false, back: view.open?.back ?? view.camera, focused })
      if (focused) {
        // Fully open, the focus view shows the same whatever the flat camera is, so the camera moves there unseen and the
        // focus view closes onto it.
        view.setCamera(target)
        view.closeDepth(FLATTEN_MS, true, target)
      } else view.glide(target, FLATTEN_MS)
      return true
    },
    [view, itemsRef, setSelection, setEditing, steps],
  )
  /** Whether a step can edit picture `id`, so the bar offers what a double-click on it does. */
  const canEdit = useCallback(
    (id: string) => {
      const item = itemsRef.current.get(id)
      return !!item && editable(item.p, steps)
    },
    [itemsRef, steps],
  )
  const exitEdit = useCallback(() => {
    const e = editingRef.current
    if (!e) return
    setEditing(null)
    if (!e.focused) {
      view.glide(e.back, FLATTEN_MS)
      return
    }
    // Back into the focus view it came from, from where the camera is; leaving the focus view, even before it is fully
    // open, lands where the canvas was.
    view.openFocus(e.node, swingOver(focusSwing(store), FLATTEN_MS), e.back)
  }, [store, view, editingRef, setEditing])
  /** Shows the edited picture as it is after `step` of its timeline; null for the latest. */
  const chooseStep = useCallback((step: string | null) => setEditing((e) => (e ? { ...e, step, held: false } : e)), [setEditing])
  /** Holds the chosen step's other side up to compare (hold to compare), or lets it go. */
  const holdCompare = useCallback((held: boolean) => setEditing((e) => (e && e.held !== held ? { ...e, held } : e)), [setEditing])
  /** Moves the chosen step one place earlier (-1) or later (1) on the timeline. */
  const moveChosen = useCallback(
    (by: -1 | 1) => {
      const e = editingRef.current
      const p = e?.step ? readImage(store.state.doc.nodes[e.node]) : null
      const next = e?.step && p ? moveStep(p.steps, e.step, by) : null
      if (e && next) void act.setSteps(store, e.node, next)
    },
    [store, editingRef],
  )

  // An edit tool of the tool rail chooses the step its tool works on, adding one where the picture has none, and a way
  // to draw a mask is also the mask tool's mode.
  const asked = useStore(store, (s) => s.pickTool)
  useEffect(() => {
    if (!asked) return
    store.set({ pickTool: null })
    const e = editingRef.current
    const p = e && readImage(store.state.doc.nodes[e.node])
    const to = e && p && stepForTool(p, e.step, railTool[asked], steps, store.state.backend)
    if (!e || !p || !to) return
    if ('add' in to) {
      const created = newStep(to.add)
      void act.setSteps(store, e.node, [...p.steps, created])
      chooseStep(created.id)
    } else chooseStep(to.choose)
    if (asked === 'brush' || asked === 'lasso' || asked === 'object') {
      chooseMaskMode(asked, asked === 'object' ? taskBlocker('segment', store.state.backend) : undefined)
    }
  }, [asked, store, editingRef, steps, chooseStep])

  // While a step that extends the picture's edges is chosen, the camera keeps the picture and its new border in sight:
  // it glides back as the border grows, and in again when the step is left. Entering edit mode frames the picture
  // itself (enterEdit), so only a later change of border moves the camera.
  const framed = useRef<string | null>(null)
  useEffect(() => {
    const item = editing ? byId.get(editing.node) : undefined
    const pad = editing && item ? padOf(item.p, editing.step, steps) : null
    const border = pad && Object.values(pad).some((v) => v > 0) ? pad : null
    const key = editing ? JSON.stringify([editing.node, border]) : null
    const last = framed.current
    framed.current = key
    if (key === null || last === null || last === key || !item?.frame) return
    // The border is in the picture's pixels, the camera fits world units.
    const k = item.rect.w / item.frame.width
    const around = border && { left: border.left * k, top: border.top * k, right: border.right * k, bottom: border.bottom * k }
    view.glide(fitInto(item.rect, editArea(view.viewport), around ?? undefined), 420)
  }, [editing, byId, steps, view])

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
      startDraft({ x: at.x + size.w / 2, y: at.y + size.h / 2 }, [{ from: id, role: 'reference' }], recipe)
    },
    [byId, items, store, startDraft],
  )

  // A bar that opens partly off screen, or under the corner buttons, brings the camera along until it is all in sight.
  // Only once per opening, or per detail tab unfolded in it: the bar shows when the press that selected the picture
  // ends, and later pans are the user's. A bar taller than the window keeps its top in sight.
  const barChecked = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = ghost ? 'draft' : solo === null ? null : `${solo}:${details.id === solo ? details.tab : null}`
    if (key === null) barChecked.current = null
    if (barChecked.current === key) return
    // A docked bar shows during a press too; the camera waits for it to end, so a picture being dragged is not moved.
    if (!still) return
    // Measured a frame later: a bar first lays out below its picture and may then move above it, clear of the picture
    // under it (RecipeAnchor), which it has done by then.
    const frame = requestAnimationFrame(() => {
      const bar = rootRef.current?.querySelector('.bar')?.getBoundingClientRect()
      if (!bar) return
      barChecked.current = key
      const { w, h } = view.viewport
      if (isNarrow()) {
        // Docked at the bottom, the bar is always in sight and covers what is under it: what it belongs to comes to the
        // middle of the room above it instead. A bar that leaves almost no room, with a detail tab open on a short
        // screen, leaves the camera be: fitting the picture in a sliver would shrink it to a speck.
        const rect = ghost ?? (solo ? byId.get(solo)?.rect : undefined)
        const room = { x: NARROW_MARGIN, y: NARROW_MARGIN, w: w - 2 * NARROW_MARGIN, h: bar.top - 2 * NARROW_MARGIN }
        if (rect && room.h >= NARROW_ROOM) view.glide(centreIn(view.camera, rect, room), 240)
        return
      }
      const margin = { side: 24, bottom: 64 }
      const dx = Math.max(0, bar.right - (w - margin.side)) || Math.min(0, bar.left - margin.side)
      // The minimap holds the bottom-right corner: a bar that reaches over it stops above it.
      const corner = view.insets.bottomRight
      const floor = corner.w > 0 && bar.right - dx > w - corner.w ? h - corner.h - 12 : h - margin.bottom
      // A bar above its picture can start above the window, and comes down; one below can end under the floor, and goes
      // up, but no further than keeps its top in sight.
      const dy = Math.min(0, bar.top - margin.side) || Math.min(Math.max(0, bar.bottom - floor), Math.max(0, bar.top - margin.side))
      if (dx || dy) view.glide({ ...view.camera, x: view.camera.x - dx, y: view.camera.y - dy }, 240)
    })
    return () => cancelAnimationFrame(frame)
  }, [solo, ghost, byId, still, view, details, rootRef])

  return { actions, variant, details, setDetails, openDepth, enterEdit, canEdit, exitEdit, chooseStep, holdCompare, moveChosen, drawFrom }
}
