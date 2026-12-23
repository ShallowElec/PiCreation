import { useCallback, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { SkyContext } from '../../places/Stage'
import { motionOff } from '../../motion'
import { ease, framing, toWorld, worldTransform, type Camera, type Point, type Rect, type Viewport } from '../camera'
import { focusTransform } from '../flight'
import { bounds } from '../geometry'
import { frameNameScale } from '../lod'
import type { View } from '../view'

interface Binding {
  view: View
  /** The folder of the project open. */
  project: string
  rootRef: RefObject<HTMLDivElement | null>
  worldRef: RefObject<HTMLDivElement | null>
  /** The pictures as the canvas last rendered them, for the first framing. */
  itemsRef: RefObject<ReadonlyMap<string, { rect: Rect }>>
  /** The camera of the project, which the star field follows even while the library shows. */
  projectsRef: RefObject<{ projectCamera(): Camera }>
  /** How the camera looks into the picture open in focus, while one is built. */
  focus: FocusFrame | null
}

/** Where the camera goes to look into a picture. */
export interface FocusFrame {
  node: string
  to(viewport: Viewport): Camera
}

export interface CameraBinding {
  /** Where a pointer event is on screen, from the canvas's top-left corner. */
  local(e: { clientX: number; clientY: number }): Point
  /** The world point in the middle of the window. */
  center(): Point
}

/** How long, in ms, the camera stays still before the canvas counts it as settled and stops being `moving`. */
const SETTLE_MS = 150
/** How far, as a factor either way, what keeps one size on screen may drift from that size while the camera moves. */
const DRIFT = 1.4
/** How long, in ms, the camera takes to ease to a new layout of the focus view open. */
const RELAYOUT_MS = 240

/**
 * Keeps the world layer, the sky behind the stage and the viewport in step with the camera, and frames the pictures when
 * the canvas first shows a project; from then on it opens where it was left. The canvas is `in-depth` while a picture is
 * open, and `moving` from a move of the camera until it has been still for SETTLE_MS; the styles draw the world
 * differently in each (shell.css).
 */
export function useCameraBinding(b: Binding): CameraBinding {
  const { view, project, rootRef, worldRef, itemsRef, projectsRef, focus } = b
  const sky = useContext(SkyContext)
  // The camera last applied, once the canvas has opened: where it starts, framed or as it was left, is no move.
  const placed = useRef<Camera | null>(null)
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined)
  // The --inv last written: 1 / the zoom it was written for.
  const inv = useRef(0)
  // The camera the open picture's focus view was last drawn from.
  const shownFocus = useRef<{ node: string; camera: Camera } | null>(null)
  useEffect(() => () => clearTimeout(settle.current), [])

  // The world layer follows the camera every frame without React re-rendering the pictures; a new focus frame, as when
  // the open picture moves, applies the camera again. One for the picture open and at rest, as when a run adds a result
  // to its view, eases from where the view was shown to the new layout instead of jumping there.
  useLayoutEffect(() => {
    const setInv = (world: HTMLDivElement) => {
      inv.current = 1 / view.camera.z
      world.style.setProperty('--inv', String(inv.current))
      world.style.setProperty('--name-scale', String(frameNameScale(view.camera.z)))
    }
    const before = shownFocus.current
    // Every change to the document lays the view out again, mostly to where it was: only a camera that moves eases.
    const moves = (a: Camera, b: Camera) => a.x !== b.x || a.y !== b.y || a.z !== b.z
    const from =
      before &&
      focus &&
      before.node === focus.node &&
      view.open?.node === focus.node &&
      view.open.depth >= 1 &&
      !motionOff() &&
      moves(before.camera, focus.to(view.viewport))
        ? before.camera
        : null
    const start = performance.now()
    const targetOf = (frame: FocusFrame): Camera => {
      const to = frame.to(view.viewport)
      const k = from ? ease(Math.min(1, (performance.now() - start) / RELAYOUT_MS)) : 1
      return k >= 1 || !from ? to : { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, z: from.z + (to.z - from.z) * k }
    }
    const apply = () => {
      const world = worldRef.current
      if (!world) return
      const open = view.open
      const target = open && focus?.node === open.node ? targetOf(focus) : null
      shownFocus.current = target && focus ? { node: focus.node, camera: target } : null
      world.style.transform = open && target ? focusTransform(view.camera, target, open.depth, view.viewport) : worldTransform(view.camera)
      world.style.setProperty('--depth', String(open?.depth ?? 0))
      const root = rootRef.current
      root?.classList.toggle('in-depth', !!open)
      const moved = placed.current !== null && placed.current !== view.camera
      if (placed.current) placed.current = view.camera
      if (moved && root) {
        root.classList.add('moving')
        clearTimeout(settle.current)
        settle.current = setTimeout(() => {
          settle.current = undefined
          root.classList.remove('moving')
          setInv(world)
        }, SETTLE_MS)
      }
      // While the camera moves, what keeps one size on screen grows and shrinks with the world, up to DRIFT, and takes
      // its size back once the camera settles: a new --inv on every frame of a zoom restyled and redrew all of it each
      // time, and none at all left lines a tenth as thick after a long zoom out.
      const drift = view.camera.z * inv.current
      if (settle.current === undefined || drift > DRIFT || drift < 1 / DRIFT) setInv(world)
      sky.follow(projectsRef.current.projectCamera())
    }
    apply()
    let frame = 0
    const step = () => {
      apply()
      if (performance.now() - start < RELAYOUT_MS) frame = requestAnimationFrame(step)
    }
    if (from) frame = requestAnimationFrame(step)
    const unsubscribe = view.subscribe(apply)
    return () => {
      cancelAnimationFrame(frame)
      unsubscribe()
    }
  }, [view, worldRef, rootRef, projectsRef, focus, sky])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const resize = () => view.setViewport({ w: root.clientWidth, h: root.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    if (view.framed !== project) {
      view.framed = project
      view.setCamera(framing(bounds([...itemsRef.current.values()].map((i) => i.rect)), view.viewport))
    }
    placed.current = view.camera
    return () => observer.disconnect()
  }, [view, project, rootRef, itemsRef])

  const local = useCallback(
    (e: { clientX: number; clientY: number }): Point => {
      const box = rootRef.current?.getBoundingClientRect()
      return { x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) }
    },
    [rootRef],
  )
  const center = useCallback((): Point => toWorld(view.camera, { x: view.viewport.w / 2, y: view.viewport.h / 2 }), [view])

  return { local, center }
}
