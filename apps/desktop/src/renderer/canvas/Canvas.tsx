/**
 * The one canvas the whole window is. Input follows design tools: two-finger scroll or the wheel pans, pinch or
 * Ctrl/⌘ + wheel zooms, dragging empty space selects, Space + drag or the middle button pans. On a touch screen it
 * follows phones: a finger on empty space pans, two pinch, a double tap is a double-click and a long press the right
 * button. Every gesture has a key or a visible control too. A page whose token may not edit pans, zooms, selects, opens
 * and compares, and nothing it does changes the project.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { connectBlocker, modelInputs, nodeRect, PROMPT, readImage, socketsFor, type Socket } from '@picreation/kernel/shared/image'
import { savedViews } from '@picreation/kernel/shared/savedView'
import type { Cell } from '@picreation/kernel/shared/sweep'
import type { ShownPrice } from '@picreation/kernel/shared/places'
import * as act from '../actions'
import { Part, SidePart } from '../chrome/Part'
import { useSearchHits } from '../chrome/SearchPanel'
import { isLocalGpuBusy } from '../gpuBusy'
import { howMany } from '../labels'
import { motionOff } from '../motion'
import { quietSparkles } from '../sparkle'
import { useEditSteps, useKeymap, useWhenContext } from '../registry'
import { useAble } from '../firstRun/able'
import { awaitStart } from '../firstRun/start'
import { useNarrow } from '../narrow'
import { usePanel } from '../panels'
import { jump } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { toast } from '../toast'
import { PERSPECTIVE, toScreen, toWorld, type Point, type Rect } from './camera'
import { otherResult, type Compared } from './CompareView'
import { cardsAround } from './focus'
import { FocusScene, focusKeysOf, useFocusView } from './FocusScene'
import { asDrawn, bounds, CARD_CHROME, clearOfPanel, freeOf, intersects, TOOLBAR_EDGE } from './geometry'
import { AddPanel, ContextMenu, PANEL } from './AddPanel'
import { Ground } from './Ground'
import { chooseModel, recipeStop, type CardActions } from './CardControls'
import type { PictureVerbs } from './cardActions'
import { useInputChoice } from './InputChoice'
import { BarsLayer } from './layers/BarsLayer'
import { FrameBar } from './FrameNode'
import { Inspector, openSweep, type Inspected } from './Inspector'
import { FramesLayer } from './layers/FramesLayer'
import { dropZones, NodesLayer } from './layers/NodesLayer'
import { frameNameScale } from './lod'
import { ScreenLayer } from './layers/ScreenLayer'
import { blockState } from './minimapModel'
import { Mount } from './Mount'
import { cardBox, drawnBox } from './NodeCard'
import { PickBanner, PortPopover, WireLabels } from './Ports'
import { SelectionBar } from './SelectionBar'
import { NavHint } from './NavHint'
import { CardTools, MoreMenu, SelectionToolbar } from './SelectionToolbar'
import { importRow, videoRow } from './addRows'
import { useAdding } from './hooks/useAdding'
import { useBringIn } from './hooks/useBringIn'
import { useQueuedStepChecks } from './hooks/useCheck'
import { useCameraBinding } from './hooks/useCameraBinding'
import { DRAFT, useDraft, withDraft } from './hooks/useDraft'
import { useEditing, useEditMode } from './hooks/useEditMode'
import { useLinking } from './hooks/useLinking'
import { useGesture, usePointerGestures } from './hooks/usePointerGestures'
import { sourcesFor, usePortPick, type Port } from './hooks/usePortPick'
import { usePositionGlide } from './hooks/usePositionGlide'
import { usePromptEditing } from './hooks/usePromptEditing'
import { useReview } from './hooks/useReview'
import { useFollow } from './hooks/useFollow'
import { useKeepSelection, useSelection, useShowNode } from './hooks/useShowNode'
import { comparableOf, NOTHING, useScene } from './hooks/useScene'
import { useWheel } from './hooks/useWheel'
import { useKeepGrowingInView, type Navigation } from './navigation'
import { keyHandlers, useCanvasKeys } from './useCanvasKeys'
import { useView, type View } from './view'
import { useViewChannel } from './viewReport'
import { inputPort, invalidWires, lines, portName, Wires } from './wires'

/** No wire flows. */
const NO_FLOW: ReadonlySet<string> = new Set()
/** World px past its media that a card's title row, at its tallest (compact), and its prompt reach. */
const CARD_REACH = 2 * CARD_CHROME.top
/**
 * World px under its media that a card reaches, at most: its prompt and two rows of controls, as its results and a
 * failure's reason are drawn over its media. Only which cards are measured depends on it, so it errs long.
 */
const SELECTED_REACH = 200
/** Zoom `z` rounded to half steps, so what follows it changes only every half step, not on every frame of a zoom. */
const halfStep = (z: number) => 2 ** (Math.round(Math.log2(z) * 2) / 2)

/**
 * The part of canvas `root`, as `view` shows it, that stays in reach: right of the tool rail, under the top bar, in the
 * window and clear of the inspector.
 */
function roomOf(root: HTMLElement | null, view: View): Rect {
  const panel = root?.querySelector<HTMLElement>(':scope > .inspector')
  const rests = panel && { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight }
  return clearOfPanel(view.viewport, TOOLBAR_EDGE, rests ?? null)
}

export function Canvas({ store, view, navigation }: { store: Store; view: View; navigation: Navigation }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  const backend = useStore(store, (s) => s.backend)
  const openNode = useView(view, (v) => v.open?.node ?? null)
  useQueuedStepChecks(store)
  // Set only through the `setSelection` that useDraft hands back, which counts each selection, so that a picture the
  // kernel makes late does not undo it.
  const [selection, setSelectionState] = useSelection(store)
  const [edgeSelected, setEdgeSelected] = useState<string | null>(null)
  const gestureState = useGesture()
  const { gesture, gestureRef } = gestureState
  const rootRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const menuPaste = useRef<Point | null>(null)
  const [markTray, setMarkTray] = useState<HTMLDivElement | null>(null)
  const narrow = useNarrow()
  const { tiers } = view
  const [wires] = useState(() => new Wires())

  const steps = useEditSteps(store)
  const editState = useEditing(store, steps)
  const { editing, editingRef, setEditing, page } = editState
  const flat = editing && !editing.focused ? editing.node : null
  /** The pictures being compared side by side, in canvas order, or two results of one; null when not comparing. */
  const [comparing, setComparing] = useState<Compared[] | null>(null)
  const compareNodes = useCallback((ids: string[]) => setComparing(ids.map((node) => ({ node }))), [])
  const comparingRef = useRef<unknown>(comparing)
  const added = useStore(store, (s) => s.added)
  const scene = useScene(doc, page, selection, view, steps, added)
  const { items, byId, cards, cardById, frames, frameById, membersOfFrame, hidden, index, selected, solo, soloFrame } = scene
  const itemsRef = useRef(byId)
  itemsRef.current = byId
  const able = useAble(store)
  const empty = items.length === 0 && cards.length === 0 && frames.length === 0
  /** Whether the canvas ever held anything while open, and whether it was empty with nothing to make a picture with. */
  const past = useRef({ held: false, unable: false })
  if (!empty) past.current.held = true
  else if (able === false) past.current.unable = true
  // Review's 做同款 and 用作参考 are a picture's verbs, which the edit mode further down makes.
  const verbsRef = useRef<((id: string) => PictureVerbs) | null>(null)
  const reviewing = useReview(store, itemsRef, verbsRef)
  const { review, reviewRef } = reviewing
  // A stack reviewed covers the canvas as pictures compared do: nothing is pasted or dropped under it.
  comparingRef.current = comparing ?? review
  // The open picture was deleted, by undo for instance: there is nothing left to look into.
  useEffect(() => {
    if (openNode && !byId.has(openNode)) view.setOpen(null)
  }, [openNode, byId, view])
  /** The zoom in half steps, for the level of detail of the picture being edited. */
  const zoom = useView(view, (v) => halfStep(v.camera.z))
  /**
   * The settled zoom in half steps, for choosing the width of a picture's thumbnail, or its full file: a zoom in
   * progress loads no size of a picture that it passes straight by.
   */
  const settledZoom = useView(view, (v) => halfStep(v.settledZoom))
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  // A page that may not edit shows no sockets, line labels or resize handles, as its gestures change nothing.
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))

  const elsewhere = !!(openNode || editing || comparing || review)
  const {
    draft,
    draftRef,
    draftRun,
    setSelection,
    selectLater,
    ghost,
    notMade,
    making,
    changeDraft,
    feedDraft,
    cancelDraft,
    leaveDraft,
    startDraft,
    finishDraft,
    picks,
    setPicks,
    runPicture,
    askPrompt,
  } = useDraft({
    store,
    runs,
    byId,
    selection,
    setSelection: setSelectionState,
    elsewhere,
    compare: compareNodes,
    pulse: (id) => view.pulse(id),
    firstPicture: empty && past.current.unable,
  })

  // A text being written in is drawn, and its lines and toolbar placed, as tall as its words so far, which the document
  // has only once its field is left.
  const growing = useStore(store, (s) => s.growing)
  const drawnCards = useMemo(() => {
    const card = growing && cardById.get(growing.id)
    return growing && card ? new Map(cardById).set(growing.id, { ...card, rect: { ...card.rect, h: growing.h } }) : cardById
  }, [cardById, growing])
  /** The lines as last rendered, which the glide redraws to whatever it moves. */
  const placed = usePositionGlide(view, gestureRef, { byId, frameById, cardById: drawnCards }, worldRef, wires.changed, flat)
  const { rectOf, restOf } = placed

  // While a picture is made on this machine's GPU, the decoration stands still: the specks and the looping CSS
  // animations (on the page's root, so the corners stop too); the stage stills the sky.
  const quiet = useStore(store, (s) => isLocalGpuBusy(s.runs.values(), s.doc.nodes, s.backend))
  useEffect(() => {
    quietSparkles(quiet)
    document.documentElement.classList.toggle('gpu-busy', quiet)
  }, [quiet])

  // The 3D view of the picture open in it, built ahead while a picture is selected on its own, so opening it has nothing
  // left to render. Reduced motion keeps every picture flat, as turning the 3D view off does: a cut into a scene in depth
  // is the harder to follow. A phone's screen has no room for one.
  const inspectorShown = useStore(store, (s) => !s.inspectorFolded)
  const library = usePanel(store, 'left')
  const depth = useStore(store, (s) => s.preferences.depthView) && !motionOff() && !narrow
  const ahead = depth && !editing && !draft && !comparing && !review ? solo : null
  const focused = byId.get(openNode ?? ahead ?? '')
  const focus = useFocusView({
    store,
    view,
    doc,
    id: focused?.node.id ?? null,
    // As it is on the canvas: while the page is open, `scene` gives it the shape of the state looked at.
    rect: focused ? nodeRect(focused.node, focused.p) : null,
    look: page?.look.step,
    panel: inspectorShown,
    library,
    open: openNode !== null,
  })
  const looking = focus !== null && openNode !== null
  const projectDir = useStore(store, (s) => s.project.dir)
  const { local, center } = useCameraBinding({
    view,
    project: projectDir,
    rootRef,
    worldRef,
    itemsRef,
    focus: focus?.frame ?? null,
  })
  const writing = usePromptEditing(view, rootRef)

  const edit = useEditMode({
    store,
    view,
    state: editState,
    rootRef,
    itemsRef,
    items,
    byId,
    restOf,
    solo,
    frame: soloFrame,
    card: scene.adding ?? (selected.size === 1 ? ([...selected].find((id) => cardById.has(id)) ?? null) : null),
    ghost,
    draftRef,
    still: gesture === null,
    depth,
    setSelection,
    startDraft,
    steps,
  })
  const { actions, variant, openDepth, enterEdit, canEdit, exitEdit, drawFrom, imageToVideo, sameAs } = edit
  // Escape leaves the draft, kept or not (`leaveDraft`), and its × drops it; the camera goes back from either.
  const escapeDraft = () => void edit.backFromDraft(leaveDraft)
  const dropDraft = () => void edit.backFromDraft(cancelDraft)
  // A card's run button runs as ⌘↵ does, with the models picked in its bar too, its strip reviews, its ⚙ selects it and
  // its failed steps' 编辑 opens the editor; these change with every render, the cards' actions must not, or every card
  // would draw again.
  const targets = { run: runPicture, review: reviewing.commands.open, select: setSelection, edit: enterEdit, askPrompt }
  const cardTargets = useRef(targets)
  cardTargets.current = targets
  const cardActions = useMemo<CardActions>(
    () => ({
      ...actions,
      run: (id) => cardTargets.current.run(id),
      review: (id) => cardTargets.current.review([id]),
      select: (id) => cardTargets.current.select(new Set([id])),
      edit: (id, step) => void cardTargets.current.edit(id, step),
      askPrompt: (id) => cardTargets.current.askPrompt(id),
    }),
    [actions],
  )

  // The keys and the wheel of the 3D view.
  const focusFrame = useRef(focus?.frame)
  focusFrame.current = focus?.frame
  const { openInput: goToInput } = edit
  const openInput = useCallback((node: string) => goToInput(node, focusFrame.current?.to(view.viewport) ?? view.camera), [goToInput, view])
  const focusKeys = looking && !review ? focusKeysOf(focus, mayEdit, openInput) : null
  const focusKeysRef = useRef(focusKeys)
  focusKeysRef.current = focusKeys
  const focusStep = useCallback((by: -1 | 1) => focusKeysRef.current?.step(by), [])

  useWheel({ view, store, rootRef, focusStep, local })

  // What may feed the port open or picking, or take a line, told in the document with the new picture's card in it, as
  // it has ports too.
  const pickDoc = useMemo(() => (draft ? withDraft(doc, draft) : doc), [doc, draft])
  const { landing, socketUnder } = useLinking({ view, doc, backend, items, hidden, draft: ghost && { rect: ghost, doc: pickDoc } })

  const choice = useInputChoice(store, view, draftRef, (id) => (id === DRAFT ? ghost : (byId.get(id)?.rect ?? null)))
  const bring = useBringIn({
    store,
    view,
    doc,
    items,
    byId,
    solo,
    rootRef,
    editingRef,
    comparingRef,
    draftRef,
    selectLater,
    elsewhere,
    draft: (at, recipe) => startDraft(at, [], recipe),
    draftExact: (at, recipe) => startDraft(at, [], recipe, undefined, '', undefined, true),
    socketUnder,
    ghost,
    feedDraft,
    chooseInput: choice.request,
    local,
  })
  /** Cards stand on the canvas for what the document does not have yet. */
  const waiting = making.length > 0 || bring.arriving.length > 0

  const panTool = useStore(store, (s) => s.tool === 'pan')

  useLayoutEffect(() => navigation.setScope(projectDir), [navigation, projectDir])
  useLayoutEffect(() => {
    // A selected card is fitted as it is drawn close up: with its title, its prompt and a picture's control row, which
    // being selected shows, as measured while it is drawn in full; else with the row's usual height.
    const fitted = (id: string, rect: Rect): Rect => {
      const el = tiers.of(id) === 'full' ? worldRef.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`) : null
      return asDrawn(cardBox(rect, 'full'), el ? drawnBox(el, rect, 'full').h : null, byId.has(id))
    }
    navigation.places = {
      all: () => [...byId.values(), ...cardById.values()].map((i) => i.rect),
      selected: () =>
        [...selected].flatMap((id) => {
          const card = byId.get(id) ?? cardById.get(id)
          return card ? fitted(id, card.rect) : (frameById.get(id)?.box ?? [])
        }),
      groups: () => frames.map((f) => f.box),
    }
  }, [navigation, byId, cardById, frameById, frames, selected, tiers])
  useViewChannel({
    store,
    view,
    navigation,
    selected,
    rectOf,
    compare: (ids) => {
      const shown = comparableOf(ids, itemsRef.current)
      if (shown.length >= 2) compareNodes(shown)
      else if (!shown[0] || !compareResults(shown[0])) toast('对比需要两张结果：选两张图片，或选一张有几个结果的图片')
    },
    covered: () => {
      if (!(view.open || editingRef.current || draftRef.current || reviewRef.current)) return false
      toast('请先返回画布再对比图片')
      return true
    },
    show: (target) => {
      if (target.kind === 'focusCard') {
        const card = looking && cardsAround(focus.cards)[target.index - 1]
        if (card) focus.choose(card)
        else toast('请先聚焦有这张卡片的图片')
        return
      }
      if (target.kind === 'compareStep') {
        if (page?.comparable) page.do.compare(0)(0)
        else toast('请先打开有编辑结果的步骤')
        return
      }
      if (draftRef.current) return void toast('请先完成正在编辑的新图片')
      if (elsewhere) uncover()
      if (!('nodes' in target)) {
        switch (target.kind) {
          case 'fitAll':
            return navigation.fitAll()
          case 'savedView': {
            const saved = savedViews(doc).find((v) => v.id === target.id)
            if (saved) navigation.show(saved.rect)
            else toast('这个视图已删除')
            return
          }
          case 'search':
            return store.set({ search: target.query, openSearch: true })
          case 'selectAll':
            return setSelection(new Set([...items, ...cards].map((i) => i.node.id)))
          case 'onlyLiked':
            return store.set({ onlyLiked: true })
        }
      }
      const visible = target.nodes.filter((id) => rectOf(id) !== null)
      const [id] = visible
      if (!id) return void toast('画布上已找不到这张卡片')
      switch (target.kind) {
        case 'editPicture':
          if (!enterEdit(id)) toast('这张图片还不能编辑')
          return
        case 'openDepth':
          return openDepth(id)
        case 'review':
        case 'reviewGrid':
        case 'reviewLikedOnly': {
          const shown = comparableOf(visible, byId)
          if (!shown.length) return void toast('所选图片还没有结果')
          reviewing.commands.open(shown)
          if (target.kind === 'reviewGrid') reviewing.commands.grid()
          if (target.kind === 'reviewLikedOnly') reviewing.commands.likedOnly()
          return
        }
        case 'inspector':
        case 'sweep':
        case 'select': {
          if (target.kind === 'sweep' && !byId.get(id)?.p.recipe) return void toast('请选择有生成参数的图片')
          const box = bounds(visible.flatMap((i) => rectOf(i) ?? []))
          if (!box) return
          const inspector = target.kind !== 'select' || (visible.length === 1 && byId.has(id) && inspectorShown)
          navigation.goTo(box, {
            inspector,
            ...(visible.length === 1 && { pulse: id }),
            arrived: () => {
              setSelection(new Set(visible))
              if (target.kind === 'inspector') store.set({ inspectorFolded: false })
              if (target.kind === 'sweep') openSweep(store, id)
            },
          })
        }
      }
    },
    free: () => freeArea(),
  })
  const pulsed = useView(view, (v) => v.pulsed)
  const hits = useSearchHits(store)
  const found = useMemo(() => hits && new Set(hits.map((h) => h.node)), [hits])
  const mapPictures = useMemo(
    () => scene.map.pictures.map((p) => ({ ...p, state: blockState(runs.get(p.id), selected.has(p.id)) })),
    [scene.map.pictures, runs, selected],
  )

  /** Makes a sweep grid beside picture `id`, then glides to it with its frame selected, whose bar runs it again. */
  const sweep = (id: string, cells: Cell[], title: string, prices: readonly (ShownPrice | undefined)[]) =>
    void act
      .createSweep(store, id, cells, title, (r) => !recipeStop(store.state, r), prices)
      .then((made) => {
        if (!made) return
        setSelection(new Set([made.frame]))
        navigation.goTo(made.box)
      })

  /** Compares the result picture `node` shows with the one beside it (`otherResult`); false when it has only one. */
  const compareResults = (node: string): boolean => {
    const p = readImage(store.state.doc.nodes[node])
    const other = p ? otherResult(p) : undefined
    if (!p || other === undefined) return false
    setComparing([
      { node, result: p.current },
      { node, result: other },
    ])
    return true
  }

  /** Compares the pictures selected, or the one picture's results; with nothing to compare, says what gives it some. */
  const compareSelected = () => {
    if (scene.comparable.length >= 2) return compareNodes(scene.comparable)
    const [node] = scene.comparable
    if (node === undefined || !compareResults(node)) toast('对比需要两张结果：选两张图片，或选一张有几个结果的图片')
  }

  /** Puts the selected cards, texts as much as pictures, in a new frame around all they draw (`frameAround`), and selects it. */
  const groupSelected = () => void act.group(store, selected).then((frame) => frame && setSelection(new Set([frame])))

  /** Tidies the selection: the one frame selected, or the pictures and frames selected, or else everything. */
  const tidySelected = () => void act.tidy(store, soloFrame ? { frame: soloFrame } : selected.size ? { ids: [...selected] } : 'canvas')

  // The ✦ row and other menus test their `when` against what the canvas is in, as its keys do.
  const [inDepth, anySelected, inEdit, inMask, inReview, inCompare] = [
    openNode !== null,
    selected.size > 0,
    editing !== null,
    page?.at.marks === 'ways',
    review !== null,
    comparing !== null,
  ]
  useLayoutEffect(() => {
    store.set({
      focus: {
        depth: inDepth,
        selection: anySelected,
        edit: inEdit,
        mask: inMask,
        review: inReview,
        comparing: inCompare,
      },
    })
  }, [store, inDepth, anySelected, inEdit, inMask, inReview, inCompare])
  useKeepSelection(store, selected, byId)
  // The header stays on the canvas tab while the picture is open.
  const [editedNode, looked] = [editing?.node ?? null, page?.at.card ?? null]
  useLayoutEffect(() => {
    store.set({ edited: editedNode === null ? null : { node: editedNode, step: looked } })
  }, [store, editedNode, looked])
  const keymap = useKeymap(store)
  const context = useWhenContext(store)
  const keys = keyHandlers({
    store,
    view,
    doc,
    scene,
    edgeSelected,
    setEdgeSelected,
    setSelection,
    focus: focusKeys,
    runPicture,
    draftRun,
    askPrompt,
    openDepth,
    edit: enterEdit,
    variant,
    chooseStepBy: edit.chooseStepBy,
    pressBright: () => rootRef.current?.querySelector<HTMLButtonElement>('button[data-edit-action], [data-edit-action] button')?.click(),
    fitEdit: edit.fitEdit,
    page,
    moveStep: edit.moveChosen,
    compare: compareSelected,
    review: reviewing.commands,
    group: groupSelected,
    tidy: tidySelected,
    navigation,
    center,
    local,
    menuPaste,
    bring,
  })
  const space = useCanvasKeys(
    {
      keymap,
      context,
      comparing: comparing !== null,
      drafting: draft !== null,
      editing: inEdit,
      reviewing: inReview,
      leaveDraft: escapeDraft,
      exitEdit,
      closeReview: reviewing.commands.close,
      ...keys,
    },
    rootRef,
  )
  // The new picture's card, not made yet, takes what is linked or picked for a port of its own into its draft.
  const connect = (from: string, to: string, zone: Socket, rewire?: string, choose?: boolean) =>
    choice.request({ from, node: to, zone, rewire, choose }, (role) => {
      if (to === DRAFT) feedDraft(from, role)
      else if (rewire) void act.rewire(store, rewire, to, role)
      else void act.connect(store, from, to, role)
    })
  const port = usePortPick(store, space, mayEdit, (from: string, to: Port) => connect(from, to.node, to.role))
  // The new picture's ports go with it, made or dropped: their popover and picking with them.
  const draftAsked = port.open?.node === DRAFT || port.picking?.node === DRAFT
  useEffect(() => {
    if (draft || !draftAsked) return
    port.close()
    port.cancel()
  }, [draft, draftAsked, port])
  const asked = port.picking ?? port.open
  const sources = useMemo(() => asked && sourcesFor(pickDoc, asked, backend), [asked, pickDoc, backend])
  /** Asks what to make of picture `id`, by the control `from`, or where its right-click menu stood, `menu`. */
  const chooseFrom = (id: string, category: 'video' | 'image', from: Element | null, menu?: Point): void => {
    const item = byId.get(id)
    if (!item) return
    const { x, y, w, h } = item.rect
    const at = toScreen(view.camera, { x: x + w, y: y + h / 2 })
    const by = from ? measured([from])[0] : menu && { ...menu, w: 0, h: 0 }
    adding.add(at, { from: 'output', node: id, category }, { x: x + w + 160 + act.NODE_SIZE / 2, y: y + h / 2 }, by)
  }
  /** What picture `id` can be made to do, for its selection toolbar and its right-click menu, which is at `menu`, alike. */
  const verbsOf = (id: string, menu?: Point): PictureVerbs => ({
    variant: () => variant(id),
    same: (result) => sameAs(id, result),
    reference: (from) => {
      if (!drawFrom(id)) chooseFrom(id, 'image', from, menu)
    },
    imageToVideo: (from) => {
      if (!imageToVideo(id)) chooseFrom(id, 'video', from, menu)
    },
    compare: () => void compareResults(id),
    ...(canEdit(id) && { focus: () => openDepth(id), edit: () => enterEdit(id) }),
  })
  verbsRef.current = verbsOf
  const adding = useAdding({
    store,
    view,
    navigation,
    scene,
    setSelection,
    setEdgeSelected,
    startDraft,
    bring,
    openPicture: edit.openPicture,
    verbs: verbsOf,
    several: { compare: compareSelected, group: groupSelected },
    keys,
    wireAt: (at) => wires.at(at),
    menuPaste,
  })
  const opened = adding.opened
  /** The middle of the window, a little up, for a first picture with its controls under it. */
  const middle = () => toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 - 40 })
  // What the canvas adds and its right-click menus open on: the canvas itself, not a picture looked into, edited,
  // compared or reviewed, or a new picture being written.
  const plain = () => !view.open && !editingRef.current && !comparingRef.current && !draftRef.current
  // A and the rail's ＋ open the add panel in the middle of the window, adding there. After every render, as what it
  // asks of the canvas is read as rendered; the flag keeps it to once per asking.
  const addAsked = useStore(store, (s) => s.openAdd)
  useEffect(() => {
    if (!addAsked) return
    store.set({ openAdd: false })
    if (!plain()) return
    const { w, h } = view.viewport
    adding.add({ x: w / 2 - PANEL.w / 2, y: h / 2 - PANEL.h / 2 }, { from: 'canvas' }, center())
  })
  // The 模型库's 新建图片 drafts a picture with its model in the middle of the window, as dropping it there does.
  const modelAsked = useStore(store, (s) => s.draftModel)
  useEffect(() => {
    if (!modelAsked) return
    store.set({ draftModel: null })
    if (plain()) startDraft(center(), [], act.modelRecipe(store, modelAsked))
  })

  /** Takes away at once what covers the canvas: a picture looked into or edited, a comparison, a review. */
  const uncover = () => {
    view.leave(editingRef.current?.back)
    setEditing(null)
    setComparing(null)
    reviewing.closed()
  }
  useShowNode({ store, navigation, byId, cardById, setSelection, uncover, inspectorShown })
  useFollow({ store, navigation, rectOf, covered: elsewhere })
  // Opening the studio can leave an unsaved draft behind. Give it back instead of replacing it.
  const homeAction = useStore(store, (s) => s.homeAction)
  useEffect(() => {
    if ((homeAction !== 'image' && homeAction !== 'video') || store.state.homeAction !== homeAction) return
    if (backend.starting && mayEdit && !draftRef.current) return
    store.set({ homeAction: null })
    if (!mayEdit) return
    if (draftRef.current) {
      toast('先完成或收起当前草稿')
      return
    }
    if (elsewhere) uncover()
    if (homeAction === 'image') return startDraft(middle())
    const row = videoRow(store.state)
    if (row.disabled) {
      toast(row.disabled, 6000, { label: '引擎与平台', run: () => jump(store, { place: 'engines' }) })
      return
    }
    const world = middle()
    adding.pick({ kind: 'add', at: toScreen(view.camera, world), world, from: { from: 'canvas' } }, row)
  })
  // A failed row of the queue asks for the step its run stopped on, which the editor opens on, as the card's 编辑 does.
  const { openPicture } = edit
  const editAsked = useStore(store, (s) => s.editNode)
  useEffect(() => {
    if (!editAsked) return
    store.set({ editNode: null })
    openPicture(editAsked)
  }, [editAsked, store, openPicture])
  const leavePicture = useStore(store, (s) => s.leavePicture)
  useEffect(() => {
    if (!leavePicture) return
    store.set({ leavePicture: false })
    exitEdit({ stay: true })
  }, [leavePicture, store, exitEdit])

  const pointerHandlers = usePointerGestures({
    state: gestureState,
    store,
    view,
    doc,
    rootRef,
    local,
    placed,
    space,
    editingRef,
    draftRef,
    finishDraft,
    pickingForDraft: () => port.picking?.node === DRAFT,
    startDraft,
    enterEdit,
    scene,
    setSelection,
    setEdgeSelected,
    landing,
    connect,
    wireAt: (at) => wires.at(at),
    dragOut: bring,
    contextMenu: (at, target) => plain() && adding.context(at, target),
    wireDropped: (at, from, world) => adding.add(at, { from: 'output', node: from }, world),
    // Only a 参考 port takes another line; a click on the others' one line leaves it be.
    portClicked: (node, role) => {
      if (role === 'reference') port.show({ node, role })
    },
    focus: openDepth,
    putDown: () => !!focusKeysRef.current?.putDown(),
  })

  // A wire being drawn moves outside React; the ground draws it again with every move.
  useEffect(() => gestureState.subscribe(() => gestureRef.current?.kind === 'link' && wires.changed()), [gestureState, gestureRef, wires])

  // The box a card on media `rect` draws at its tier, and that box as drawn now, measured on the page.
  const cardAt = (id: string, rect: Rect | null) => rect && cardBox(rect, tiers.of(id) ?? 'full')
  const drawnAt = (id: string, rect: Rect | null) => {
    const el = worldRef.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`) ?? null
    return rect && drawnBox(el, rect, tiers.of(id) ?? 'full')
  }
  // How high each card draws, measured once until the canvas draws again: it does not change as the camera moves, and
  // the wires and the toolbar look on every frame of a pan, where a measure would lay the page out.
  const heights = new Map<string, number | null>()
  /** Card `id` on media `rect` as `asDrawn` has it, measured on the page when `measure` is set and not measured yet. */
  const drawnAs = (id: string, rect: Rect | null, measure: boolean): Rect | null => {
    const box = cardAt(id, rect)
    if (!box) return null
    let h = heights.get(id)
    if (measure && h === undefined) {
      h = drawnAt(id, rect)?.h ?? null
      heights.set(id, h)
    }
    return asDrawn(box, h ?? null, byId.has(id) && (tiers.of(id) ?? 'full') === 'full')
  }
  // The world's layers draw things where the document has them; the glide shifts what moves (usePositionGlide).
  const edges = lines(doc, hidden, restOf, draft ? [draft, ...making] : making)
  const invalid = useMemo(() => invalidWires(pickDoc, backend), [pickDoc, backend])
  // What runs flows along the wires into it, standing still while the GPU here is busy or motion is off.
  const running = useMemo(() => new Set([...runs.values()].flatMap((r) => (r.state === 'running' ? [r.node] : []))), [runs])
  const flowing = quiet || motionOff() ? NO_FLOW : running
  // The wires are hidden in depth, editing one picture, comparing and reviewing.
  const wiresShown = !openNode && !editing && !comparing && !review
  // A line drawn onto the new picture's card snaps to its port as onto any picture's: the card is where `landing` and
  // the draft's own lines have it.
  const wireRectOf = (id: string) => (id === DRAFT ? ghost : rectOf(id))
  const grids = useMemo(
    () => new Map(frames.filter((f) => !f.f.collapsed).map((f) => [f.node.id, membersOfFrame(f.node.id).filter((id) => byId.has(id))])),
    [frames, membersOfFrame, byId],
  )
  // A frame's name keeps one size on screen over its top edge as far as the room there allows (`--name-scale`); its size
  // is measured once until the canvas draws again, as a card's height is. `scale` sizes it as some other zoom would.
  const nameSizes = new Map<string, { w: number; h: number } | null>()
  const nameOf = (id: string, scale?: number): Rect | null => {
    const world = worldRef.current
    const box = rectOf(id)
    if (!world || !box) return null
    if (!nameSizes.has(id)) {
      const el = world.querySelector<HTMLElement>(`[data-frame="${CSS.escape(id)}"] > .frame-name`)
      nameSizes.set(id, el ? { w: el.offsetWidth, h: el.offsetHeight } : null)
    }
    const size = nameSizes.get(id)
    const k = scale ?? (Number(world.style.getPropertyValue('--name-scale')) || frameNameScale(view.camera.z))
    return size ? { x: box.x, y: box.y - size.h * k, w: size.w * k, h: size.h * k } : null
  }
  /**
   * What a wire is routed round for card `id` on media `rect`: the most it draws at any tier, with a picture's control
   * row, so a wire keeps its route as the zoom changes the tier, and with `measure`, as for a selected card, all it draws
   * in full. A frame's name counts at its size at 100%.
   */
  const routedAs = (id: string, rect: Rect | null, measure: boolean): Rect | null => {
    if (!rect) return null
    const full = asDrawn(cardBox(rect, 'full'), null, byId.has(id))
    const top = cardBox(rect, 'compact').y
    const drawn = measure && (tiers.of(id) ?? 'full') === 'full' ? drawnAs(id, rect, true) : null
    const bottom = Math.max(full.y + full.h, drawn ? drawn.y + drawn.h : -Infinity)
    return { ...full, y: top, h: bottom - top }
  }
  useLayoutEffect(() => {
    wires.set({
      invalid,
      lines: wiresShown ? edges : [],
      rectOf: wireRectOf,
      boxOf: (id) => routedAs(id, wireRectOf(id), true),
      // A card draws its title and prompt round its media, a picture its control row too, and a selected one more, which
      // is measured; only cards whose media is near enough for that to reach `area` are looked at. A frame's name is
      // kept off as a card is: a wire through it cut the name in two.
      cardsIn: (area) =>
        index
          .query({ x: area.x, y: area.y - SELECTED_REACH, w: area.w, h: area.h + SELECTED_REACH + CARD_REACH })
          .flatMap((id) => (hidden.has(id) ? [] : (routedAs(id, rectOf(id), selected.has(id)) ?? [])))
          .concat(frames.flatMap((f) => nameOf(f.node.id, 1) ?? []).filter((r) => intersects(r, area))),
      framesIn: (area) => frames.flatMap((f) => (!f.f.collapsed && intersects(f.box, area) ? [f.box] : [])),
      // The page's own controls and panels over the window, which the wires keep from under, the inspector and the
      // minimap too: measured once the canvas has drawn, since they stand still on screen while the camera moves.
      chrome: measured([
        ...document.querySelectorAll('.frame-header, .rail, .corner .star, .cluster, .inspector, .inspector-tab, .minimap-map'),
      ]),
      grids,
      selected,
      wire: edgeSelected,
      // A wire let go on empty canvas stays drawn, to the panel opened where it was let go, until the panel adds what it
      // feeds or closes. A control that asked for the panel drew none.
      drawing: () =>
        gestureRef.current?.kind === 'link'
          ? gestureRef.current
          : opened?.kind === 'add' && opened.from.from === 'output' && !opened.by
            ? { from: opened.from.node, at: toWorld(view.camera, opened.at), target: null, zone: 'reference' }
            : null,
      tierOf: tiers.of,
      flowing,
      springs: !motionOff(),
    })
  })
  const link = gesture?.kind === 'link' ? gesture : null
  // The toolbar and inspector stand for the selection on the canvas; an edit, a comparison, a review and a new
  // picture's card have their own.
  const selectionShown = !openNode && !editing && !comparing && !review && !draft
  // Everything selected that is drawn, frames too: what the toolbar's 删除 and the rest take, as the keys do.
  const chosen = [...selected].filter((id) => !hidden.has(id))
  const pictures = chosen.filter((id) => byId.has(id))
  // A text, or another card that is not a picture, selected on its own: it has a toolbar, and nothing to inspect.
  const soloCard = chosen.length === 1 && chosen[0] !== undefined && cardById.has(chosen[0]) ? chosen[0] : null
  const chosenLabel = `已选 ${howMany(chosen.flatMap((id) => doc.nodes[id] ?? []))}`
  const frame = soloFrame ? frameById.get(soloFrame) : undefined
  const members = frame ? membersOfFrame(frame.node.id).filter((m) => byId.has(m)) : []
  const cardOf = (id: string) => cardAt(id, restOf(id))
  // The toolbar goes below a card whose top has no room, so it measures the card's control row, which a selected one shows.
  const drawnOf = (id: string) => drawnAt(id, restOf(id))
  /** Where `elements` are drawn on the canvas's screen, those drawn at all. */
  const measured = (elements: Element[]): Rect[] => {
    const root = rootRef.current
    if (!root) return []
    const at = root.getBoundingClientRect()
    return elements
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({ x: r.left - at.left, y: r.top - at.top, w: r.width, h: r.height }))
  }
  // What floats over the canvas along the bottom, on screen: the minimap and the zoom pill in the bottom-right corner,
  // and the Agent's line while it shows (an empty dock has no size).
  const floating = (): Rect[] =>
    measured([
      ...(rootRef.current?.querySelectorAll('.minimap.open .minimap-map, .zoom-cluster') ?? []),
      ...document.querySelectorAll('.agent-dock'),
    ])
  const inWorld = (r: Rect): Rect => ({ ...toWorld(view.camera, r), w: r.w / view.camera.z, h: r.h / view.camera.z })
  const onScreen = (r: Rect | null): Rect | null => r && { ...toScreen(view.camera, r), w: r.w * view.camera.z, h: r.h * view.camera.z }
  // The names of the frames not selected, which stand over the frames' top edges at one size at any zoom, so are measured.
  const frameNames = (): Rect[] =>
    measured(
      [...(worldRef.current?.querySelectorAll('.frame-name') ?? [])].filter(
        (el) => !selected.has(el.closest('[data-frame]')?.getAttribute('data-frame') ?? ''),
      ),
    ).map(inWorld)
  // A selected parameter grid's column heads sit above its own frame, so unlike its name they must also keep its toolbar clear.
  const gridHeads = (): Rect[] => measured([...(worldRef.current?.querySelectorAll('.grid-head') ?? [])]).map(inWorld)
  // The cards the toolbar could cover near world box `near`, as drawn, whose media the index has, which what they draw
  // round it reaches past; the frames' names; and the chrome in the corner, which it keeps off as off a card.
  const othersNear = (near: Rect) =>
    index
      .query({
        x: near.x - CARD_CHROME.right,
        y: near.y - SELECTED_REACH,
        w: near.w + CARD_CHROME.left + CARD_CHROME.right,
        h: near.h + SELECTED_REACH + CARD_REACH,
      })
      .flatMap((id) => (selected.has(id) || hidden.has(id) ? [] : (drawnAs(id, restOf(id), true) ?? [])))
      .concat(frameNames(), gridHeads(), floating().map(inWorld))
  /** The cards drawn in the window other than `id`, and the selection's toolbar, on screen: what the add panel keeps off. */
  const othersInView = (id: string): Rect[] => {
    const seen = inWorld({ x: 0, y: 0, ...view.viewport })
    return index
      .query({ x: seen.x, y: seen.y - SELECTED_REACH, w: seen.w, h: seen.h + SELECTED_REACH + CARD_REACH })
      .flatMap((other) => (other === id || hidden.has(other) ? [] : (onScreen(drawnAs(other, restOf(other), true)) ?? [])))
      .concat(measured([...(rootRef.current?.querySelectorAll('.toolbar2d') ?? [])]))
  }
  /**
   * The card a wire was drawn from, as the add panel keeps off it: its control row, which shows again as the pointer
   * comes back to it, and its ports, which hang out of either side.
   */
  const wiredFrom = (id: string): Rect | null => {
    const r = drawnAs(id, restOf(id), true)
    return r && { x: r.x - CARD_CHROME.left, y: r.y, w: r.w + CARD_CHROME.left + CARD_CHROME.right, h: r.h }
  }
  const toolbarRoom = (): Rect => roomOf(rootRef.current, view)
  // The window less all that floats over it, where an agent's pictures go (viewReport).
  const freeArea = (): Rect => freeOf(toolbarRoom(), floating())
  const inspected: Inspected | null = !selectionShown
    ? null
    : solo
      ? { kind: 'picture', id: solo }
      : frame
        ? { kind: 'frame', id: frame.node.id, name: frame.f.name, members }
        : chosen.length >= 2 && pictures.length > 0
          ? { kind: 'pictures', ids: pictures, label: chosenLabel }
          : null
  // Fits keep clear of the inspector while it is open (navigation.ts); a folded one is only its tab.
  const deselect = () => {
    setSelection(NOTHING)
    setEdgeSelected(null)
  }
  const inspectorOpen = inspected !== null && inspectorShown
  useLayoutEffect(() => {
    view.insets.inspector = inspectorOpen
    return () => {
      view.insets.inspector = false
    }
  }, [view, inspectorOpen])
  useKeepGrowingInView(
    view,
    growing,
    (id) => onScreen(drawnAt(id, drawnCards.get(id)?.rect ?? null)),
    () => roomOf(rootRef.current, view),
  )
  const one = solo ?? soloCard
  const toolbar =
    gesture || !selectionShown ? null : one ? (
      <SelectionToolbar view={view} box={() => drawnOf(one)} others={othersNear} room={toolbarRoom}>
        <CardTools store={store} id={one} verbs={verbsOf(one)} />
      </SelectionToolbar>
    ) : chosen.length >= 2 ? (
      <SelectionToolbar
        view={view}
        box={() => bounds(chosen.flatMap((id) => (frameById.has(id) ? restOf(id) : cardOf(id)) ?? []))}
        others={othersNear}
        room={toolbarRoom}
      >
        <SelectionBar
          store={store}
          ids={chosen}
          items={chosen.flatMap((id) => {
            const rect = byId.get(id)?.rect ?? cardById.get(id)?.rect
            return rect ? [{ id, rect }] : []
          })}
          label={chosenLabel}
          several={{ compare: compareSelected, group: groupSelected }}
          onTidy={tidySelected}
          toolbar={{ more: <MoreMenu store={store} menu="selection.bar" /> }}
        />
      </SelectionToolbar>
    ) : (
      frame && (
        <SelectionToolbar view={view} box={() => frame.box} others={othersNear} room={toolbarRoom}>
          <FrameBar
            store={store}
            id={frame.node.id}
            f={frame.f}
            members={members}
            toolbar={{ more: <MoreMenu store={store} menu="frame.bar" /> }}
          />
        </SelectionToolbar>
      )
    )
  const popped = port.open
  const popRecipe = asked && readImage(pickDoc.nodes[asked.node])?.recipe
  const popSpec = popRecipe && modelInputs(backend, popRecipe.model, popRecipe.output)
  const popInput = popSpec?.images.find((i) => i.role === asked?.role)
  const popName = asked?.role === PROMPT ? '提示词片段' : popInput?.name
  const popRect = popped && (popped.node === DRAFT ? ghost : byId.get(popped.node)?.rect)
  const openItem = openNode ? byId.get(openNode) : undefined
  // The index knows where the document has each picture; one drawn away from there while it moves (dragged, just
  // dropped, gliding back after an undo) is in reach by where it is drawn.
  const inReach = new Set(
    [...index.query(scene.near), ...placed.away()].filter((id) => {
      const rect = rectOf(id)
      return rect !== null && intersects(rect, scene.near)
    }),
  )

  return (
    <div
      ref={rootRef}
      className={`canvas${editing ? ' editing' : ''}${comparing ? ' comparing' : ''}${review ? ' reviewing' : ''}${onlyLiked ? ' only-liked' : ''}${mayEdit ? '' : ' read-only'}${panTool ? ' pan-tool' : ''}${port.picking ? ' picking' : ''}`}
      style={{ '--perspective': `${PERSPECTIVE}px` } as CSSProperties}
      {...pointerHandlers}
      onPointerDown={(e) => {
        if (!port.press(e)) pointerHandlers.onPointerDown(e)
      }}
      onPointerMove={(e) => {
        pointerHandlers.onPointerMove(e)
        const over = e.target as Element
        if (gestureRef.current) wires.hold()
        // On a wire's label the pointer is still on its wire, which keeps the label while it is used.
        if (!wiresShown || gestureRef.current || over.closest('.wire-label')) return
        wires.hover(over.closest('[data-node], button, .menu') ? null : local(e))
        wires.hoverCard(over.closest('[data-node]')?.getAttribute('data-node') ?? null)
      }}
      onPointerLeave={() => {
        wires.hover(null)
        wires.hoverCard(null)
      }}
      onClick={port.click}
      {...bring.handlers}
      onContextMenu={(e) => e.preventDefault()}
      onMouseUp={(e) => {
        // The mouse's back and forward buttons walk the camera's history, as they walk a browser's, and only that.
        if (e.button !== 3 && e.button !== 4) return
        e.preventDefault()
        if (inDepth || comparing || review) return
        if (e.button === 3) navigation.back()
        else navigation.forward()
      }}
    >
      <Ground view={view} wires={wires} />
      {/* Failed pieces' marks: in place, the world's would go off with the camera, and the screen's lie under the header. */}
      <div ref={setMarkTray} className="mount-marks" />
      <div ref={worldRef} className="world">
        <Mount id="canvas.world.frames" store={store} tray={markTray}>
          <FramesLayer
            frames={frames}
            rectOf={restOf}
            membersOf={membersOfFrame}
            selected={selected}
            nodes={doc.nodes}
            pulsed={pulsed}
            mayEdit={mayEdit}
            store={store}
          />
        </Mount>
        <Mount id="canvas.world.nodes" store={store} tray={markTray}>
          <NodesLayer
            writing={writing}
            store={store}
            view={view}
            doc={scene.doc}
            run={page?.making}
            state={looked}
            backend={backend}
            items={items}
            cards={cards}
            rectOf={restOf}
            hidden={hidden}
            selected={selected}
            solo={solo}
            open={openItem}
            moving={gesture?.kind === 'move' ? gesture.ids : []}
            near={inReach}
            zoom={zoom}
            settledZoom={settledZoom}
            actions={cardActions}
            editing={editing?.node ?? null}
            link={link}
            picking={port.picking && sources ? { node: port.picking.node, sources } : null}
            dropping={bring.dropping}
            arriving={bring.arriving}
            quiet={quiet}
            pulsed={pulsed}
            found={found}
            picks={picks}
          />
          {focus && (
            <Part id="page focus" at={focus.frame.node} tray={markTray}>
              <FocusScene
                store={store}
                doc={doc}
                focus={focus}
                shown={focused?.frame}
                run={page?.making}
                open={looking}
                leaving={!!editing && !editing.focused}
                kinds={steps}
                review={cardActions.review}
                openInput={openInput}
              />
            </Part>
          )}
        </Mount>
        <Mount id="canvas.world.bars" store={store} tray={markTray}>
          <BarsLayer
            store={store}
            draft={draft}
            notMade={notMade}
            making={making}
            drop={
              draft && (link?.target === DRAFT || bring.dropping?.into?.node === DRAFT)
                ? dropZones(pickDoc, backend, link, bring.dropping)
                : null
            }
            takes={
              draft && link
                ? socketsFor(draft.recipe.output)
                    .filter((r) => !connectBlocker(pickDoc, link.from, DRAFT, r, backend, link.rewire))
                    .join(' ')
                : null
            }
            changeDraft={changeDraft}
            finishDraft={(start, others, cost) => void finishDraft(start, others, cost)}
            cancelDraft={dropDraft}
            leaveDraft={escapeDraft}
            draftRun={draftRun}
            editing={editing?.focused ? null : page}
            byId={byId}
            gestures={gestureState}
          />
        </Mount>
      </div>
      {wiresShown && <WireLabels store={store} wires={wires} tiers={tiers} select={setEdgeSelected} />}
      {toolbar}
      {/* On a canvas with something on it to move round, while nothing takes it or the top's middle over; a phone's is
          moved by touch. */}
      {!narrow && !editing && !openNode && !review && !comparing && !port.picking && (items.length > 0 || cards.length > 0) && (
        <NavHint store={store} rootRef={rootRef} busy={!!draft || waiting || !!link || selected.size > 0} />
      )}
      {inspected && (
        <SidePart id="panel inspector" label="参数面板" at={'ids' in inspected ? inspected.ids.join(' ') : inspected.id} close={deselect}>
          <Inspector
            store={store}
            inspected={inspected}
            tiers={tiers}
            actions={cardActions}
            picks={picks}
            setPicks={(id, also) => setPicks((p) => ({ ...p, [id]: also }))}
            sweep={sweep}
            deselect={deselect}
            {...(mayEdit && inspected.kind === 'picture' && { editStep: (step: string | null) => enterEdit(inspected.id, step) })}
          />
        </SidePart>
      )}
      {choice.menu}
      {popped && popRect && (
        <PortPopover
          view={view}
          rect={popRect}
          role={popped.role}
          name={popName}
          max={popInput?.max}
          connected={Object.values(pickDoc.edges).filter((e) => e.to.node === popped.node && e.to.port === popped.role).length}
          blocker={
            popped.role === PROMPT
              ? popSpec?.prompt
                ? null
                : '当前工作流不接收提示词'
              : connectBlocker(pickDoc, null, popped.node, popped.role, backend)
          }
          pickWhy={
            sources?.size
              ? null
              : `画布上没有能连到「${popName ?? portName[popped.role]}」的${popped.role === PROMPT ? '提示词片段' : '图片'}`
          }
          {...(popped.node !== DRAFT && {
            add: () => {
              port.close()
              // A new text beside the picture, to write words in that go after its prompt and other pictures can take too.
              if (popped.role === PROMPT) {
                const text = act.textFor(store, popped.node)
                if (text === null) return
                setSelection(new Set([text]))
                store.set({ writeText: text })
                return
              }
              // The panel left of the port; what it adds, left of the picture it feeds, as a picture dropped on the port lands.
              const at = toScreen(view.camera, inputPort(popRect, popped.role))
              const world = { x: popRect.x - 160 - act.NODE_SIZE / 2, y: popRect.y + popRect.h / 2 }
              adding.add({ x: at.x - PANEL.w - 24, y: at.y - 24 }, { from: 'input', node: popped.node, role: popped.role }, world)
            },
            // Selected, the picture's inspector opens at its model, with the model chooser open, already selected or not.
            changeModel: () => {
              port.close()
              setSelection(new Set([popped.node]))
              chooseModel(store, popped.node)
            },
          })}
          pick={port.pick}
        />
      )}
      {port.picking && <PickBanner role={port.picking.role} name={popName} cancel={port.cancel} />}
      {/* Over the clusters, which the canvas's own layer stays under. */}
      {opened &&
        createPortal(
          opened.kind === 'add' ? (
            <AddPanel
              store={store}
              from={opened.from}
              at={opened.at}
              by={opened.by}
              room={toolbarRoom()}
              source={opened.from.from === 'canvas' ? null : onScreen(wiredFrom(opened.from.node))}
              others={opened.from.from === 'output' ? othersInView(opened.from.node) : []}
              solo={solo}
              canEdit={canEdit}
              close={adding.close}
              pick={(row) => adding.pick(opened, row)}
              pasteBlocked={adding.pasteBlocked}
            />
          ) : (
            <ContextMenu
              label={opened.kind === 'card' ? '这张图' : '这条线'}
              entries={opened.kind === 'card' ? adding.cardEntries(opened.node) : adding.wireEntries(opened.edge)}
              at={opened.at}
              room={view.viewport}
              close={adding.close}
            />
          ),
          document.body,
        )}
      <ScreenLayer
        store={store}
        view={view}
        markTray={markTray}
        empty={empty}
        drafting={draft !== null || waiting}
        navigation={navigation}
        showMinimap={!narrow && !editing}
        mapPictures={mapPictures}
        mapFrames={scene.map.frames}
        page={page}
        kinds={steps}
        focused={!!editing?.focused}
        to={editing?.from === 'board' ? '分镜' : editing?.from === 'edit' ? '剪辑' : '画布'}
        toggleDepth={depth ? edit.toggleDepth : undefined}
        fitEdit={edit.fitEdit}
        exitEdit={exitEdit}
        comparing={comparing}
        closeCompare={(id) => {
          setComparing(null)
          if (id) openDepth(id)
        }}
        reviewing={reviewing}
        rectOf={rectOf}
        marquee={gesture?.kind === 'marquee' ? gesture : null}
        marqueeRef={gestureState.marquee}
        starting={{
          able,
          // Emptied since, the canvas keeps the keys, for ⌘Z to bring back what went.
          fresh: !past.current.held,
          runKey: draftRun,
          make: (recipe, cost) => {
            startDraft(middle(), [], recipe)
            void finishDraft(true, [], cost)
          },
          wait: (prompt, ask) => {
            startDraft(middle(), [], act.newRecipe(store, prompt))
            awaitStart(store, ask)
          },
          script: () => store.set({ workspace: 'script', storyAt: center() }),
          board: () => store.set({ workspace: 'board', firstShot: true }),
          // In the middle of the window, as the add panel A opens does.
          add: () => {
            const { w, h } = view.viewport
            adding.pick({ kind: 'add', at: { x: w / 2, y: h / 2 }, world: center(), from: { from: 'canvas' } }, importRow)
          },
          paste: (e) => keys.paste(e),
        }}
      />
    </div>
  )
}
