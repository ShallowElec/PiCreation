/**
 * The one canvas the whole window is. Input follows design tools: two-finger scroll or the wheel pans, pinch or
 * Ctrl/⌘ + wheel zooms, dragging empty space selects, Space + drag or the middle button pans. On a touch screen it
 * follows phones: a finger on empty space pans, two pinch, a double tap is a double-click and a long press the right
 * button. Every gesture has a key or a visible control too. A page whose token may not edit pans, zooms, selects, opens
 * and compares, and nothing it does changes the project.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { connectBlocker, freshness, readImage, roles, runnableModels, type Role } from '@picreation/kernel/shared/image'
import type { Cell } from '@picreation/kernel/shared/sweep'
import * as act from '../actions'
import { useSearchHits } from '../chrome/SearchPanel'
import { isLocalGpuBusy } from '../gpuBusy'
import { quietSparkles } from '../sparkle'
import { useEditSteps, useKeymap, useWhenContext } from '../registry'
import { useNarrow } from '../narrow'
import { holds, useStore, type Store } from '../store'
import { PERSPECTIVE, toWorld } from './camera'
import { intersects } from './geometry'
import { masking } from './EditLayer'
import { Ground } from './Ground'
import { statusLine } from './ImageNode'
import { useDetailLayers } from './Layers'
import { BarsLayer } from './layers/BarsLayer'
import { EdgeEnds, EdgesLayer, lines, type Line } from './layers/EdgesLayer'
import { FramesLayer } from './layers/FramesLayer'
import { Library, useLibrary } from './library/Library'
import { NodesLayer } from './layers/NodesLayer'
import { CardTiers } from './lod'
import { ScreenLayer } from './layers/ScreenLayer'
import { blockState } from './minimapModel'
import { Mount } from './Mount'
import { PortPopover, WireLabels } from './Ports'
import { useBringIn } from './hooks/useBringIn'
import { useCameraBinding } from './hooks/useCameraBinding'
import { useDepthCards } from './hooks/useDepthCards'
import { useDraft } from './hooks/useDraft'
import { useEditing, useEditMode } from './hooks/useEditMode'
import { useLinking } from './hooks/useLinking'
import { useGesture, usePointerGestures } from './hooks/usePointerGestures'
import { usePositionGlide } from './hooks/usePositionGlide'
import { useReview } from './hooks/useReview'
import { comparableOf, NOTHING, useScene } from './hooks/useScene'
import { useWheel } from './hooks/useWheel'
import type { Navigation } from './navigation'
import { keyHandlers, useCanvasKeys } from './useCanvasKeys'
import { useView, type View } from './view'
import { useViewChannel } from './viewReport'
import { Wires } from './wires'

/** What the first picture is suggested to be, ready to send with Enter or change. */
const FIRST_PROMPT = '黄昏时分海边的灯塔，温暖的光线'
/** Zoom `z` rounded to half steps, so what follows it changes only every half step, not on every frame of a zoom. */
const halfStep = (z: number) => 2 ** (Math.round(Math.log2(z) * 2) / 2)

export function Canvas({ store, view, navigation }: { store: Store; view: View; navigation: Navigation }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  const backend = useStore(store, (s) => s.backend)
  const openNode = useView(view, (v) => v.open?.node ?? null)
  const layer = useView(view, (v) => v.open?.layer ?? null)
  // Set only through the `setSelection` that useDraft hands back, which counts each selection, so that a picture the
  // kernel makes late does not undo it.
  const [selection, setSelectionState] = useState<ReadonlySet<string>>(NOTHING)
  const [edgeSelected, setEdgeSelected] = useState<string | null>(null)
  const gestureState = useGesture()
  const { gesture, gestureRef, pointer } = gestureState
  const rootRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const [markTray, setMarkTray] = useState<HTMLDivElement | null>(null)
  /** Where a phone's recipe bar is docked, along the bottom of the screen, out of the camera's reach. */
  const [dock, setDock] = useState<HTMLDivElement | null>(null)
  const narrow = useNarrow()
  const [tiers] = useState(() => new CardTiers())
  const canvas2d = useStore(store, (s) => s.preferences.canvas2d)
  const [wires] = useState(() => new Wires())
  /** The empty input port whose popover is open, and the one picking the picture to feed it on the canvas. */
  const [portPop, setPortPop] = useState<{ node: string; role: Role } | null>(null)
  const [picking, setPicking] = useState<{ node: string; role: Role } | null>(null)

  const editState = useEditing()
  const { editing, editingRef, setEditing } = editState
  /** The pictures being compared side by side, in canvas order; null when not comparing. */
  const [comparing, setComparing] = useState<string[] | null>(null)
  const comparingRef = useRef<unknown>(comparing)
  /**
   * The first-run star map: shown when this project has no picture yet and nothing can make one, which is known once
   * the backends have started; it hides itself when done. A person who can already make pictures needs only the
   * empty canvas's hint.
   */
  const starting = useStore(store, (s) => !!s.backend.starting)
  const [onboarding, setOnboarding] = useState<boolean | null>(null)
  useEffect(() => {
    if (onboarding !== null || starting) return
    const { backend, doc } = store.state
    const empty = !Object.values(doc.nodes).some((n) => (readImage(n)?.results.length ?? 0) > 0)
    setOnboarding(empty && runnableModels(backend).length === 0)
  }, [starting, onboarding, store])

  const steps = useEditSteps(store)
  const scene = useScene(doc, editing, selection, view, steps)
  const { items, byId, cards, cardById, frames, frameById, membersOfFrame, hidden, index, selected, solo, soloFrame } = scene
  const itemsRef = useRef(byId)
  itemsRef.current = byId
  const reviewing = useReview(store, itemsRef)
  const { review, reviewRef } = reviewing
  // A stack reviewed covers the canvas as pictures compared do: nothing is pasted or dropped under it.
  comparingRef.current = comparing ?? review
  // The open picture was deleted, by undo for instance: there is nothing left to look into.
  useEffect(() => {
    if (openNode && !byId.has(openNode)) view.setOpen(null)
  }, [openNode, byId, view])
  /** The zoom in half steps, for the level of detail of pictures and of the tags on lines. */
  const zoom = useView(view, (v) => halfStep(v.camera.z))
  /**
   * The settled zoom in half steps, for choosing the width of a picture's thumbnail, or its full file: a zoom in
   * progress loads no size of a picture that it passes straight by.
   */
  const settledZoom = useView(view, (v) => halfStep(v.settledZoom))
  const onlyLiked = useStore(store, (s) => s.onlyLiked)
  // A page that may not edit shows no sockets, line labels or resize handles, as its gestures change nothing.
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))

  const {
    draft,
    draftRef,
    setSelection,
    ghost,
    changeDraft,
    cancelDraft,
    startDraft,
    finishDraft,
    picks,
    setPicks,
    runModels,
    runPicture,
  } = useDraft({
    store,
    runs,
    byId,
    selection,
    setSelection: setSelectionState,
    elsewhere: !!(openNode || editing || comparing || review),
    compare: setComparing,
  })

  /** The lines as last rendered, which the glide redraws to whatever it moves. */
  const linesRef = useRef<readonly Line[]>([])
  const placed = usePositionGlide(view, gestureRef, { byId, frameById, cardById }, worldRef, linesRef, wires.changed)
  const { rectOf, restOf } = placed

  const projects = useLibrary(store, view, doc, () => {
    // The depth view has its own camera swing; the library waits for it to close.
    if (view.open) return false
    if (draftRef.current) void finishDraft(false)
    setEditing(null)
    setComparing(null)
    reviewing.closed()
    setSelection(NOTHING)
    setEdgeSelected(null)
    return true
  })
  const projectsRef = useRef(projects)
  projectsRef.current = projects

  // While a picture is made on this machine's GPU, the decoration stands still: the specks and the looping CSS
  // animations (on the page's root, so the corners stop too); the stage stills the sky.
  const quiet = useStore(store, (s) => isLocalGpuBusy(s.runs.values(), s.doc.nodes, s.backend))
  useEffect(() => {
    quietSparkles(quiet)
    document.documentElement.classList.toggle('gpu-busy', quiet)
  }, [quiet])

  const layers = useDetailLayers(store).length
  const { local, center } = useCameraBinding({
    view,
    rootRef,
    worldRef,
    itemsRef,
    byId,
    projectsRef,
    layers,
  })

  const edit = useEditMode({
    store,
    view,
    state: editState,
    rootRef,
    itemsRef,
    items,
    byId,
    solo,
    ghost,
    still: gesture === null,
    setSelection,
    startDraft,
    steps,
  })
  const { actions, variant, details, setDetails, openDepth, enterEdit, canEdit, exitEdit, chooseStep, drawFrom } = edit

  const { pulled, back, focusLayer } = useDepthCards({ view, openNode, layer, layers })
  // A window that turns into a phone's shows the details as the bar's tabs, so a stack open in depth folds back.
  useEffect(() => {
    if (narrow) view.closeDepth()
  }, [narrow, view])

  useWheel({ view, store, rootRef, focusLayer, projectsRef, local })

  const { landing, socketUnder } = useLinking({ view, doc, backend, items, byId, hidden, ports: canvas2d })

  const bring = useBringIn({
    store,
    view,
    doc,
    items,
    byId,
    rootRef,
    projectsRef,
    editingRef,
    comparingRef,
    draftRef,
    setSelection,
    draft: (at, recipe) => startDraft(at, [], recipe),
    socketUnder,
    local,
  })

  // A and the rail's ＋ start a new picture in the middle of the window, where nothing else holds the canvas.
  const adding = useStore(store, (s) => s.openAdd)
  useEffect(() => {
    if (!adding) return
    store.set({ openAdd: false })
    if (!view.open && !projectsRef.current.shown && !editingRef.current && !comparingRef.current) startDraft(center())
  }, [adding, store, view, editingRef, startDraft, center])
  const panTool = useStore(store, (s) => s.preferences.canvas2d && s.tool === 'pan')

  const projectDir = useStore(store, (s) => s.project.dir)
  useLayoutEffect(() => navigation.setScope(projects.shown ? null : projectDir), [navigation, projects.shown, projectDir])
  useLayoutEffect(() => {
    navigation.places = {
      all: () => [...byId.values(), ...cardById.values()].map((i) => i.rect),
      selected: () => [...selected].flatMap((id) => byId.get(id)?.rect ?? cardById.get(id)?.rect ?? frameById.get(id)?.box ?? []),
      groups: () => frames.map((f) => f.box),
    }
  }, [navigation, byId, cardById, frameById, frames, selected])
  useViewChannel({
    store,
    view,
    navigation,
    selected,
    rectOf,
    compare: (ids) => {
      const shown = comparableOf(ids, itemsRef.current)
      if (shown.length >= 2) setComparing(shown)
    },
    covered: () =>
      projectsRef.current.shown ? 'library' : view.open || editingRef.current || draftRef.current || reviewRef.current ? 'scene' : null,
  })
  const pulsed = useView(view, (v) => v.pulsed)
  const hits = useSearchHits(store)
  const found = useMemo(() => hits && new Set(hits.map((h) => h.node)), [hits])
  const mapPictures = useMemo(
    () => scene.map.pictures.map((p) => ({ ...p, state: blockState(runs.get(p.id), selected.has(p.id)) })),
    [scene.map.pictures, runs, selected],
  )

  /** Makes a sweep grid beside picture `id`, then glides to it with its frame selected, whose bar runs it again. */
  const sweep = (id: string, cells: Cell[], title: string) =>
    void act.createSweep(store, id, cells, title).then((made) => {
      if (!made) return
      setSelection(new Set([made.frame]))
      navigation.goTo(made.box)
    })

  const compareSelected = () => {
    if (scene.comparable.length >= 2) setComparing(scene.comparable)
  }

  /** Puts the selected pictures in a new frame around them, and selects it. */
  const groupSelected = () => {
    const rects = [...selected].flatMap((i) => byId.get(i)?.rect ?? [])
    if (rects.length) void act.group(store, rects).then((frame) => frame && setSelection(new Set([frame])))
  }

  /** Tidies the selection: the one frame selected, or the pictures and frames selected, or else everything. */
  const tidySelected = () => act.tidy(store.state.doc, soloFrame ? { frame: soloFrame } : selected.size ? { ids: [...selected] } : 'canvas')

  // The ✦ row and other menus test their `when` against what the canvas is in, as its keys do.
  const [inDepth, inLibrary, anySelected, inEdit, inMask, inReview] = [
    openNode !== null,
    projects.shown,
    selected.size > 0,
    editing !== null,
    !!editing && masking(readImage(doc.nodes[editing.node]), editing.step, steps),
    review !== null,
  ]
  useLayoutEffect(() => {
    store.set({ focus: { depth: inDepth, library: inLibrary, selection: anySelected, edit: inEdit, mask: inMask, review: inReview } })
  }, [store, inDepth, inLibrary, anySelected, inEdit, inMask, inReview])
  const keymap = useKeymap(store)
  const context = useWhenContext(store)
  const space = useCanvasKeys(
    {
      keymap,
      context,
      comparing: comparing !== null,
      drafting: draft !== null,
      editing: inEdit,
      depth: inDepth,
      library: inLibrary,
      reviewing: inReview,
      cancelDraft,
      exitEdit,
      closeReview: reviewing.commands.close,
      ...keyHandlers({
        store,
        view,
        doc,
        scene,
        projects,
        edgeSelected,
        setEdgeSelected,
        setSelection,
        focusLayer,
        runPicture,
        openDepth,
        variant,
        moveStep: edit.moveChosen,
        holdCompare: edit.holdCompare,
        compare: compareSelected,
        review: reviewing.commands,
        group: groupSelected,
        tidy: tidySelected,
        navigation,
        center,
        pointer,
        bring,
      }),
    },
    rootRef,
  )

  const pointerHandlers = usePointerGestures({
    state: gestureState,
    store,
    view,
    doc,
    rootRef,
    local,
    projects,
    placed,
    space,
    editingRef,
    draftRef,
    finishDraft,
    startDraft,
    enterEdit,
    focusLayer,
    scene,
    setSelection,
    setEdgeSelected,
    landing,
    wireAt: (at) => (canvas2d ? wires.at(at) : null),
    dragOut: bring,
  })

  // A wire being drawn moves outside React; the ground draws it again with every move.
  useEffect(() => gestureState.subscribe(() => gestureRef.current?.kind === 'link' && wires.changed()), [gestureState, gestureRef, wires])
  useEffect(() => {
    if (!portPop && !picking) return
    // Before the canvas's own keys, for which Escape would also drop the selection.
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setPortPop(null)
      setPicking(null)
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [portPop, picking])

  const showsStatus = (id: string) => {
    const p = byId.get(id)?.p
    return !!p && statusLine(p, runs.get(id), freshness(doc, id)) !== null
  }

  // The world's layers draw things where the document has them; the glide shifts what moves (usePositionGlide).
  const edges = lines(doc, hidden, restOf, draft, ghost)
  linesRef.current = edges
  // The 2D canvas's wires are hidden as the old canvas's lines are: in depth, editing one picture, comparing, reviewing.
  const wiresShown = canvas2d && !openNode && !editing && !comparing && !review && !projects.shown
  useLayoutEffect(() =>
    wires.set({
      lines: wiresShown ? edges : [],
      rectOf,
      selected,
      wire: edgeSelected,
      drawing: () => (gestureRef.current?.kind === 'link' ? gestureRef.current : null),
      tierOf: tiers.of,
    }),
  )
  const link = gesture?.kind === 'link' ? gesture : null
  const popRect = portPop && byId.get(portPop.node)?.rect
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
      className={`canvas${editing ? ' editing' : ''}${comparing ? ' comparing' : ''}${review ? ' reviewing' : ''}${onlyLiked ? ' only-liked' : ''}${projects.shown ? ' in-library' : ''}${mayEdit ? '' : ' read-only'}${panTool ? ' pan-tool' : ''}${picking ? ' picking' : ''}`}
      style={{ '--perspective': `${PERSPECTIVE}px` } as CSSProperties}
      {...pointerHandlers}
      onPointerDown={(e) => {
        const over = e.target as Element
        if (portPop && !over.closest('.port-pop')) setPortPop(null)
        if (!picking) return pointerHandlers.onPointerDown(e)
        // Picking a picture for an empty port: the press picks it, or anything else puts picking away.
        e.preventDefault()
        const id = over.closest('[data-node]')?.getAttribute('data-node')
        if (id && id !== picking.node) void act.connect(store, id, picking.node, picking.role)
        setPicking(null)
      }}
      onPointerMove={(e) => {
        pointerHandlers.onPointerMove(e)
        const over = e.target as Element
        // On a wire's label the pointer is still on its wire, which keeps the label while it is used.
        if (!wiresShown || gestureRef.current || over.closest('.wire-label')) return
        wires.hover(over.closest('[data-node], button, .menu') ? null : local(e))
      }}
      onPointerLeave={() => {
        pointerHandlers.onPointerLeave()
        wires.hover(null)
      }}
      onClick={(e) => {
        // An empty input port of a card opens what feeds it.
        const port = (e.target as Element).closest('[data-port-in]')
        const node = port?.closest('[data-node]')?.getAttribute('data-node')
        const role = roles.find((r) => r === port?.getAttribute('data-port-in'))
        if (node && role && mayEdit) setPortPop({ node, role })
      }}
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
      <Ground store={store} view={view} wires={wires} />
      {/* The world layers' marks, which their own place would carry off with the camera. */}
      <div ref={setMarkTray} className="mount-marks" />
      <div ref={worldRef} className="world">
        {projects.shown ? (
          <Mount id="canvas.world.library" store={store} tray={markTray}>
            <Library library={projects} zoom={settledZoom} />
          </Mount>
        ) : (
          <>
            <Mount id="canvas.world.frames" store={store} tray={markTray}>
              <FramesLayer frames={frames} rectOf={restOf} membersOf={membersOfFrame} selected={selected} byId={byId} pulsed={pulsed} />
            </Mount>
            <Mount id="canvas.world.edges" store={store} tray={markTray}>
              {/* The 2D canvas draws its wires on the ground. */}
              {!canvas2d && (
                <EdgesLayer
                  store={store}
                  edges={edges}
                  link={link}
                  rectOf={rectOf}
                  edgeSelected={edgeSelected}
                  selected={selected}
                  zoom={zoom}
                  depth={!!openNode}
                  near={scene.near}
                />
              )}
            </Mount>
            <Mount id="canvas.world.nodes" store={store} tray={markTray}>
              <NodesLayer
                store={store}
                view={view}
                tiers={tiers}
                doc={doc}
                runs={runs}
                backend={backend}
                items={items}
                cards={cards}
                rectOf={restOf}
                hidden={hidden}
                selected={selected}
                solo={solo}
                open={openItem}
                layer={layer}
                moving={gesture?.kind === 'move' ? gesture.ids : []}
                near={inReach}
                zoom={zoom}
                settledZoom={settledZoom}
                actions={actions}
                editing={editing?.node ?? null}
                link={link}
                picking={picking}
                dropping={bring.dropping}
                pulled={pulled}
                ghost={ghost}
                quiet={quiet}
                pulsed={pulsed}
                found={found}
              />
            </Mount>
            <Mount id="canvas.world.adornments" store={store} tray={markTray}>
              {!canvas2d && <EdgeEnds edges={edges} link={link} depth={!!openNode} />}
            </Mount>
            <Mount id="canvas.world.bars" store={store} tray={markTray}>
              <BarsLayer
                store={store}
                view={view}
                tiers={tiers}
                draft={draft}
                ghost={ghost}
                changeDraft={changeDraft}
                finishDraft={(start, others) => void finishDraft(start, others)}
                cancelDraft={cancelDraft}
                solo={solo}
                rectOf={restOf}
                depth={!!openNode}
                still={!gesture}
                details={details}
                setDetails={setDetails}
                variant={variant}
                openDepth={openDepth}
                drawFrom={drawFrom}
                edit={(id) => (canEdit(id) ? () => enterEdit(id) : undefined)}
                picks={picks}
                setPicks={setPicks}
                runModels={(id, others) => void runModels(id, others)}
                sweep={sweep}
                editing={editing}
                byId={byId}
                gestures={gestureState}
                selected={selected}
                hidden={hidden}
                showsStatus={showsStatus}
                soloFrame={soloFrame ? frameById.get(soloFrame) : undefined}
                membersOf={membersOfFrame}
                group={groupSelected}
                compare={compareSelected}
                tidy={tidySelected}
                review={(id) => reviewing.commands.open([id])}
                dock={narrow ? dock : null}
              />
            </Mount>
          </>
        )}
      </div>
      <div ref={setDock} className="bar-dock" />
      {wiresShown && <WireLabels store={store} wires={wires} tiers={tiers} select={setEdgeSelected} />}
      {portPop && popRect && (
        <PortPopover
          view={view}
          rect={popRect}
          role={portPop.role}
          blocker={connectBlocker(doc, null, portPop.node, portPop.role, backend)}
          add={() => {
            setPortPop(null)
            // Left of the picture it feeds, as a picture dropped on the port lands.
            startDraft({ x: popRect.x - 160 - act.NODE_SIZE / 2, y: popRect.y + popRect.h / 2 }, [], undefined, portPop)
          }}
          pick={() => {
            setPortPop(null)
            setPicking(portPop)
          }}
          changeModel={() => {
            setPortPop(null)
            setSelection(new Set([portPop.node]))
          }}
        />
      )}
      <ScreenLayer
        store={store}
        view={view}
        doc={doc}
        runs={runs}
        empty={items.length === 0 && cards.length === 0 && !projects.shown}
        depth={!!openNode}
        drafting={draft !== null}
        navigation={navigation}
        showMinimap={!projects.shown && !narrow}
        mapPictures={mapPictures}
        mapFrames={scene.map.frames}
        editing={editing}
        onStep={chooseStep}
        onHold={edit.holdCompare}
        exitEdit={exitEdit}
        comparing={comparing}
        closeCompare={() => setComparing(null)}
        reviewing={reviewing}
        rectOf={rectOf}
        marquee={gesture?.kind === 'marquee' ? gesture : null}
        marqueeRef={gestureState.marquee}
        open={openItem}
        pulled={pulled}
        world={worldRef.current}
        back={back}
        onboarding={!projects.shown && onboarding}
        onboardingDone={() => setOnboarding(false)}
        onFirstPicture={() =>
          startDraft(toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 - 40 }), [], {
            ...act.newRecipe(store),
            prompt: FIRST_PROMPT,
          })
        }
      />
    </div>
  )
}
