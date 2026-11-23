/**
 * The one canvas the whole window is. Input follows design tools: two-finger scroll or the wheel pans, pinch or
 * Ctrl/⌘ + wheel zooms, dragging empty space selects, Space + drag or the middle button pans. Every gesture has a key or
 * a visible control too.
 */
import { StarField } from '@picreation/starry'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { connectBlocker, freshness, readImage, roleName, roles, type Role } from '../../shared/image'
import * as act from '../actions'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { fit, toScreen, toWorld, worldTransform, zoomAt, type Point, type Rect } from './camera'
import { besides, bounds, edgePath, intersects, nodeRect, spanned, zoneAt } from './geometry'
import { ImageNode, type DropZones, type NodeActions } from './ImageNode'
import { Layers, LAYERS } from './Layers'
import { DraftBar, NodeBar, runLabel, statusOf } from './RecipeBar'
import { useView, type View } from './view'

type Gesture =
  | { kind: 'pan'; last: Point }
  | { kind: 'move'; ids: string[]; start: Point; delta: Point; moved: boolean }
  | { kind: 'marquee'; start: Point; now: Point; base: ReadonlySet<string> }
  | { kind: 'link'; from: string; start: Point; at: Point; target: string | null; zone: Role }

const NOTHING: ReadonlySet<string> = new Set()
/** Controls with clicks of their own: the canvas neither captures the pointer there nor treats a double-click as its own. */
const UI = 'button, input, textarea, select, label, .below, .bar, .ghost, .flyout, .corner, .hud, .edge-label, .menu'
/** How close, in screen pixels, a dragged line has to come to a picture to land on it. */
const SNAP = 36
/** Wheel travel, in pixels, that moves the camera one layer along an open picture's stack. */
const LAYER_STEP = 90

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
  const openNode = useView(view, (v) => v.open?.node ?? null)
  const layer = useView(view, (v) => v.open?.layer ?? null)
  const [selection, setSelection] = useState<ReadonlySet<string>>(NOTHING)
  const [edgeSelected, setEdgeSelected] = useState<string | null>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [draft, setDraftState] = useState<act.Draft | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const skyRef = useRef<HTMLCanvasElement>(null)
  const sky = useRef<StarField | null>(null)
  const space = useRef(false)
  const gestureRef = useRef<Gesture | null>(null)
  // The draft is read right after a field's blur has changed it, before React renders again.
  const draftRef = useRef<act.Draft | null>(null)

  const items = useMemo(
    () =>
      Object.values(doc.nodes).flatMap((node) => {
        const p = readImage(node)
        return p ? [{ node, p, rect: nodeRect(node, p) }] : []
      }),
    [doc],
  )
  const byId = useMemo(() => new Map(items.map((i) => [i.node.id, i])), [items])
  const itemsRef = useRef(byId)
  itemsRef.current = byId
  // The open picture was deleted, by undo for instance: there is nothing left to look into.
  useEffect(() => {
    if (openNode && !byId.has(openNode)) view.setOpen(null)
  }, [openNode, byId, view])
  const selected = useMemo(() => new Set([...selection].filter((id) => byId.has(id))), [selection, byId])
  const solo = selected.size === 1 ? [...selected][0] : null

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
  /** Makes the drafted picture. Leaving a draft with words in it keeps them as a picture not run yet; an empty one goes. */
  const finishDraft = useCallback(
    async (start: boolean) => {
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
      const id = await act.createPicture(store, d, start)
      if (id) setSelection(new Set([id]))
    },
    [store, setDraft],
  )
  const startDraft = useCallback(
    (at: Point, inputs: act.Draft['inputs'] = []) => {
      setSelection(NOTHING)
      setDraft({ at, recipe: act.newRecipe(store), inputs })
    },
    [store, setDraft],
  )

  const rectOf = useCallback(
    (id: string): Rect | null => {
      const item = byId.get(id)
      if (!item) return null
      const g = gesture
      if (g?.kind === 'move' && g.ids.includes(id)) return { ...item.rect, x: item.rect.x + g.delta.x, y: item.rect.y + g.delta.y }
      return item.rect
    },
    [byId, gesture],
  )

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
        open && rect ? { rect, depth: open.depth, focus: open.focus } : undefined,
      )
      world.style.setProperty('--inv', String(1 / view.camera.z))
      world.style.setProperty('--depth', String(open?.depth ?? 0))
      rootRef.current?.classList.toggle('in-depth', !!open)
      sky.current?.view(view.camera.x, view.camera.y, view.camera.z)
    }
    apply()
    return view.subscribe(apply)
  }, [view, items])

  useEffect(() => {
    const root = rootRef.current
    const canvas = skyRef.current
    if (!root || !canvas) return
    sky.current = new StarField(canvas, { band: true, parallax: 0.04 })
    const resize = () => view.setViewport({ w: root.clientWidth, h: root.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    // First view: everything in sight, or the world's origin in the middle of an empty canvas.
    const all = bounds([...itemsRef.current.values()].map((i) => i.rect))
    view.setCamera(all ? fit(all, view.viewport) : { x: view.viewport.w / 2, y: view.viewport.h / 2, z: 1 })
    return () => {
      observer.disconnect()
      sky.current?.destroy()
    }
  }, [view])

  // A bar that opens partly off screen, or under the corner buttons, brings the camera along until it is all in sight.
  // Only once per opening: the bar shows when the press that selected the picture ends, and later pans are the user's.
  const drafting = draft !== null
  const still = gesture === null
  const barChecked = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = drafting ? 'draft' : (solo ?? null)
    if (key === null) barChecked.current = null
    if (barChecked.current === key) return
    const bar = rootRef.current?.querySelector('.bar')?.getBoundingClientRect()
    if (!bar) return
    barChecked.current = key
    const { w, h } = view.viewport
    const margin = { side: 24, bottom: 64 }
    const dx = Math.max(0, bar.right - (w - margin.side)) || Math.min(0, bar.left - margin.side)
    const dy = Math.max(0, bar.bottom - (h - margin.bottom))
    if (dx || dy) view.glide({ ...view.camera, x: view.camera.x - dx, y: view.camera.y - dy }, 240)
  }, [solo, drafting, still, view])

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
      cancel: (id) => void window.picreation.cancel(id),
    }),
    [store],
  )
  const variant = useCallback(
    (id: string) => void act.createVariant(store, id).then((created) => created && setSelection(new Set([created]))),
    [store],
  )
  const openDepth = useCallback(
    (id: string) => {
      if (readImage(store.state.doc.nodes[id])?.recipe) view.openDepth(id, 1)
    },
    [store, view],
  )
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
  const focusLayer = useCallback(
    (i: number) => {
      view.focusLayer(Math.max(0, Math.min(LAYERS.length - 1, i)))
    },
    [view],
  )

  // Wheel and trackpad. Registered by hand because React's wheel listener is passive and cannot stop the page zooming.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let travel = 0
    const wheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.flyout, .menu')) return
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : 1
      const zoom = e.ctrlKey || e.metaKey
      if (view.open) {
        // In depth the wheel travels along the stack, and pinching out leaves it.
        if (zoom) {
          if (e.deltaY > 0) view.closeDepth()
          return
        }
        travel += e.deltaY * unit
        if (Math.abs(travel) >= LAYER_STEP) {
          focusLayer(view.open.layer + Math.sign(travel))
          travel = 0
        }
        return
      }
      travel = 0
      if (zoom) {
        const dy = Math.max(-60, Math.min(60, e.deltaY * unit))
        view.setCamera(zoomAt(view.camera, local(e), Math.exp(-dy * 0.012)))
        return
      }
      const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX
      const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY
      view.setCamera({ ...view.camera, x: view.camera.x - dx * unit, y: view.camera.y - dy * unit })
    }
    root.addEventListener('wheel', wheel, { passive: false })
    return () => root.removeEventListener('wheel', wheel)
  }, [view, focusLayer])

  /** The picture a line dragged to `at` (screen) lands on, and which third of it. */
  const landing = (from: string, at: Point, clientX: number, clientY: number): { target: string | null; zone: Role } => {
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
    return { target, zone: rect ? zoneAt(rect, world.y) : 'reference' }
  }

  const pointerDown = (e: React.PointerEvent) => {
    const target = e.target as Element
    if (target.closest(UI)) return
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
    if (e.button === 1 || (e.button === 0 && space.current)) {
      e.preventDefault()
      rootRef.current?.setPointerCapture(e.pointerId)
      track({ kind: 'pan', last: at })
      return
    }
    if (e.button !== 0) return
    rootRef.current?.setPointerCapture(e.pointerId)
    setEdgeSelected(null)
    const port = target.closest('[data-port]')?.getAttribute('data-port')
    if (port) {
      track({ kind: 'link', from: port, start: at, at: toWorld(view.camera, at), target: null, zone: 'reference' })
      return
    }
    const id = target.closest('[data-node]')?.getAttribute('data-node')
    if (id) {
      let ids = selected
      if (e.shiftKey) {
        ids = new Set(selected)
        if (ids.has(id)) ids.delete(id)
        else ids.add(id)
      } else if (!selected.has(id)) ids = new Set([id])
      setSelection(ids)
      if (ids.has(id)) track({ kind: 'move', ids: [...ids], start: at, delta: { x: 0, y: 0 }, moved: false })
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
    const g = gestureRef.current
    if (!g) return
    const at = local(e)
    if (g.kind === 'pan') {
      view.setCamera({ ...view.camera, x: view.camera.x + at.x - g.last.x, y: view.camera.y + at.y - g.last.y })
      track({ ...g, last: at })
    } else if (g.kind === 'move') {
      const moved = g.moved || Math.hypot(at.x - g.start.x, at.y - g.start.y) > 3
      track({ ...g, moved, delta: moved ? { x: (at.x - g.start.x) / view.camera.z, y: (at.y - g.start.y) / view.camera.z } : g.delta })
    } else if (g.kind === 'marquee') {
      const box = spanned(toWorld(view.camera, g.start), toWorld(view.camera, at))
      const hit = items.filter((i) => intersects(box, i.rect)).map((i) => i.node.id)
      setSelection(new Set([...g.base, ...hit]))
      track({ ...g, now: at })
    } else {
      track({ ...g, at: toWorld(view.camera, at), ...landing(g.from, at, e.clientX, e.clientY) })
    }
  }

  const pointerUp = (e: React.PointerEvent) => {
    const g = gestureRef.current
    track(null)
    if (!g) return
    if (g.kind === 'move' && g.moved) {
      void act.move(
        g.ids.flatMap((id) => {
          const item = byId.get(id)
          return item ? [{ id, position: { x: item.node.position.x + g.delta.x, y: item.node.position.y + g.delta.y } }] : []
        }),
      )
    }
    if (g.kind === 'link') {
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
    const id = target.closest('[data-node]')?.getAttribute('data-node')
    if (id) openDepth(id)
    else startDraft(toWorld(view.camera, local(e)))
  }

  // Keys. Typing in a field keeps its keys, except Escape.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const typing = isTyping(e.target)
      if (e.key === 'Escape') {
        if (draftRef.current) setDraft(null)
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
        else if (mod && e.key === 'Enter') void act.run(store, [view.open.node])
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (edgeSelected) void act.disconnect(edgeSelected).then(() => setEdgeSelected(null))
        else if (selected.size) void act.remove([...selected])
      } else if (mod && e.key === 'Enter') {
        e.preventDefault()
        void act.run(store, [...selected])
      } else if (e.key === 'Enter' && solo) {
        openDepth(solo)
      } else if (mod && key === 'd') {
        e.preventDefault()
        if (solo) variant(solo)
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
    const paste = (e: ClipboardEvent) => {
      if (isTyping(e.target)) return
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'))
      if (files.length) void act.importFiles(files, center())
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('paste', paste)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('paste', paste)
    }
  })

  const drop = (e: React.DragEvent) => {
    e.preventDefault()
    const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'))
    if (files.length) void act.importFiles(files, toWorld(view.camera, local(e)))
  }

  const ghost = draft ? draftRect(draft) : null
  const edges = [
    ...Object.values(doc.edges).flatMap((edge) => {
      const a = rectOf(edge.from.node)
      const b = rectOf(edge.to.node)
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
          blockers: Object.fromEntries(roles.map((r) => [r, connectBlocker(doc, link.from, link.target ?? '', r)])) as Record<
            Role,
            string | null
          >,
        }
      : null
  const marquee = gesture?.kind === 'marquee' ? spanned(gesture.start, gesture.now) : null
  const soloRect = solo && !openNode && !draft ? rectOf(solo) : null
  const openItem = openNode ? byId.get(openNode) : undefined

  return (
    <div
      ref={rootRef}
      className="canvas"
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onPointerUp={pointerUp}
      onPointerCancel={() => track(null)}
      onDoubleClick={doubleClick}
      onDragOver={(e) => e.preventDefault()}
      onDrop={drop}
    >
      <canvas ref={skyRef} className="sky" aria-hidden="true" />
      <div ref={worldRef} className="world">
        <svg className="edges" width="1" height="1" aria-hidden="true">
          {edges.map(({ id, a, b, role, real }) => {
            const d = edgePath(a, b, role)
            return (
              <g key={id} data-edge={real ? id : undefined} className={`${edgeSelected === id ? 'selected' : ''}${real ? '' : ' pending'}`}>
                {real && <path className="hit" d={d} />}
                <path className="line" d={d} />
                <path className="flow" d={d} />
              </g>
            )
          })}
          {link && linkFrom && <path className="line preview" d={edgePath(linkFrom, linkTo ?? link.at, linkTo ? link.zone : undefined)} />}
        </svg>
        {edges
          .filter((e) => e.real && (edgeSelected === e.id || selected.has(e.from) || selected.has(e.to)))
          .map(({ id, a, b, role }) => {
            const y = b.y + (b.h * (roles.indexOf(role) + 0.5)) / 3
            return (
              <span key={id} className="edge-label" style={{ left: (a.x + a.w + b.x) / 2, top: (a.y + a.h / 2 + y) / 2 }}>
                {roleName[role]}
                <button onClick={() => void act.disconnect(id).then(() => setEdgeSelected(null))} title="断开这条线（Delete）">
                  断开
                </button>
              </span>
            )
          })}
        {items.map(({ node, p }) => {
          const id = node.id
          const rect = rectOf(id)
          if (!rect) return null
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
              drop={link?.target === id ? zones : null}
              actions={actions}
            />
          )
        })}
        {openItem && layer !== null && <Layers store={store} id={openItem.node.id} rect={openItem.rect} focused={layer} />}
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
                create={(start) => void finishDraft(start)}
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
              onVariant={() => variant(solo)}
              onOpen={() => openDepth(solo)}
              onDraw={() => drawFrom(solo)}
            />
          </div>
        )}
      </div>
      {marquee && <div className="marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />}
      {openItem && layer !== null && (
        <DepthHud
          name={openItem.p.name}
          status={statusOf(runs.get(openItem.node.id), freshness(doc, openItem.node.id))?.text ?? '画面和配方一致'}
          busy={['queued', 'running'].includes(runs.get(openItem.node.id)?.state ?? '')}
          runText={runLabel(runs.get(openItem.node.id), freshness(doc, openItem.node.id))}
          layer={layer}
          onLayer={focusLayer}
          onRun={() => void act.run(store, [openItem.node.id])}
          onCancel={() => void window.picreation.cancel(openItem.node.id)}
        />
      )}
      {items.length === 0 && !draft && (
        <div className="empty">
          <p>双击任意处，新建一张图</p>
          <p className="hint">或者把图片拖进来、粘贴进来</p>
        </div>
      )}
    </div>
  )
}

/** What stays put on screen while a picture is open: which picture, its state, its run, and the way along the stack. */
function DepthHud(props: {
  name: string
  status: string
  busy: boolean
  runText: string
  layer: number
  onLayer(i: number): void
  onRun(): void
  onCancel(): void
}) {
  return (
    <div className="hud">
      <div className="hud-top">
        <span className="name">{props.name}</span>
        <span className="quiet-inline">{props.status}</span>
        {props.busy ? (
          <button className="pill" onClick={props.onCancel}>
            取消
          </button>
        ) : (
          <button className="pill primary" onClick={props.onRun}>
            {props.runText}
          </button>
        )}
      </div>
      <nav className="hud-layers" aria-label="层">
        {LAYERS.map((name, i) => (
          <button key={name} aria-current={i === props.layer} onClick={() => props.onLayer(i)}>
            <span>{String(i + 1).padStart(2, '0')}</span> {name}
          </button>
        ))}
      </nav>
    </div>
  )
}
