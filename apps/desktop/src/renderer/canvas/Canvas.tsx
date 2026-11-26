/**
 * The one canvas the whole window is. Input follows design tools: two-finger scroll or the wheel pans, pinch or
 * Ctrl/⌘ + wheel zooms, dragging empty space selects, Space + drag or the middle button pans. Every gesture has a key or
 * a visible control too.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { frameBox, membersOf, readFrame } from '@picreation/kernel/shared/frame'
import { freshness, readImage } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { api } from '../bridge'
import { isLocalGpuBusy } from '../gpuBusy'
import { quietSparkles } from '../sparkle'
import { useKeymap, useWhenContext } from '../registry'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { clampZoom, PERSPECTIVE, toScreen, toWorld, zoomAt, type Camera, type Point, type Rect } from './camera'
import { copy } from './clipboard'
import { besides, cardRect, intersects, nodeRect } from './geometry'
import { incoming } from './incoming'
import { openDelivery } from '../chrome/ExportCard'
import { settle, type Awaiting } from './awaiting'
import { editFrame } from './EditLayer'
import { statusLine, type NodeActions } from './ImageNode'
import { LAYERS, type Flight } from './Layers'
import { BarsLayer } from './layers/BarsLayer'
import { EdgeEnds, EdgesLayer, lines } from './layers/EdgesLayer'
import { FramesLayer } from './layers/FramesLayer'
import { Library, useLibrary } from './library/Library'
import { NodesLayer } from './layers/NodesLayer'
import { ScreenLayer } from './layers/ScreenLayer'
import { createIndex } from './spatial'
import { Mount } from './Mount'
import { othersOf } from './RecipeBar'
import { useBringIn } from './hooks/useBringIn'
import { useCameraBinding } from './hooks/useCameraBinding'
import { useLinking } from './hooks/useLinking'
import { NOTHING, useGesture, usePointerGestures } from './hooks/usePointerGestures'
import { usePositionGlide } from './hooks/usePositionGlide'
import { useWheel } from './hooks/useWheel'
import { useCanvasKeys } from './useCanvasKeys'
import { useView, type View } from './view'

/** What the first picture is suggested to be, ready to send with Enter or change. */
const FIRST_PROMPT = '黄昏时分海边的灯塔，温暖的光线'
/** Room, in px, the editing layer keeps for its timeline below the picture and the step's settings beside it. */
const EDIT_BOTTOM = 150
const EDIT_SIDE = 380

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
  const gestureState = useGesture()
  const { gesture, gestureRef, pointer } = gestureState
  const [draft, setDraftState] = useState<act.Draft | null>(null)
  // Detail cards out of the open picture's stack, or on their way back into it.
  const [pulled, setPulled] = useState<Flight[]>([])
  const rootRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const [markTray, setMarkTray] = useState<HTMLDivElement | null>(null)
  const skyRef = useRef<HTMLCanvasElement>(null)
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

  useWheel({ view, store, rootRef, focusLayer, projectsRef, local })

  const { landing, socketUnder } = useLinking({ view, doc, backend, items, byId, hidden })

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
    draftWords: (at, text) => {
      setSelection(NOTHING)
      setDraft({ at, recipe: act.newRecipe(store, text), inputs: [] })
    },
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
      cancelDraft: () => setDraft(null),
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

  const ghost = draft ? draftRect(draft) : null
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
                changeDraft={changeDraft}
                finishDraft={(start, others) => void finishDraft(start, others)}
                cancelDraft={() => setDraft(null)}
                solo={solo}
                rectOf={rectOf}
                depth={!!openNode}
                still={!gesture}
                details={details}
                setDetails={setDetails}
                variant={variant}
                openDepth={openDepth}
                drawFrom={drawFrom}
                picks={picks}
                setPicks={setPicks}
                runModels={(id, others) => void runModels(id, others)}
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
        onStep={(step) => setEditing((e) => (e ? { ...e, step } : e))}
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
        onFirstPicture={() => {
          setSelection(NOTHING)
          const recipe = { ...act.newRecipe(store), prompt: FIRST_PROMPT }
          setDraft({ at: toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 - 40 }), recipe, inputs: [] })
        }}
      />
    </div>
  )
}
