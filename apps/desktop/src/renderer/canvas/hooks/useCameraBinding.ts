import { useCallback, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { SkyContext } from '../../places/Stage'
import { framing, toWorld, worldTransform, type Camera, type Point, type Rect, type Viewport } from '../camera'
import { focusTransform } from '../flight'
import { bounds } from '../geometry'
import { TITLES_GROW_BELOW } from '../lod'
import type { View } from '../view'

interface Binding {
  view: View
  rootRef: RefObject<HTMLDivElement | null>
  worldRef: RefObject<HTMLDivElement | null>
  /** The pictures as the canvas last rendered them, for the open picture's place and the first framing. */
  itemsRef: RefObject<ReadonlyMap<string, { rect: Rect }>>
  byId: ReadonlyMap<string, { rect: Rect }>
  /** The camera of the project, which the star field follows even while the library shows. */
  projectsRef: RefObject<{ projectCamera(): Camera }>
  /** How many cards the open picture's details have. */
  layers: number
  /** On the 2D canvas, how the camera looks into the picture open in depth; null on the old canvas, whose stack it opens. */
  focus?: FocusFrame | null
}

/** Where the 2D canvas's camera goes to look into a picture: about its middle, to a flat camera, tilting or not. */
export interface FocusFrame {
  node: string
  centre: Point
  to(viewport: Viewport): Camera
  tilted: boolean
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

/**
 * Keeps the world layer, the sky behind the stage and the viewport in step with the camera, and frames the pictures
 * once when the canvas first shows. The canvas is `in-depth` while a picture is open, and `moving` from a move of the
 * camera until it has been still for SETTLE_MS; the styles draw the world differently in each (shell.css).
 */
export function useCameraBinding(b: Binding): CameraBinding {
  const { view, rootRef, worldRef, itemsRef, byId, projectsRef, layers, focus } = b
  const sky = useContext(SkyContext)
  // The camera last applied, once the first framing has placed it: that framing is where the canvas starts, not a move.
  const placed = useRef<Camera | null>(null)
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined)
  // The --inv last written: 1 / the zoom it was written for.
  const inv = useRef(0)
  useEffect(() => () => clearTimeout(settle.current), [])

  // The world layer follows the camera every frame without React re-rendering the pictures. The pictures are read
  // through their ref; `byId` among the dependencies applies the camera again when the open one moves.
  useLayoutEffect(() => {
    const setInv = (world: HTMLDivElement) => {
      inv.current = 1 / view.camera.z
      world.style.setProperty('--inv', String(inv.current))
    }
    const apply = () => {
      const world = worldRef.current
      if (!world) return
      const open = view.open
      const rect = open ? itemsRef.current.get(open.node)?.rect : undefined
      world.style.transform =
        open?.swing && focus?.node === open.node
          ? focusTransform(view.camera, focus.to(view.viewport), focus.centre, open.depth, view.viewport, open.swing, focus.tilted)
          : worldTransform(
              view.camera,
              view.viewport,
              open && rect ? { rect, depth: open.depth, focus: open.focus, count: layers } : undefined,
            )
      world.classList.toggle('far', view.camera.z < TITLES_GROW_BELOW)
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
    return view.subscribe(apply)
  }, [view, byId, worldRef, itemsRef, rootRef, projectsRef, layers, focus, sky])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const resize = () => view.setViewport({ w: root.clientWidth, h: root.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    view.setCamera(framing(bounds([...itemsRef.current.values()].map((i) => i.rect)), view.viewport))
    placed.current = view.camera
    return () => observer.disconnect()
  }, [view, rootRef, itemsRef])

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
