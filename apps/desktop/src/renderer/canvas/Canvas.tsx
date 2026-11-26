/**
 * The one canvas the whole window is. Input follows design tools: two-finger scroll or the wheel pans, pinch or
 * Ctrl/⌘ + wheel zooms, dragging empty space selects, Space + drag or the middle button pans. Every gesture has a key or
 * a visible control too.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { frameBox, membersOf, readFrame } from '@picreation/kernel/shared/frame'
import { freshness, readImage } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { isLocalGpuBusy } from '../gpuBusy'
import { quietSparkles } from '../sparkle'
import { useKeymap, useWhenContext } from '../registry'
import { useStore, type Store } from '../store'
import { PERSPECTIVE, toScreen, toWorld, zoomAt } from './camera'
import { copy } from './clipboard'
import { cardRect, intersects, nodeRect } from './geometry'
import { incoming } from './incoming'
import { openDelivery } from '../chrome/ExportCard'
import { editFrame } from './EditLayer'
import { statusLine } from './ImageNode'
import { BarsLayer } from './layers/BarsLayer'
import { EdgeEnds, EdgesLayer, lines } from './layers/EdgesLayer'
import { FramesLayer } from './layers/FramesLayer'
import { Library, useLibrary } from './library/Library'
import { NodesLayer } from './layers/NodesLayer'
import { ScreenLayer } from './layers/ScreenLayer'
import { createIndex } from './spatial'
import { Mount } from './Mount'
import { useBringIn } from './hooks/useBringIn'
import { useCameraBinding } from './hooks/useCameraBinding'
import { useDepthCards } from './hooks/useDepthCards'
import { useDraft } from './hooks/useDraft'
import { useEditing, useEditMode } from './hooks/useEditMode'
import { useLinking } from './hooks/useLinking'
import { NOTHING, useGesture, usePointerGestures } from './hooks/usePointerGestures'
import { usePositionGlide } from './hooks/usePositionGlide'
import { useWheel } from './hooks/useWheel'
import { useCanvasKeys } from './useCanvasKeys'
import { useView, type View } from './view'

/** What the first picture is suggested to be, ready to send with Enter or change. */
const FIRST_PROMPT = '黄昏时分海边的灯塔，温暖的光线'

export function Canvas({ store, view }: { store: Store; view: View }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  const backend = useStore(store, (s) => s.backend)
  const openNode = useView(view, (v) => v.open?.node ?? null)
  const layer = useView(view, (v) => v.open?.layer ?? null)
  const [selection, setSelection] = useState<ReadonlySet<string>>(NOTHING)
  const [edgeSelected, setEdgeSelected] = useState<string | null>(null)
  const gestureState = useGesture()
  const { gesture, gestureRef, pointer } = gestureState
  const rootRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const [markTray, setMarkTray] = useState<HTMLDivElement | null>(null)
  const skyRef = useRef<HTMLCanvasElement>(null)

  const editState = useEditing()
  const { editing, editingRef, setEditing } = editState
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
  /** Nodes drawn as neither a picture nor a frame, such as one whose plugin is missing: each is a card that says why. */
  const cards = useMemo(
    () => Object.values(doc.nodes).flatMap((node) => (byId.has(node.id) || readFrame(node) ? [] : [{ node, rect: cardRect(node) }])),
    [doc, byId],
  )
  const cardById = useMemo(() => new Map(cards.map((c) => [c.node.id, c])), [cards])
  const index = useMemo(() => createIndex([...items, ...cards].map((i) => ({ id: i.node.id, rect: i.rect }))), [items, cards])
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
  const membersOfFrame = useCallback(
    (id: string) => membersOf(doc, id, (n) => byId.get(n.id)?.rect ?? cardById.get(n.id)?.rect ?? null),
    [doc, byId, cardById],
  )
  /** Pictures and cards inside a folded frame, with the frame: they are not shown, and lines to them end at the frame. */
  const hidden = useMemo(() => {
    const inside = new Map<string, string>()
    for (const { node, f } of frames) if (f.collapsed) for (const id of membersOfFrame(node.id)) inside.set(id, node.id)
    return inside
  }, [frames, membersOfFrame])
  const selected = useMemo(
    () => new Set([...selection].filter((id) => byId.has(id) || frameById.has(id) || cardById.has(id))),
    [selection, byId, frameById, cardById],
  )

  // The part of the world in view, coarsely: the key changes only when the view moves by half of itself or the zoom
  // changes by half a step, so pictures far out of view are dropped without re-rendering on every frame of a pan.
  const region = useView(view, (v) => {
    const cell = Math.max(v.viewport.w, v.viewport.h) / v.camera.z / 2
    return `${Math.floor(-v.camera.x / v.camera.z / cell)},${Math.floor(-v.camera.y / v.camera.z / cell)},${Math.round(Math.log2(v.camera.z) * 2)}`
  })
  /** The zoom in half steps, for choosing the width of a picture's thumbnail, or its full file. */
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
  const mapPictures = useMemo(() => [...items, ...cards].filter((i) => !hidden.has(i.node.id)).map((i) => i.rect), [items, cards, hidden])
  const mapFrames = useMemo(() => frames.map((f) => f.box), [frames])
  // Selected pictures stand out on the map; a selected frame would cover its pictures, so it does not.
  const mapSelected = useMemo(
    () => [...selected].flatMap((id) => (hidden.has(id) ? [] : (byId.get(id)?.rect ?? cardById.get(id)?.rect ?? []))),
    [selected, byId, cardById, hidden],
  )
  const only = selected.size === 1 ? [...selected][0] : undefined
  /** The one selected picture, if what is selected is one picture. */
  const solo = only && byId.has(only) ? only : null
  const soloFrame = only && frameById.has(only) ? only : null

  const drafts = useDraft({
    store,
    runs,
    byId,
    selection,
    setSelection,
    elsewhere: !!(openNode || editing || comparing),
    compare: setComparing,
  })
  const { draft, draftRef, ghost, startDraft, finishDraft, cancelDraft, runPicture } = drafts

  const placed = usePositionGlide(view, gestureRef, gesture, { byId, frameById, cardById })
  const { rectOf } = placed

  const projects = useLibrary(store, view, doc, () => {
    // The depth view has its own camera swing; the library waits for it to close.
    if (view.open) return false
    if (draftRef.current) void finishDraft(false)
    setEditing(null)
    setComparing(null)
    setSelection(NOTHING)
    setEdgeSelected(null)
    return true
  })
  const projectsRef = useRef(projects)
  projectsRef.current = projects

  const showSky = useStore(store, (s) => s.preferences.sky)
  // While a picture is made on this machine's GPU, the decoration stands still: the specks and the looping CSS
  // animations (on the page's root, so the corners stop too); the camera binding stills the sky.
  const quiet = useStore(store, (s) => isLocalGpuBusy(s.runs.values(), s.doc.nodes, s.backend))
  useEffect(() => {
    quietSparkles(quiet)
    document.documentElement.classList.toggle('gpu-busy', quiet)
  }, [quiet])

  const { local, center, fitTo } = useCameraBinding({
    view,
    rootRef,
    worldRef,
    skyRef,
    showSky,
    quiet,
    itemsRef,
    byId,
    cardById,
    projectsRef,
  })

  const { actions, variant, details, setDetails, openDepth, enterEdit, exitEdit, chooseStep, drawFrom } = useEditMode({
    store,
    view,
    state: editState,
    rootRef,
    itemsRef,
    items,
    byId,
    solo,
    drafting: draft !== null,
    still: gesture === null,
    setSelection,
    startDraft,
  })

  const { pulled, back, focusLayer } = useDepthCards({ view, openNode, layer })

  useWheel({ view, store, rootRef, focusLayer, projectsRef, local })

  const { landing, socketUnder } = useLinking({ view, doc, backend, items, byId, hidden })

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
    draftWords: (at, text) => startDraft(at, [], act.newRecipe(store, text)),
    socketUnder,
    local,
  })

  // The ✦ row and other menus test their `when` against what the canvas is in, as its keys do.
  const [inDepth, inLibrary, anySelected, inEdit] = [openNode !== null, projects.shown, selected.size > 0, editing !== null]
  useLayoutEffect(() => {
    store.set({ focus: { depth: inDepth, library: inLibrary, selection: anySelected, edit: inEdit } })
  }, [store, inDepth, inLibrary, anySelected, inEdit])
  const keymap = useKeymap(store)
  const context = useWhenContext(store)
  const space = useCanvasKeys(
    {
      keymap,
      context,
      runCommand: act.runPluginCommand,
      comparing: comparing !== null,
      drafting: draft !== null,
      editing: inEdit,
      depth: inDepth,
      library: inLibrary,
      cancelDraft,
      exitEdit,
      closeDepth: () => view.closeDepth(),
      leaveLibrary: () => store.set({ library: false }),
      deselect: () => {
        setSelection(NOTHING)
        setEdgeSelected(null)
      },
      handlers: {
        undo: () => void act.undo(),
        redo: () => void act.redo(),
        // The digit's place on the keyboard: that is what the binding matched.
        layer: (e) => focusLayer(Number(e.code.at(-1)) - 1),
        layerDown: () => view.open && focusLayer(view.open.layer + 1),
        layerUp: () => view.open && focusLayer(view.open.layer - 1),
        runOpen: () => view.open && runPicture(view.open.node),
        remove: () => {
          if (edgeSelected) void act.disconnect(edgeSelected).then(() => setEdgeSelected(null))
          else if (selected.size) void act.remove([...selected])
        },
        run: () => {
          if (solo) runPicture(solo)
          else void act.run(store, [...selected])
        },
        openDepth: () => solo && openDepth(solo),
        compare: () => compareSelected(),
        onlyLiked: () => store.set({ onlyLiked: !store.state.onlyLiked }),
        like: () => {
          // Liked if any was not: one key both marks a selection and, pressed again, clears it.
          const ids = [...selected].filter((i) => byId.has(i))
          const all = ids.every((i) => {
            const p = byId.get(i)?.p
            return p?.results[p.current]?.liked
          })
          void act.like(store, ids, !all)
        },
        export: () => openDelivery(store, 'export', [...selected]),
        variant: () => solo && variant(solo),
        group: () => groupSelected(),
        ungroup: () => {
          const ungroup = [...selected].filter((i) => frameById.has(i))
          if (ungroup.length) void act.remove(ungroup)
        },
        selectAll: () => setSelection(new Set([...items, ...cards].map((i) => i.node.id))),
        fitAll: () => fitTo(null),
        fitSelection: () => fitTo(selected.size ? selected : null),
        zoomReset: () => view.glide(zoomAt(view.camera, toScreen(view.camera, center()), 1 / view.camera.z)),
        zoomIn: () => view.glide(zoomAt(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, 1.5), 200),
        zoomOut: () => view.glide(zoomAt(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, 1 / 1.5), 200),
        library: () => store.set({ library: !store.state.library }),
        openIsland: () => {
          const island = projects.islands.find((i) => i.project.dir === projects.selected)
          if (island) projects.open(island)
        },
      },
      // Pictures go to the clipboard as text, so a copy can be pasted into another project.
      copy: (e, cut) => {
        if (view.open || projects.shown) return
        const copied = copy(doc, selected, store.state.project.dir)
        if (!copied || !e.clipboardData) return
        e.preventDefault()
        const text = JSON.stringify(copied)
        e.clipboardData.setData('text/plain', text)
        // One picture also goes as an image, for chat apps and image editors; pasting here still takes the pictures.
        const [only] = copied.nodes
        if (only && copied.nodes.length === 1) void act.copyImage(store, only.key, text).catch(act.failed)
        if (cut) void act.remove(copied.nodes.map((n) => n.key))
      },
      paste: (e) => {
        const data = e.clipboardData
        if (bring.busyElsewhere() || !data) return
        const what = incoming([...data.files], (type) => data.getData(type))
        if (!what) return
        e.preventDefault()
        bring.bringIn(what, pointer.current ? toWorld(view.camera, pointer.current) : center())
      },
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
    selected,
    setSelection,
    setEdgeSelected,
    items,
    cards,
    frames,
    byId,
    cardById,
    frameById,
    membersOfFrame,
    hidden,
    index,
    landing,
    dragOut: bring,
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

  const showsStatus = (id: string) => {
    const p = byId.get(id)?.p
    return !!p && statusLine(p, runs.get(id), freshness(doc, id)) !== null
  }

  const edges = lines(doc, hidden, rectOf, draft, ghost)
  const link = gesture?.kind === 'link' ? gesture : null
  const openItem = openNode ? byId.get(openNode) : undefined
  // The index knows where the document has each picture; one drawn away from there while it moves (dragged, just
  // dropped, gliding back after an undo) is in reach by where it is drawn.
  const inReach = new Set(
    [...index.query(near), ...placed.away()].filter((id) => {
      const rect = rectOf(id)
      return rect !== null && intersects(rect, near)
    }),
  )

  return (
    <div
      ref={rootRef}
      className={`canvas${editing ? ' editing' : ''}${comparing ? ' comparing' : ''}${onlyLiked ? ' only-liked' : ''}${projects.shown ? ' in-library' : ''}`}
      style={{ perspective: PERSPECTIVE }}
      {...pointerHandlers}
      {...bring.handlers}
      onContextMenu={(e) => e.preventDefault()}
    >
      {showSky && <canvas ref={skyRef} className="sky" aria-hidden="true" />}
      {/* The world layers' marks, which their own place would carry off with the camera. */}
      <div ref={setMarkTray} className="mount-marks" />
      <div ref={worldRef} className="world">
        {projects.shown ? (
          <Mount id="canvas.world.library" store={store} tray={markTray}>
            <Library library={projects} zoom={zoom} />
          </Mount>
        ) : (
          <>
            <Mount id="canvas.world.frames" store={store} tray={markTray}>
              <FramesLayer frames={frames} rectOf={rectOf} membersOf={membersOfFrame} selected={selected} byId={byId} />
            </Mount>
            <Mount id="canvas.world.edges" store={store} tray={markTray}>
              <EdgesLayer
                store={store}
                edges={edges}
                link={link}
                rectOf={rectOf}
                edgeSelected={edgeSelected}
                selected={selected}
                zoom={zoom}
                depth={!!openNode}
              />
            </Mount>
            <Mount id="canvas.world.nodes" store={store} tray={markTray}>
              <NodesLayer
                store={store}
                doc={doc}
                runs={runs}
                backend={backend}
                items={items}
                cards={cards}
                rectOf={rectOf}
                hidden={hidden}
                selected={selected}
                solo={solo}
                open={openItem}
                layer={layer}
                moving={gesture?.kind === 'move' ? gesture.ids : []}
                near={inReach}
                zoom={zoom}
                actions={actions}
                editing={editing?.node ?? null}
                link={link}
                dropping={bring.dropping}
                pulled={pulled}
                ghost={ghost}
                quiet={quiet}
              />
            </Mount>
            <Mount id="canvas.world.adornments" store={store} tray={markTray}>
              <EdgeEnds edges={edges} link={link} depth={!!openNode} />
            </Mount>
            <Mount id="canvas.world.bars" store={store} tray={markTray}>
              <BarsLayer
                store={store}
                view={view}
                draft={draft}
                ghost={ghost}
                changeDraft={drafts.changeDraft}
                finishDraft={(start, others) => void finishDraft(start, others)}
                cancelDraft={cancelDraft}
                solo={solo}
                rectOf={rectOf}
                depth={!!openNode}
                still={!gesture}
                details={details}
                setDetails={setDetails}
                variant={variant}
                openDepth={openDepth}
                drawFrom={drawFrom}
                picks={drafts.picks}
                setPicks={drafts.setPicks}
                runModels={(id, others) => void drafts.runModels(id, others)}
                editing={editing}
                byId={byId}
                guides={gesture?.kind === 'move' ? gesture.guides : null}
                selected={selected}
                hidden={hidden}
                showsStatus={showsStatus}
                soloFrame={soloFrame ? frameById.get(soloFrame) : undefined}
                membersOf={membersOfFrame}
                group={groupSelected}
                compare={compareSelected}
              />
            </Mount>
          </>
        )}
      </div>
      <ScreenLayer
        store={store}
        view={view}
        doc={doc}
        runs={runs}
        empty={items.length === 0 && cards.length === 0 && !projects.shown}
        depth={!!openNode}
        drafting={draft !== null}
        showMinimap={showMinimap && !projects.shown}
        mapPictures={mapPictures}
        mapFrames={mapFrames}
        mapSelected={mapSelected}
        editing={editing}
        onStep={chooseStep}
        exitEdit={exitEdit}
        comparing={comparing}
        closeCompare={() => setComparing(null)}
        rectOf={rectOf}
        marquee={gesture?.kind === 'marquee' ? gesture : null}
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
