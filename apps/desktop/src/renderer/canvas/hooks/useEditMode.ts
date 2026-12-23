import { FRAME } from '@picreation/kernel/shared/frame'
import {
  canMake,
  currentResult,
  fitChange,
  inputEdges,
  isVideo,
  modelInputs,
  ownRecipe,
  placeOf,
  PROMPT,
  promptSource,
  readImage,
  runnableModels,
  shownResult,
  wordedRecipe,
} from '@picreation/kernel/shared/image'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { chain, failedStep } from '@picreation/kernel/shared/steps'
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
import { isNarrow, isSheet } from '../../narrow'
import { holds, useStore, type Store } from '../../store'
import { fitInto, toScreen, type Camera, type Rect, type Viewport } from '../camera'
import { snippetDifference } from '../differences'
import {
  applyStep,
  editable,
  editShown,
  insertStep,
  masking,
  moveStep,
  needsHere,
  newStep,
  padOf,
  railBlocker,
  stepForTool,
  stepTool,
  taskBlocker,
  type StepKinds,
} from '../EditLayer'
import { needOf } from '../FirstUse'
import {
  besides,
  bounds,
  cardFootprint,
  cardRoom,
  clearOf,
  freeOf,
  inspectorRest,
  pictureFootprint,
  TOOLBAR_EDGE,
  writable,
} from '../geometry'
import type { NodeActions } from '../ImageNode'
import { chooseMaskMode, useMaskTool } from '../MaskTool'
import { OBJECT_TASK, OBJECT_TASKS, taskPlatform } from '../objectPlace'
import type { Picture } from '../layers/NodesLayer'
import { frameFootprint } from '../lod'
import type { View } from '../view'
import type { DraftState } from './useDraft'

/** What of a card is brought into sight when it is selected: all it draws, its ports hanging out of its edges too. */
const CARD_PARTS = '.card2d-title, .card2d-stack, .card2d-box, .port2d, .card2d-out'

/** Room, in px, the editing layer keeps for its timeline below the picture and the step's settings beside it. */
const EDIT_BOTTOM = 150
const EDIT_SIDE = 380
/** How long, in ms, the camera takes to flatten a picture's focus view to edit it, and to go back. */
const FLATTEN_MS = 420
/**
 * Room, in px, a selected card is brought within: right of the tool rail, below the room its selection toolbar takes
 * above it, and off the window's other edges; and how far it stays from the inspector.
 */
const CARD_ROOM = { left: 72, top: 60, right: 24, bottom: 64 }
const INSPECTOR_GAP = 16

/**
 * The room a card is brought within on canvas `root`, and the inspector it stays clear of where it rests, not where its
 * slide in has it now: offsets leave its animation out. The minimap holds the bottom-right corner: the room ends above
 * it. A narrow window's inspector, folded or not, is a sheet along the bottom (canvas2d.css), and the room ends above it.
 * A new picture's card has no inspector, but once made it is the picture selected, which has one unless it is folded
 * (`coming`): the card keeps clear of where that will rest, so the camera does not move again as it is made.
 */
function restingRoom(root: HTMLElement, view: View, coming = false): { room: Rect; cover: Rect | null; sheet: boolean } {
  const panel = root.querySelector<HTMLElement>(':scope > :is(.inspector, .inspector-tab)')
  const measured = panel && { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight }
  const cover = measured ?? (coming ? inspectorRest(view.viewport) : null)
  const floor = Math.max(CARD_ROOM.bottom, view.insets.bottomRight.h + 12)
  const sheet = isSheet() && cover !== null
  return { room: cardRoom(view.viewport, CARD_ROOM, floor, sheet && cover ? cover.y - INSPECTOR_GAP : null), cover, sheet }
}

/** Whether camera `a` stands at `b`, where a glide lands but for rounding. */
const standsAt = (a: Camera, b: Camera): boolean => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.z - b.z) < 1e-6

/**
 * Where the edited picture fits on screen: under the header and centred, with the room the step's settings take on the right kept on the left
 * too, so the picture never moves when a step is chosen and stays the middle of the window.
 */
const editArea = ({ w, h }: Viewport): Rect => ({ x: EDIT_SIDE, y: 56, w: w - 2 * EDIT_SIDE, h: h - EDIT_BOTTOM - 88 })

/**
 * Where the edited picture fits with a border being added round it while the inspector is open beside it: the middle of
 * the room between the tool rail and the inspector, as the border may reach where the picture alone would not, and
 * would come up against the inspector while the room on the left stood empty.
 */
const besideArea = (viewport: Viewport): Rect => {
  const { y, h } = editArea(viewport)
  return { x: TOOLBAR_EDGE.left, y, w: viewport.w - EDIT_SIDE - TOOLBAR_EDGE.left, h }
}

/**
 * What the edited picture `node` is framed for: the border kept around it, in its pixels, its height on the canvas, and
 * whether it is framed beside the open inspector (`besideArea`).
 */
const framing = (node: string, border: object | null, h: number | null, beside = false): string => JSON.stringify([node, border, h, beside])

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
  /** Where node `id`, a picture, another card or a frame, rests on the canvas; null when it is not drawn. */
  restOf(id: string): Rect | null
  /** The one selected picture, if what is selected is one picture. */
  solo: string | null
  /** The one selected frame, if what is selected is one frame. */
  frame: string | null
  /** The one selected card that is no picture, as a text, if what is selected is one such card. */
  card: string | null
  /** Where the new picture being written will be, while one is. */
  ghost: Rect | null
  /** That picture, for handlers that run before React renders again. */
  draftRef: DraftState['draftRef']
  /** No press is going on. */
  still: boolean
  setSelection(ids: ReadonlySet<string>): void
  startDraft: DraftState['startDraft']
  /** The edit steps plugins contribute. */
  steps: StepKinds
}

/** What a picture can be asked to do from its card and its bar: run, vary, open its depth, be edited or drawn from. */
export function useEditMode(m: EditMode) {
  const {
    store,
    view,
    state,
    rootRef,
    itemsRef,
    items,
    byId,
    restOf,
    solo,
    frame: soloFrame,
    card,
    ghost,
    draftRef,
    still,
    setSelection,
    startDraft,
    steps,
  } = m
  const { editing, editingRef, setEditing } = state

  const actions: NodeActions = useMemo(
    () => ({
      run: (id) => void act.run(store, [id]),
      cancel: (id) => act.stopRun(store, id),
      fix: (id, index) => void act.applyFix(id, index),
    }),
    [store],
  )
  const variant = useCallback(
    (id: string) => void act.createVariant(store, id).then((created) => created && setSelection(new Set([created]))),
    [store, setSelection],
  )
  /**
   * Looks into picture `id`; its settings are the inspector's. A phone's screen has no room for a focus view, so there
   * it is only selected, its settings in the inspector's sheet.
   */
  const openDepth = useCallback(
    (id: string) => {
      setSelection(new Set([id]))
      if (!isNarrow()) view.openFocus(id)
    },
    [view, setSelection],
  )
  /**
   * What the camera last framed the edited picture for (`framing`): its node, the border kept around it and its height.
   * Entering the editor frames the picture as it is about to show, so only a later change of these moves the camera.
   */
  const framed = useRef<string | null>(null)
  /**
   * Pushes the camera into picture `id` until it fills the window above the timeline, and opens its timeline at `step`;
   * nothing for one no step can edit, which it returns false for. From the picture's focus view the camera goes straight
   * there, as the focus view flattens into the editor.
   */
  const enterEdit = useCallback(
    (id: string, asked: string | null = null) => {
      const item = itemsRef.current.get(id)
      if (!item || !editable(item.p, steps)) return false
      // Asked for no step, as by E or 编辑, it opens on the step the picture's last run failed on, as that failure's
      // own 编辑 does: that step is what there is to fix.
      const links = chain(currentResult(item.p)?.asset ?? null, item.p.steps, item.p.outputs)
      const step = asked ?? failedStep(links, store.state.runs.get(id))?.step ?? null
      // The picture as the editor shows it at `step`, whose shape its steps may have changed. With no tool in hand it
      // shows no tool's input, which is all the step checks decide, so none are read.
      const shown = editShown(item.p, { step, held: false, inHand: false }, steps, new Map(), item.rect)?.rect ?? item.rect
      const target = fitInto(shown, editArea(view.viewport))
      // A step chosen along with this, as the add panel's new step is, reshapes the picture before the framing below
      // first looks: it sees the change and frames the picture again, where it had taken that shape for the one framed.
      framed.current = framing(id, null, shown.h)
      const focused = view.open?.node === id
      setSelection(new Set([id]))
      // The camera behind the focus view is the canvas's as it was before; that is where leaving both goes back to.
      setEditing({ node: id, step, held: false, back: view.open?.back ?? view.camera, focused })
      if (focused) {
        // Fully open, the focus view shows the same whatever the camera behind it is, so that one moves there unseen and
        // the focus view closes onto it.
        view.setCamera(target)
        view.closeDepth(FLATTEN_MS, target)
      } else view.glide(target, FLATTEN_MS)
      return true
    },
    [view, itemsRef, setSelection, setEditing, steps, store],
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
    view.openFocus(e.node, FLATTEN_MS, e.back)
  }, [view, editingRef, setEditing])
  /** Shows the edited picture as it is after `step` of its timeline; null for the latest. */
  const chooseStep = useCallback((step: string | null) => setEditing((e) => (e ? { ...e, step, held: false } : e)), [setEditing])
  /** Holds the chosen step's other side up to compare (hold to compare), or lets it go. */
  const holdCompare = useCallback((held: boolean) => setEditing((e) => (e && e.held !== held ? { ...e, held } : e)), [setEditing])
  /** Chooses the card before (-1) or after (1) the chosen one on the timeline, the picture as made first; none past its ends. */
  const chooseStepBy = useCallback(
    (by: -1 | 1) => {
      const e = editingRef.current
      const p = e && readImage(store.state.doc.nodes[e.node])
      if (!p) return
      const cards = [null, ...p.steps.map((s) => s.id)]
      const next = cards[cards.indexOf(e.step) + by]
      if (next !== undefined) chooseStep(next)
    },
    [store, editingRef, chooseStep],
  )
  /** Runs the edited picture's steps up to the chosen one, as Enter asks: what its 运行到这一步 does. */
  const applyChosen = useCallback(() => {
    const e = editingRef.current
    if (e?.step) void applyStep(store, e.node, e.step).catch(act.failed)
  }, [store, editingRef])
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

  // An edit tool of the tool rail chooses the step its tool works on, adding one where the picture has none, takes the
  // tool up, and a way to draw a mask is also the mask tool's mode. Several kinds of step could be added for it: the
  // rail offers them, and the one picked comes back here. A tool's key asks as its button does, so it is refused where
  // the button is disabled; only the mask tool's own 选择对象 says why, as the mask tool's footer is there to show it.
  const asked = useStore(store, (s) => s.pickTool)
  useEffect(() => {
    if (!asked) return
    store.set({ pickTool: null, offerTool: null })
    const e = editingRef.current
    const p = e && readImage(store.state.doc.nodes[e.node])
    if (!e || !p) return
    const { backend } = store.state
    const mayInstall = holds(store.state, 'admin')
    const blocked = asked.kind === undefined && railBlocker(p, asked.tool, steps, backend, mayInstall)
    if (blocked) {
      if (asked.tool === 'object' && masking(p, e.step, steps)) chooseMaskMode('object', blocked)
      return
    }
    const to = stepForTool(p, e.step, asked.tool, steps, backend, mayInstall, asked.kind)
    if (!to) return
    if ('offer' in to) {
      store.set({ offerTool: asked.tool })
      return
    }
    if ('add' in to) {
      const created = newStep(to.add, store.state)
      void act.setSteps(store, e.node, insertStep(p.steps, e.step, created))
      chooseStep(created.id)
    } else chooseStep(to.choose)
    if (asked.tool === 'brush' || asked.tool === 'lasso' || asked.tool === 'object') {
      chooseMaskMode(asked.tool, asked.tool === 'object' ? taskBlocker('segment', backend, mayInstall) : undefined)
    }
    store.set({ tool: 'edit' })
  }, [asked, store, editingRef, steps, chooseStep])

  // Choosing a step whose tool works on the picture, or adding one, takes its tool up, and one with none puts it down;
  // running the steps puts it down, so what they make shows, unmasked. Leaving the editor leaves the select tool, as
  // an edit tool means nothing there.
  // A step just added is chosen before the document has it: its tool is not known yet (undefined) and stays in hand.
  const chosenTool = useStore(store, (s) => {
    const p = editing && readImage(s.doc.nodes[editing.node])
    if (!editing || !p || editing.step === null) return null
    return p.steps.some((x) => x.id === editing.step) ? stepTool(p, editing.step, steps) : undefined
  })
  useEffect(() => {
    if (chosenTool) store.set({ tool: 'edit' })
    else if (chosenTool === null && store.state.tool === 'edit') store.set({ tool: 'select' })
  }, [store, editing?.node, editing?.step, chosenTool])
  const running = useStore(store, (s) => {
    const run = editing && s.runs.get(editing.node)
    return run?.state === 'running' || run?.state === 'queued'
  })
  const editingNow = editing !== null
  useEffect(() => {
    if ((running || !editingNow) && store.state.tool === 'edit') store.set({ tool: 'select' })
  }, [store, running, editingNow])

  // What the chosen step, or 选择对象 in hand, still needs is told in the step's panel (FirstUse.tsx): one
  // folded away opens for it, and stays as the person then leaves it.
  const { mode } = useMaskTool()
  const lacking = useStore(store, (s) => {
    const step = editing && readImage(s.doc.nodes[editing.node])?.steps.find((x) => x.id === editing.step)
    if (!step) return false
    const selecting = mode === 'object' && s.tool === 'edit' && chosenTool === 'mask'
    const ownSelects = selecting && !taskPlatform(s, OBJECT_TASK)?.chosen
    const needs = [needsHere(steps.get(step.kind), step, s.backend), ownSelects ? OBJECT_TASKS : []].map((t) => needOf(s, t))
    return needs.some((n) => n && (!n.setup || n.setup.state === 'missing'))
  })
  useEffect(() => {
    if (lacking) store.set({ inspectorFolded: false })
  }, [store, lacking, editing?.step])

  // While a step that extends the picture's edges is chosen with its tool in hand, the picture shows its input and the
  // camera keeps the new border around it in sight: it glides back as the border grows, and in again when the step is
  // left or its tool put down, when the picture shows the result, which has the border in it. A picture shown at another
  // shape, as a crop's result is, is framed again, so it stays in the middle. Entering edit mode frames the picture itself
  // (enterEdit), so only a later change moves the camera; held up to compare, the picture flicks to its other side in
  // place, so the camera stays.
  const inHand = useStore(store, (s) => s.tool === 'edit')
  const unfolded = useStore(store, (s) => !s.inspectorFolded)
  useEffect(() => {
    if (editing?.held) return
    const item = editing ? byId.get(editing.node) : undefined
    const pad = editing && item && inHand ? padOf(item.p, editing.step, steps) : null
    const border = pad && Object.values(pad).some((v) => v > 0) ? pad : null
    const beside = border !== null && unfolded
    const key = editing ? framing(editing.node, border, item?.rect.h ?? null, beside) : null
    const last = framed.current
    framed.current = key
    if (key === null || last === null || last === key || !item?.frame) return
    // The border is in the picture's pixels, the camera fits world units.
    const k = item.rect.w / item.frame.width
    const around = border && { left: border.left * k, top: border.top * k, right: border.right * k, bottom: border.bottom * k }
    const target = fitInto(item.rect, (beside ? besideArea : editArea)(view.viewport), around ?? undefined)
    // Still flattening out of the focus view, the camera goes on flattening onto the new framing: a glide would end
    // that flatten half way, leaving the focus view open over the editor.
    if (view.open) view.closeDepth(FLATTEN_MS, target)
    else view.glide(target, 420)
  }, [editing, byId, steps, view, inHand, unfolded])

  /** Makes a draft only with the explicitly selected, runnable model and its selected run location. */
  const startFrom = useCallback(
    (id: string, output: 'image' | 'video', role: 'reference' | 'first'): boolean => {
      const item = byId.get(id)
      if (!item || isVideo(item.p) || !shownResult(item.p)) return false
      const { doc, backend, settings } = store.state
      const model = runnableModels(backend).find(
        (m) =>
          m.id === settings.model &&
          placeOf(backend, m.id) === m.backend &&
          canMake(backend, m.id, output) &&
          modelInputs(backend, m.id, output).images.some((input) => input.role === role),
      )?.id
      if (!model) return false
      const fitted = fitChange(act.newRecipe(store), { model, output }, backend)
      const recipe = output === 'video' ? shotRecipe(doc, item.p.shotId, fitted, backend) : fitted
      const size = { w: act.NODE_SIZE, h: (act.NODE_SIZE * recipe.height) / recipe.width }
      const at = besides(
        item.rect,
        size,
        items.map((i) => i.rect),
      )
      const middle = { x: at.x + size.w / 2, y: at.y + size.h / 2 }
      startDraft(middle, [{ from: id, role }], recipe, output === 'video' ? { moves: id } : undefined)
      return true
    },
    [byId, items, store, startDraft],
  )

  /** A new image draft beside `id`, with `id` as its reference. */
  const drawFrom = useCallback((id: string) => startFrom(id, 'image', 'reference'), [startFrom])

  /** A video draft with `id` as its first frame; selection never changes model or run location. */
  const imageToVideo = useCallback((id: string) => startFrom(id, 'video', 'first'), [startFrom])

  /**
   * A new picture beside `id` with the settings of its result `result`, by default the one it shows (做同款): the recipe
   * that result was made with and the inputs it was made from that are still on the canvas. A result not made here, as
   * an imported picture's, gives the picture's own recipe and inputs. A text that feeds the picture feeds the new one,
   * joined as it joins the picture's own prompt, which the new one takes as the picture takes it back (`ownRecipe`), so
   * the text's words are not in it twice; unless the line no longer makes that result (`snippetDifference`), as it was
   * made before the line or with other words or another join: the new one then takes the prompt the result was made
   * with, and no line, so it makes another like it. It is of no shot, so the words of a shot the picture follows are its
   * own.
   */
  const sameAs = useCallback(
    (id: string, result?: number) => {
      const item = byId.get(id)
      if (!item?.p.recipe) return
      const { doc } = store.state
      const made = item.p.results[result ?? item.p.current]?.made
      const source = promptSource(doc, id)
      const text = source && !(made && snippetDifference(doc, id, made)) ? source : undefined
      const recipe = made && !text ? made.recipe : wordedRecipe(doc, id, made ? ownRecipe(doc, id, made) : item.p.recipe)
      const pictures = made
        ? made.inputs.flatMap((i) => (doc.nodes[i.node] ? [{ from: i.node, role: i.role }] : []))
        : inputEdges(doc, id).map(({ edge, role }) => ({ from: edge.from.node, role }))
      const inputs: act.Draft['inputs'] = text ? [...pictures, { from: text.edge.from.node, role: PROMPT }] : pictures
      const size = { w: act.NODE_SIZE, h: (act.NODE_SIZE * recipe.height) / recipe.width }
      const at = besides(
        item.rect,
        size,
        items.map((i) => i.rect),
      )
      // A line drawn before lines chose stays one.
      const join = text ? (text.mode ?? null) : undefined
      startDraft({ x: at.x + size.w / 2, y: at.y + size.h / 2 }, inputs, recipe, undefined, undefined, join)
    },
    [byId, items, store, startDraft],
  )

  // A card selected or drafted partly off screen, or under the inspector, brings the camera along the least way until all of it, its run
  // button and the ports hanging outside its edges too, is in sight and clear of the inspector (`clearOf`). A drafted card also comes to a zoom it can be written at (`writable`).
  // A frame selected comes the same way, its name too, out from under the inspector and the minimap that steps left of
  // it, as long as it fits in the room: a larger one is the person's to pan round, and is left where it is.
  // Only once per selection, and again once the card takes another shape, as a 9:16 picked for it makes it taller: later
  // pans are the user's, but a card that grew past the window's edge did so at their pick; and again once the inspector
  // is unfolded over it, which is the person's pick too. With motion reduced the camera cuts there (`glide`).
  // A card already brought is not brought again as the canvas opens anew (`View.brought`), which it does where the person
  // left it, unless the window was made smaller meanwhile, where the inspector may stand over it. That card, or one
  // selected for the shot another page was at, is in sight from the first frame, not flown to.
  const opening = useRef(true)
  // The draft's rect is a new object on every render: keyed on it, each render would cancel the frame the card is
  // measured in, and a canvas rendering every frame would never bring the card into sight. Its size is what is kept,
  // as last seen on the canvas: the editor and a focus view frame the picture themselves, whatever shape it takes there.
  const drafting = ghost !== null
  // A text just added to write in is written in as a new picture's card is, so it comes near enough to read too. Kept
  // while it is selected: the card lets go of `writeText` as its field takes the keys, before the camera has measured it.
  // A text is a card, not a picture: one selected alone is brought as a selected picture is.
  const one = solo ?? card
  const writeText = useStore(store, (s) => s.writeText)
  const newText = useRef<string | null>(null)
  if (one !== null && writeText === one) newText.current = one
  else if (one !== newText.current) newText.current = null
  const shaped = drafting ? ghost : solo ? byId.get(solo)?.rect : card ? restOf(card) : undefined
  // Where the camera was before it came to the draft, and where that took it: leaving the draft goes back there, as
  // leaving a focus view does, unless the person has moved it since, which makes the view theirs.
  const draftMove = useRef<{ back: Camera; to: Camera } | null>(null)
  if (!drafting) draftMove.current = null
  const seenShape = useRef('')
  if (!editing && !view.open) seenShape.current = shaped ? `${shaped.w}×${shaped.h}` : ''
  const shape = seenShape.current
  useLayoutEffect(() => {
    const key = drafting ? `draft ${shape}` : one ? `${one} ${shape} ${unfolded}` : soloFrame && `frame ${soloFrame} ${unfolded}`
    const canvas = rootRef.current
    // Until the canvas has been drawn, the view still has the size it was left at (`useCameraBinding`).
    const smaller = canvas !== null && (canvas.clientWidth < view.viewport.w || canvas.clientHeight < view.viewport.h)
    if (key === null || (opening.current && smaller)) view.brought = null
    if (view.brought === key) {
      opening.current = false
      return
    }
    // The camera waits for the press that selected the card to end, so a card being dragged is not moved.
    if (!still) return
    // Measured a frame later, once the inspector the selection opens has laid out, and once a glide of the camera, as
    // back out of the editor, has arrived: measured on the way, the card would be brought from where it passes. A card
    // not drawn yet, as a picture just made, is looked for again as the pictures change.
    let frame = 0
    const measure = () => {
      if (view.heading !== view.camera) {
        frame = requestAnimationFrame(measure)
        return
      }
      const root = rootRef.current
      const framed = !drafting && !one && soloFrame !== null
      const el = root?.querySelector(
        drafting ? '.draft-card' : framed ? `[data-frame="${CSS.escape(soloFrame ?? '')}"]` : `[data-node="${CSS.escape(one ?? '')}"]`,
      )
      const drawn = framed && el ? [el, ...el.querySelectorAll('.frame-name')] : [...(el?.querySelectorAll(CARD_PARTS) ?? [])]
      const parts = drawn.map((e) => e.getBoundingClientRect())
      if (!root || !parts.length) return
      view.brought = key
      const opens = opening.current
      opening.current = false
      const at = root.getBoundingClientRect()
      const left = Math.min(...parts.map((r) => r.left))
      const top = Math.min(...parts.map((r) => r.top))
      const shown = {
        x: left - at.left,
        y: top - at.top,
        w: Math.max(...parts.map((r) => r.right)) - left,
        h: Math.max(...parts.map((r) => r.bottom)) - top,
      }
      const { room, cover, sheet } = restingRoom(root, view, drafting && !store.state.inspectorFolded)
      const cam = view.camera
      // A new picture's card, or a new text, is written in, so it also comes near enough to read; a selected one keeps
      // the zoom it has, except in a narrow window, where one too big for the room above the sheet shrinks to fit it.
      const writing = drafting || (one !== null && newText.current === one)
      if (framed && (shown.w > room.w || shown.h > room.h)) return
      const move = clearOf(shown, room, cover, INSPECTOR_GAP)
      const next =
        writing || sheet
          ? writable(shown, cam, room, cover, INSPECTOR_GAP, writing ? 1 : 0)
          : { ...cam, x: cam.x + move.x, y: cam.y + move.y }
      if (next.x === cam.x && next.y === cam.y && next.z === cam.z) return
      if (drafting) {
        // A draft grown past the window's edge is come to again: the camera still goes back to where it was before the
        // first time, or to where the person has moved it since.
        const came = draftMove.current
        draftMove.current = { back: came && standsAt(cam, came.to) ? came.back : cam, to: next }
      }
      if (opens) view.setCamera(next)
      else view.glide(next, 240)
    }
    frame = requestAnimationFrame(measure)
    return () => cancelAnimationFrame(frame)
  }, [one, soloFrame, drafting, shape, unfolded, byId, still, view, rootRef, store])
  /**
   * Leaves the draft with `leave`, and takes the camera back to where it came to the draft from, if it stands there still
   * and no other draft was begun while the kernel kept that one.
   */
  const backFromDraft = async (leave: () => unknown): Promise<void> => {
    const came = draftMove.current
    await leave()
    if (came && !draftRef.current && standsAt(view.heading, came.to)) view.glide(came.back, 240)
  }

  // What a turn of the agent made, which its prompt line asks to see as the turn ends: all of it, titles, prompts, control
  // rows and ports included, as the kernel placed it, comes where a selected card is brought, clear of the inspector
  // beside it and of the receipt and the line (`clear`, on the page), zoomed out as far as it needs to fit, and the camera does not move when it is in sight.
  const sightAsked = useStore(store, (s) => s.bringIntoSight)
  useEffect(() => {
    if (!sightAsked) return
    store.set({ bringIntoSight: null })
    const root = rootRef.current
    // A text, another card or a frame added out of sight comes the same way, with what it draws round it.
    const box = bounds(
      sightAsked.ids.flatMap((id) => {
        const picture = byId.get(id)
        const rest = picture?.rect ?? restOf(id)
        if (!rest) return []
        if (picture) return [pictureFootprint(rest)]
        return [store.state.doc.nodes[id]?.type === FRAME ? frameFootprint(rest) : cardFootprint(rest)]
      }),
    )
    if (!root || !box) return
    const { room, cover, sheet } = restingRoom(root, view)
    const beside = cover && !sheet ? { ...room, w: Math.min(room.w, cover.x - INSPECTOR_GAP - room.x) } : room
    const at = root.getBoundingClientRect()
    const { clear } = sightAsked
    const cam = view.camera
    const shown = { ...toScreen(cam, box), w: box.w * cam.z, h: box.h * cam.z }
    // Fitted into the largest part of the room clear of the receipt and the line, not only moved off them: with their
    // control rows, the cards may not fit above them at the zoom they have in a short window. A receipt and line that
    // leave no such part are kept off only as far as the room allows.
    const g = INSPECTOR_GAP
    const line = clear && { x: clear.x - at.left, y: clear.y - at.top, w: clear.w, h: clear.h }
    const free = line && freeOf(beside, [{ x: line.x - g, y: line.y - g, w: line.w + 2 * g, h: line.h + 2 * g }])
    const next = free && free.w > 0 && free.h > 0 ? writable(shown, cam, free, null, g, 0) : writable(shown, cam, beside, line, g, 0)
    if (next.x !== cam.x || next.y !== cam.y || next.z !== cam.z) view.glide(next, 360)
  }, [sightAsked, store, rootRef, byId, restOf, view])

  return {
    actions,
    variant,
    openDepth,
    enterEdit,
    canEdit,
    exitEdit,
    chooseStep,
    chooseStepBy,
    applyChosen,
    holdCompare,
    moveChosen,
    drawFrom,
    imageToVideo,
    sameAs,
    backFromDraft,
  }
}
