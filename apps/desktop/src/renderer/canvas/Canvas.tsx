/**
 * The one canvas the whole window is. Input follows design tools: two-finger scroll or the wheel pans, pinch or
 * Ctrl/⌘ + wheel zooms, dragging empty space selects, Space + drag or the middle button pans. Every gesture has a key or
 * a visible control too.
 */
import { StarField } from '@picreation/starry'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { freshness, inputEdges, readImage, roleName, roles, connectBlocker, type Role } from '../../shared/image'
import * as act from '../actions'
import { isEnter } from '../keys'
import { useStore, type Store } from '../store'
import { toWorld, worldTransform, zoomAt, fit, toScreen, type Point, type Rect } from './camera'
import { Editor } from './Editor'
import { bounds, edgePath, intersects, nodeRect, spanned } from './geometry'
import { ImageNode, type NodeActions } from './ImageNode'
import { useView, type View } from './view'

type Gesture =
  | { kind: 'pan'; last: Point }
  | { kind: 'move'; ids: string[]; start: Point; delta: Point; moved: boolean }
  | { kind: 'marquee'; start: Point; now: Point; base: ReadonlySet<string> }
  | { kind: 'link'; from: string; at: Point; over: string | null }

const NOTHING: ReadonlySet<string> = new Set()
/** Controls with clicks of their own: the canvas neither captures the pointer there nor treats a double-click as its own. */
const UI = 'button, input, textarea, select, label, .below, .flyout, .editor, .chooser, .corner'
const NO_INPUTS: { role: Role; name: string }[] = []

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

export function Canvas({ store, view }: { store: Store; view: View }) {
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  const backend = useStore(store, (s) => s.backend)
  const openNode = useView(view, (v) => v.open?.node ?? null)
  const sheet = useView(view, (v) => v.open?.sheet ?? null)
  const [selection, setSelection] = useState<ReadonlySet<string>>(NOTHING)
  const [edgeSelected, setEdgeSelected] = useState<string | null>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [writer, setWriter] = useState<Point | null>(null)
  const [chooser, setChooser] = useState<{ from: string; to: string; at: Point } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const skyRef = useRef<HTMLCanvasElement>(null)
  const sky = useRef<StarField | null>(null)
  const space = useRef(false)
  const gestureRef = useRef<Gesture | null>(null)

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
      world.style.transform = worldTransform(view.camera, view.viewport, open && rect ? { rect, depth: open.depth } : undefined)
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
      variant: (id) => void act.createVariant(store, id).then((created) => created && setSelection(new Set([created]))),
      open: (id) => view.openDepth(id),
      setCurrent: (id, index) => void act.setCurrent(id, index),
      rename: (id, name) => void act.rename(id, name),
    }),
    [store, view],
  )

  // Wheel and trackpad. Registered by hand because React's wheel listener is passive and cannot stop the page zooming.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const wheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.editor, .flyout')) return
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : 1
      const zoom = e.ctrlKey || e.metaKey
      if (view.open) {
        if (zoom && e.deltaY > 0) view.closeDepth()
        return
      }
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
  }, [view])

  const pointerDown = (e: React.PointerEvent) => {
    const target = e.target as Element
    if (target.closest(UI)) return
    setChooser(null)
    const at = local(e)
    if (view.open) {
      const open = view.open
      const sheetEl = target.closest(`[data-node="${open.node}"] [data-sheet]`)
      if (sheetEl) {
        const index = Number(sheetEl.getAttribute('data-sheet'))
        view.setOpen({ ...open, sheet: open.sheet === index ? null : index })
      } else if (open.sheet !== null) view.setOpen({ ...open, sheet: null })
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
      track({ kind: 'link', from: port, at: toWorld(view.camera, at), over: null })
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
      const under = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-node]')?.getAttribute('data-node') ?? null
      track({ ...g, at: toWorld(view.camera, at), over: under === g.from ? null : under })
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
    if (g.kind === 'link' && g.over) setChooser({ from: g.from, to: g.over, at: local(e) })
  }

  const doubleClick = (e: React.MouseEvent) => {
    // The pointer was captured by the canvas on press, which retargets the click there; ask what is really under it.
    const target = document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element)
    if (target.closest(UI) || view.open) return
    const id = target.closest('[data-node]')?.getAttribute('data-node')
    if (id) {
      if (readImage(doc.nodes[id])?.recipe) view.openDepth(id)
      return
    }
    setSelection(NOTHING)
    setWriter(toWorld(view.camera, local(e)))
  }

  // Keys. Typing in a field keeps its keys, except Escape.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const typing = isTyping(e.target)
      if (e.key === 'Escape') {
        if (chooser) setChooser(null)
        else if (writer) setWriter(null)
        else if (view.open?.sheet != null) view.setOpen({ ...view.open, sheet: null })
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
        if (['1', '2', '3'].includes(e.key)) view.setOpen({ ...view.open, sheet: Number(e.key) - 1 })
        else if (mod && e.key === 'Enter') void act.run(store, [view.open.node])
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (edgeSelected) void act.disconnect(edgeSelected).then(() => setEdgeSelected(null))
        else if (selected.size) void act.remove([...selected])
      } else if (mod && e.key === 'Enter') {
        e.preventDefault()
        void act.run(store, [...selected])
      } else if (e.key === 'Enter' && solo && readImage(doc.nodes[solo])?.recipe) {
        view.openDepth(solo)
      } else if (mod && key === 'd') {
        e.preventDefault()
        if (solo) actions.variant(solo)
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

  const edges = Object.values(doc.edges).flatMap((edge) => {
    const a = rectOf(edge.from.node)
    const b = rectOf(edge.to.node)
    const role = roles.find((r) => r === edge.to.port)
    return a && b && role ? [{ edge, a, b, role }] : []
  })
  const link = gesture?.kind === 'link' ? gesture : null
  const linkFrom = link ? rectOf(link.from) : null
  const linkTo = link?.over ? rectOf(link.over) : null
  const marquee = gesture?.kind === 'marquee' ? spanned(gesture.start, gesture.now) : null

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
          {edges.map(({ edge, a, b }) => {
            const d = edgePath(a, b)
            return (
              <g key={edge.id} data-edge={edge.id} className={edgeSelected === edge.id ? 'selected' : ''}>
                <path className="hit" d={d} />
                <path className="line" d={d} />
                <path className="flow" d={d} />
              </g>
            )
          })}
          {link && linkFrom && <path className="line preview" d={edgePath(linkFrom, linkTo ?? link.at)} />}
        </svg>
        {edges
          .filter(({ edge }) => edgeSelected === edge.id || selected.has(edge.from.node) || selected.has(edge.to.node))
          .map(({ edge, a, b, role }) => (
            <span key={edge.id} className="edge-label" style={{ left: (a.x + a.w + b.x) / 2, top: (a.y + a.h / 2 + b.y + b.h / 2) / 2 }}>
              {roleName[role]}
            </span>
          ))}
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
              sheet={open ? sheet : null}
              dropTarget={link?.over === id}
              inputs={
                open ? inputEdges(doc, id).map(({ edge, role }) => ({ role, name: byId.get(edge.from.node)?.p.name ?? '?' })) : NO_INPUTS
              }
              backend={backend}
              actions={actions}
            />
          )
        })}
        {writer && (
          <Writer
            at={writer}
            onDone={(text) => {
              setWriter(null)
              if (text) void act.createFromPrompt(store, text, writer).then((id) => id && setSelection(new Set([id])))
            }}
          />
        )}
      </div>
      {marquee && <div className="marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />}
      {chooser && (
        <div className="chooser" style={{ left: chooser.at.x, top: chooser.at.y }}>
          <span>把「{byId.get(chooser.from)?.p.name}」作为</span>
          {roles.map((role: Role) => {
            const blocker = connectBlocker(doc, chooser.from, chooser.to, role)
            return (
              <button
                key={role}
                disabled={!!blocker}
                title={blocker ?? undefined}
                onClick={() => {
                  setChooser(null)
                  void act.connect(store, chooser.from, chooser.to, role)
                }}
              >
                {roleName[role]}
              </button>
            )
          })}
        </div>
      )}
      {items.length === 0 && !writer && (
        <div className="empty">
          <p>双击任意处，写一句描述</p>
          <p className="hint">或者把图片拖进来、粘贴进来</p>
        </div>
      )}
      {openNode && sheet !== null && <Editor store={store} view={view} node={openNode} sheet={sheet} root={rootRef} />}
    </div>
  )
}

/** The line that appears where the user double-clicked; Enter makes a picture there, Escape or an empty line leaves. */
function Writer({ at, onDone }: { at: Point; onDone: (text: string) => void }) {
  // Enter and the blur that follows when the line goes away must not both make a picture.
  const done = useRef(false)
  const finish = (text: string) => {
    if (done.current) return
    done.current = true
    onDone(text)
  }
  return (
    <div className="writer" style={{ left: at.x, top: at.y }}>
      <input
        autoFocus
        placeholder="写一句描述，回车生成"
        onKeyDown={(e) => {
          if (isEnter(e)) finish(e.currentTarget.value.trim())
          if (e.key === 'Escape') finish('')
        }}
        onBlur={(e) => finish(e.currentTarget.value.trim())}
      />
    </div>
  )
}
