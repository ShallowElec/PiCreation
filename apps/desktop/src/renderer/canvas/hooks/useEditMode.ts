import { FRAME } from '@picreation/kernel/shared/frame'
import {
  canMake,
  initialSampling,
  startKeys,
  fitChange,
  inputEdges,
  isSettingNode,
  modelInputs,
  ownRecipe,
  placeOf,
  PROMPT,
  promptOf,
  promptSource,
  runnableModels,
  settingsFor,
  shotPrompt,
  shownResult,
  wordedRecipe,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { stepsOf } from '@picreation/kernel/shared/steps'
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
import { fixedSeed, type VariantOrder } from '../../actions/image'
import { isNarrow, isSheet } from '../../narrow'
import { goTo } from '../../pages'
import { usePanel } from '../../panels'
import { drafterOf, holds, NO_FOCUS, useStore, type PictureAsked, type Store } from '../../store'
import { toast } from '../../toast'
import { fit, fitInto, sameSight, toScreen, type Camera, type Rect } from '../camera'
import { snippetDifference } from '../differences'
import { availability, editable, padOf, type StepKinds } from '../EditLayer'
import { editArea, handOf, inUse, maskIn, opensOn, setOf, toolsOf, type Left, type Place } from '../editPage'
import { readable } from '../navigation'
import { besides, bounds, cardFootprint, cardRoom, clearOf, freeOf, inspectorRest, pictureFootprint, writable } from '../geometry'
import type { NodeActions } from '../ImageNode'
import { startOn } from '../objectPlace'
import { moveStep } from '../StateRow'
import { useEditPage } from './useEditPage'
import type { Picture } from '../layers/NodesLayer'
import { frameFootprint } from '../lod'
import { paramsOpen } from '../params'
import { useView, type View } from '../view'
import type { DraftState } from './useDraft'

/** What of a card is brought into sight when it is selected: all it draws, its ports hanging out of its edges too. */
const CARD_PARTS = '.card2d-title, .card2d-stack, .card2d-box, .port2d, .card2d-out'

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
  const panel = root.querySelector<HTMLElement>(':scope > .inspector')
  const measured = panel && { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight }
  const cover = view.insets.receipt ?? measured ?? (coming ? inspectorRest(view.viewport) : null)
  const floor = Math.max(CARD_ROOM.bottom, view.insets.bottomRight.h + 12)
  const sheet = isSheet() && cover !== null
  return { room: cardRoom(view.viewport, CARD_ROOM, floor, sheet && cover ? cover.y - INSPECTOR_GAP : null), cover, sheet }
}

/** Whether camera `a` stands at `b`, where a glide lands but for rounding. */
const standsAt = (a: Camera, b: Camera): boolean => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.z - b.z) < 1e-6

export interface Editing extends Place {
  node: string
  held: boolean
  peek: string | null
  back: Camera
  focused: boolean
  from?: 'board' | 'edit'
  /** What each tool put away on this visit was set to, by its kind. */
  had: ReadonlyMap<string, Left>
  /** The tool in hand was put away for one the person set in another window. */
  elsewhere?: boolean
}

export interface EditingState {
  editing: Editing | null
  /** The same, for handlers that run before React renders again. */
  editingRef: RefObject<Editing | null>
  setEditing: Dispatch<SetStateAction<Editing | null>>
}

/**
 * The picture being edited. Kept apart from the verbs that open it, since what the canvas draws depends on it, and the
 * verbs in turn on what is drawn.
 */
export function useEditing(store: Store, steps: StepKinds) {
  const [editing, setEditing] = useState<Editing | null>(null)
  const editingRef = useRef(editing)
  editingRef.current = editing
  const state = { editing, editingRef, setEditing }
  return { ...state, page: useEditPage(store, state, steps) }
}

interface EditMode {
  store: Store
  view: View
  state: ReturnType<typeof useEditing>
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
  /** A picture opens in 3D: the 3D view is on in the settings, motion is not reduced and the window has the room. */
  depth: boolean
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
    depth,
    setSelection,
    startDraft,
    steps,
  } = m
  const { editing, editingRef, setEditing, page } = state

  const actions: NodeActions = useMemo(
    () => ({
      run: (id) => void act.run(store, [id]),
      cancel: (id) => act.stopRun(store, id),
      fix: (id, index, said) => void act.applyFix(store, id, index, said),
    }),
    [store],
  )
  const variant = useCallback(
    (id: string, order: VariantOrder) =>
      void act.createVariant(store, id, order).then((created) => created && setSelection(new Set([created]))),
    [store, setSelection],
  )
  const unfolded = useStore(store, (s) => paramsOpen(s))
  const pageUnfolded = useStore(store, (s) => !s.pageFolded)
  const library = usePanel(store, 'left')
  const viewport = useView(view, (v) => v.viewport)
  const canEdit = useCallback(
    (id: string) => {
      const item = itemsRef.current.get(id)
      return !!item && editable(item.p)
    },
    [itemsRef],
  )

  const openPicture = useCallback(
    (asked: PictureAsked, focus = false) => {
      const { node } = asked
      const item = itemsRef.current.get(node)
      if (!item || !canEdit(node)) return false
      const { p } = item
      const who = drafterOf(store.state)
      // What is still to install runs nothing yet, so it is no tool to open on.
      const unavailable = availability(toolsOf(p, steps), store.state.backend, false)
      const focused = focus && depth
      // In 3D it is looked at as used. Flat, the tool left on it is taken up.
      const { step, tool } = opensOn(p, steps, who, store.state.runs.get(node), unavailable, focused ? { state: inUse(p) } : asked)
      // Who may only look at the project gets the page without its tools.
      const c = tool && holds(store.state, 'edit') ? steps.get(tool) : undefined
      const taken = c && handOf(p, steps, who, c, step)
      const hand = c && taken ? { ...taken, start: startOn(store.state, c, taken.start, p.shotId) } : null
      const back = editingRef.current?.back ?? view.open?.back ?? view.camera
      // Open, the panel would cover the lower half of the picture just asked for; its bar has the tool and the button.
      if (isSheet()) store.set({ pageFolded: true })
      setSelection(new Set([node]))
      setEditing({
        node,
        step,
        hand,
        marking: !!(hand && c && maskIn(c, setOf(p, who, hand))),
        held: false,
        peek: null,
        had: new Map(),
        back,
        focused,
        ...(asked.from && { from: asked.from }),
      })
      if (focused) view.openFocus(node, FLATTEN_MS, back)
      return true
    },
    [view, itemsRef, setSelection, setEditing, editingRef, steps, store, canEdit, depth],
  )
  const enterEdit = useCallback(
    (node: string, step?: string | null) => openPicture(step === undefined ? { node } : { node, state: step }),
    [openPicture],
  )
  const openDepth = useCallback(
    (node: string) => {
      if (isNarrow() || !openPicture({ node }, true)) setSelection(new Set([node]))
    },
    [openPicture, setSelection],
  )
  /**
   * Goes from the 3D view, which the camera `from` looks at, to `node`, which feeds its picture: a picture opens as on the
   * canvas, and what has no page, as a text, shows there.
   */
  const openInput = useCallback(
    (node: string, from: Camera) => {
      // The canvas's camera waits where the page was opened; the way to the input starts at what shows.
      view.setCamera(from)
      // Its page leads back to where the first one was opened, the storyboard too.
      const opener = editingRef.current?.from
      if (openPicture({ node, ...(opener && { from: opener }) }, true)) return
      setEditing(null)
      view.setOpen(null)
      store.set({ showNode: node })
    },
    [view, store, editingRef, openPicture, setEditing],
  )
  /** Puts the page away and goes back to where it was opened, or, with `stay`, to the canvas. */
  const exitEdit = useCallback(
    ({ stay = false } = {}) => {
      const e = editingRef.current
      if (!e) return
      if (e.from && !stay) goTo(store, { workspace: e.from })
      setEditing(null)
      if (view.open) view.closeDepth(FLATTEN_MS, e.back)
      else view.glide(e.back, FLATTEN_MS)
    },
    [view, store, editingRef, setEditing],
  )
  // Another page can take the canvas's place while a picture is open on it: the canvas comes back as it was before that,
  // and nothing goes by what it was in meanwhile.
  useLayoutEffect(
    () => () => {
      view.leave(editingRef.current?.back)
      store.set({ edited: null, focus: NO_FOCUS })
    },
    [store, view, editingRef],
  )
  const toggleDepth = useCallback(() => {
    const e = editingRef.current
    if (!e || !depth) return
    if (!e.focused) {
      page?.do.putAway()
      view.openFocus(e.node, FLATTEN_MS, e.back)
    }
    setEditing((now) => now && { ...now, focused: !e.focused })
  }, [depth, editingRef, page, setEditing, view])

  const chooseStepBy = (by: -1 | 1) => {
    if (!page) return
    const cards = [null, ...stepsOf(page.doc).map((s) => s.id)]
    const next = cards[cards.indexOf(page.at.card) + by]
    if (next !== undefined) page.do.look(next)
  }
  const moveChosen = (by: -1 | 1) => {
    if (!page?.at.card) return
    const next = moveStep(stepsOf(page.doc), page.at.card, by)
    if (next) act.setSteps(store, page.node, next)
  }

  // Keep a manual pan or zoom until the space available, shape or border changes. A comparison never moves the camera.
  // The picture's box on the canvas follows what its steps make, so it changes under a picture that looks the same, as
  // when a crop has run: the camera goes along at once, and nothing moves on screen.
  const item = page && byId.get(page.node)
  const pad = page?.hand ? padOf(page.p, page.hand.id, steps) : null
  const border = pad && Object.values(pad).some((v) => v > 0) ? pad : null
  const fitEdit = () => {
    if (!item) return
    const k = item.frame ? item.rect.w / item.frame.width : 1
    const around = border && { left: border.left * k, top: border.top * k, right: border.right * k, bottom: border.bottom * k }
    const target = fitInto(item.rect, editArea(viewport, pageUnfolded, library), around ?? undefined)
    if (view.open) view.closeDepth(FLATTEN_MS, target)
    else view.glide(target, FLATTEN_MS)
  }
  const framed = useRef<{ key: string; rect: Rect } | null>(null)
  const opened = useView(view, (v) => !!v.open && !v.open.closing)
  useLayoutEffect(() => {
    if (!editing) {
      framed.current = null
      return
    }
    if (!item) {
      // Someone else can remove it while the person is in a place, where they stay.
      exitEdit({ stay: store.state.place.place !== 'canvas' })
      return
    }
    if (editing.focused) {
      framed.current = null
      if (!depth || !opened) setEditing({ ...editing, focused: false })
      return
    }
    if (editing.held || editing.peek !== null) return
    const { rect } = item
    const key = JSON.stringify([editing.node, border, pageUnfolded, library, viewport])
    const was = framed.current
    framed.current = { key, rect }
    // Within what the box's own arithmetic rounds off.
    const alike = was?.key === key && Math.abs(rect.h / rect.w - was.rect.h / was.rect.w) < 1e-4
    if (alike && rect.x === was.rect.x && rect.y === was.rect.y && rect.w === was.rect.w) return
    // On the way out of the 3D view the camera is on a flight, which ends where the picture is now.
    if (!alike || view.open) {
      fitEdit()
      return
    }
    const { camera, heading } = view
    view.setCamera(sameSight(camera, was.rect, rect), { resized: true })
    if (heading !== camera) view.glide(sameSight(heading, was.rect, rect), FLATTEN_MS)
  })

  /** Makes a draft only with the explicitly selected, runnable model and its selected run location. */
  const startFrom = useCallback(
    (id: string, output: 'image' | 'video', role: 'reference' | 'first'): boolean => {
      const item = byId.get(id)
      const source = item && shownResult(item.p)
      if (!item || !source || kindOf(source) !== 'image') return false
      const { doc, backend, settings } = store.state
      const model = runnableModels(backend).find(
        (m) =>
          m.id === settings.model &&
          placeOf(backend, m.id) === m.backend &&
          canMake(backend, m.id, output) &&
          modelInputs(backend, m.id, output).images.some((input) => input.role === role),
      )?.id
      if (!model) return false
      const base = act.newRecipe(store)
      const fitted = initialSampling(fitChange(base, { model, output }, backend), backend)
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
   * own. For a single exact copy, freeze the complete prompt instead: a later change of a snippet must not change it.
   */
  const sameAs = useCallback(
    (id: string, result?: number, seed?: 'fixed') => {
      const item = byId.get(id)
      if (!item?.p.recipe) return
      const { doc } = store.state
      const index = result ?? item.p.current
      const original = item.p.results[index]
      const made = original?.made
      if ((made?.recipe ?? item.p.recipe).creation?.studio) {
        store.set({ studio: { id, result: index, reuse: true } })
        return
      }
      const edited = index === item.p.current && shownResult(item.p)?.asset !== original?.asset
      const copy = fixedSeed(store.state, made, edited)
      const source = seed === 'fixed' ? undefined : promptSource(doc, id)
      const text = source && !(made && snippetDifference(doc, id, made)) ? source : undefined
      let recipe: Recipe
      if (seed === 'fixed') {
        if (!made || copy.seed === null) return
        recipe = { ...made.recipe, count: 1, seed: copy.seed }
        toast(`已固定原图种子 ${copy.seed}${copy.caution ? `，${copy.caution}` : ''}`)
      } else {
        const was =
          made && source && !text
            ? { ...made.recipe, negative: made.ownNegative ?? made.recipe.negative }
            : wordedRecipe(doc, id, made ? ownRecipe(doc, id, made) : item.p.recipe)
        // What its settings look like comes with them again, so taking one off takes that away too.
        const follows = promptOf(doc, id, { ...was, prompt: '' }).text === was.prompt
        recipe = { ...was, prompt: (follows && shotPrompt(doc, item.p.shotId, was.output, [])) || was.prompt }
      }
      const cast = (made ? (made.cast ?? []) : settingsFor(doc, id, recipe)).map(({ entityId, revisionId }) => ({ entityId, revisionId }))
      const pictures = made
        ? made.inputs.flatMap((i) => (doc.nodes[i.node] && !isSettingNode(i.node) ? [{ from: i.node, role: i.role }] : []))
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
      const of = {
        ...(cast.length && { cast }),
        keepSampling: { steps: true, cfg: true },
        sameSeed: copy.seed,
      }
      startDraft({ x: at.x + size.w / 2, y: at.y + size.h / 2 }, inputs, recipe, of, undefined, join)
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
  // Told by its card's key, it is the same one once the kernel has made it.
  const added = useStore(store, (s) => s.added)
  const oneKey = one && act.cardKey(added, one)
  const newText = useRef<string | null>(null)
  if (one !== null && writeText === one) newText.current = oneKey
  else if (oneKey !== newText.current) newText.current = null
  const shaped = drafting ? ghost : solo ? byId.get(solo)?.rect : card ? restOf(card) : undefined
  // Where the camera was before it came to the draft, and where that took it: leaving the draft goes back there, as
  // leaving a focus view does, unless the person has moved it since, which makes the view theirs.
  const draftMove = useRef<{ back: Camera; to: Camera } | null>(null)
  if (!drafting) draftMove.current = null
  const seenShape = useRef('')
  if (!editing && !view.open) seenShape.current = shaped ? `${shaped.w}×${shaped.h}` : ''
  // A return from the storyboard can open a draft of the same size beside a different shot.
  const shape = ghost ? `${ghost.x},${ghost.y} ${seenShape.current}` : seenShape.current
  const watched = useStore(store, (s) => (s.agentEdit?.workspace === 'canvas' ? s.agentEdit : null))
  const result = useStore(store, (s) => s.result)
  // The receipt slides in over the inspector. Offsets give its final bounds even on the first frame of that slide.
  useLayoutEffect(() => {
    if (!result) return
    const panel = document.querySelector<HTMLElement>('.page-sheet')
    if (!panel) return
    const zoom = isSheet() && rootRef.current?.querySelector<HTMLElement>('.zoom-cluster')
    const top = zoom && zoom.offsetHeight ? Math.min(zoom.offsetTop, panel.offsetTop) : panel.offsetTop
    view.insets.receipt = { x: panel.offsetLeft, y: top, w: panel.offsetWidth, h: viewport.h - top }
    return () => {
      delete view.insets.receipt
    }
  }, [result, rootRef, view, viewport])
  useLayoutEffect(() => {
    const key = drafting ? `draft ${shape}` : oneKey ? `${oneKey} ${shape} ${unfolded}` : soloFrame && `frame ${soloFrame} ${unfolded}`
    const canvas = rootRef.current
    // Until the canvas has been drawn, the view still has the size it was left at (`useCameraBinding`).
    const smaller = canvas !== null && (canvas.clientWidth < view.viewport.w || canvas.clientHeight < view.viewport.h)
    if (key === null || (opening.current && smaller)) view.brought = null
    // Returning from a film page can also select a shot's card. It must not jump back over the agent's flight.
    if (watched) view.brought = key
    if (view.brought === key) {
      opening.current = false
      return
    }
    // The camera waits for the press that selected the card to end, so a card being dragged is not moved.
    if (!still || editing || view.open) return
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
      // While its prompt is written, its words and run button stand apart from it where there is room (`usePromptEditing`).
      // Measured back in their place, they are in sight once the field is left too. Nothing paints between.
      const apart = root?.querySelector<HTMLElement>('.card2d-body[data-prompt]')
      const prompt = apart?.dataset.prompt
      if (apart) delete apart.dataset.prompt
      const parts = drawn.map((e) => e.getBoundingClientRect())
      if (apart) apart.dataset.prompt = prompt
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
      const writing = drafting || (oneKey !== null && newText.current === oneKey)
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
  }, [one, oneKey, soloFrame, drafting, shape, unfolded, byId, still, view, rootRef, store, editing, watched])
  /**
   * Leaves the draft with `leave`, and takes the camera back to where it came to the draft from, if it stands there still
   * and no other draft was begun while the kernel kept that one.
   */
  const backFromDraft = async (leave: () => unknown): Promise<void> => {
    const came = draftMove.current
    await leave()
    if (came && !draftRef.current && standsAt(view.heading, came.to)) view.glide(came.back, 240)
  }

  // An agent edit can arrive before its card is drawn. Fly to where it will rest, including its words and controls,
  // without selecting it or putting the keys in its field. A manual tidy still only nudges what is out of sight.
  const sightAsked = useStore(store, (s) => s.bringIntoSight) ?? watched
  const drawn = !!sightAsked && sightAsked.ids.some((id) => restOf(id))
  useEffect(() => {
    if (!sightAsked || (watched && !drawn)) return
    if (sightAsked !== watched) store.set({ bringIntoSight: null })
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
    const hint = watched && root.querySelector<HTMLElement>('.nav-hint')
    if (hint) {
      const shift = hint.offsetTop + hint.offsetHeight + INSPECTOR_GAP - beside.y
      if (shift > 0 && shift < beside.h / 2) {
        beside.h -= shift
        beside.y += shift
      }
    }
    const cam = view.camera
    if (watched && sightAsked === watched) {
      const fitted = (area: Rect): Camera => {
        const framed = fit(box, area, Math.min(24, area.w / 8, area.h / 8), 1.25)
        return { ...framed, x: framed.x + area.x, y: framed.y + area.y }
      }
      let target = fitted(beside)
      // Measure after the dock has rendered the new status, including when it wraps in a narrower window. A conversation
      // on its way out covers nothing by the time the camera is there.
      const closing = document.querySelector('.ask-panel > .agent-line[inert]')
      const dock = closing ? undefined : document.querySelector('.ask-panel')?.getBoundingClientRect()
      if (dock?.height) {
        const at = root.getBoundingClientRect()
        const g = INSPECTOR_GAP
        const line = { x: dock.left - at.left - g, y: dock.top - at.top - g, w: dock.width + 2 * g, h: dock.height + 2 * g }
        const free = freeOf(beside, [line])
        if (free.w > 0 && free.h > 0) target = readable(fitted(free), target)
      }
      let cancelled = false
      const arrive = (landed: boolean) => {
        if (cancelled || store.state.agentEdit !== watched) return
        if (landed) view.pulse(watched.ids[0]!)
        watched.arrived()
      }
      if (standsAt(cam, target)) return arrive(true)
      void view.fly(target, 360).then(arrive)
      return () => {
        cancelled = true
        if (view.heading === target) view.setCamera(view.camera)
      }
    }
    const shown = { ...toScreen(cam, box), w: box.w * cam.z, h: box.h * cam.z }
    const next = writable(shown, cam, beside, null, INSPECTOR_GAP, 0)
    if (next.x !== cam.x || next.y !== cam.y || next.z !== cam.z) view.glide(next, 360)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measure once when drawn; another document change must not restart the flight
  }, [sightAsked, watched, drawn, store, rootRef, view, result, viewport.w, viewport.h])

  return {
    actions,
    variant,
    openDepth,
    enterEdit,
    canEdit,
    exitEdit,
    openPicture,
    openInput,
    toggleDepth,
    fitEdit,
    chooseStepBy,
    moveChosen,
    drawFrom,
    imageToVideo,
    sameAs,
    backFromDraft,
  }
}
