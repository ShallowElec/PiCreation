import { StarField } from '@picreation/starry'
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { fit, framing, toWorld, worldTransform, type Camera, type Point, type Rect } from '../camera'
import { bounds } from '../geometry'
import { LAYERS } from '../Layers'
import { TITLES_GROW_BELOW } from '../lod'
import type { View } from '../view'

interface Binding {
  view: View
  rootRef: RefObject<HTMLDivElement | null>
  worldRef: RefObject<HTMLDivElement | null>
  skyRef: RefObject<HTMLCanvasElement | null>
  /** The user wants the star field. */
  showSky: boolean
  /** A picture is being made on this machine's GPU: the star field stands still. */
  quiet: boolean
  /** The pictures as the canvas last rendered them, for the open picture's place and the first framing. */
  itemsRef: RefObject<ReadonlyMap<string, { rect: Rect }>>
  byId: ReadonlyMap<string, { rect: Rect }>
  cardById: ReadonlyMap<string, { rect: Rect }>
  /** The camera of the project, which the star field follows even while the library shows. */
  projectsRef: RefObject<{ projectCamera(): Camera }>
}

export interface CameraBinding {
  /** Where a pointer event is on screen, from the canvas's top-left corner. */
  local(e: { clientX: number; clientY: number }): Point
  /** The world point in the middle of the window. */
  center(): Point
  /** Glides the camera to fit the pictures and cards `ids`, or all of them when null. */
  fitTo(ids: Iterable<string> | null): void
}

/**
 * Keeps the world layer, the star field and the viewport in step with the camera, and frames the pictures once when
 * the canvas first shows.
 */
export function useCameraBinding(b: Binding): CameraBinding {
  const { view, rootRef, worldRef, skyRef, showSky, quiet, itemsRef, byId, cardById, projectsRef } = b
  const sky = useRef<StarField | null>(null)

  // The world layer follows the camera every frame without React re-rendering the pictures. The pictures are read
  // through their ref; `byId` among the dependencies applies the camera again when the open one moves.
  useLayoutEffect(() => {
    const apply = () => {
      const world = worldRef.current
      if (!world) return
      const open = view.open
      const rect = open ? itemsRef.current.get(open.node)?.rect : undefined
      world.style.transform = worldTransform(
        view.camera,
        view.viewport,
        open && rect ? { rect, depth: open.depth, focus: open.focus, count: LAYERS.length } : undefined,
      )
      world.style.setProperty('--inv', String(1 / view.camera.z))
      world.classList.toggle('far', view.camera.z < TITLES_GROW_BELOW)
      world.style.setProperty('--depth', String(open?.depth ?? 0))
      rootRef.current?.classList.toggle('in-depth', !!open)
      const behind = projectsRef.current.projectCamera()
      sky.current?.view(behind.x, behind.y, behind.z)
    }
    apply()
    return view.subscribe(apply)
  }, [view, byId, worldRef, itemsRef, rootRef, projectsRef])

  // The star field, when the user wants it; it starts where the camera is and follows it from then on.
  useEffect(() => {
    const canvas = skyRef.current
    if (!showSky || !canvas) return
    const field = new StarField(canvas, { band: true, parallax: 0.04 })
    sky.current = field
    const behind = projectsRef.current.projectCamera()
    field.view(behind.x, behind.y, behind.z)
    return () => {
      field.destroy()
      sky.current = null
    }
  }, [showSky, view, skyRef, projectsRef])

  // The sky stands still while a picture is made on this machine's GPU; one turned on meanwhile starts still.
  useEffect(() => {
    if (quiet) sky.current?.pause()
    else sky.current?.resume()
  }, [quiet, showSky])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const resize = () => view.setViewport({ w: root.clientWidth, h: root.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    view.setCamera(framing(bounds([...itemsRef.current.values()].map((i) => i.rect)), view.viewport))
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

  const fitTo = useCallback(
    (ids: Iterable<string> | null) => {
      const rects = ids
        ? [...ids].flatMap((id) => byId.get(id)?.rect ?? cardById.get(id)?.rect ?? [])
        : [...byId.values(), ...cardById.values()].map((i) => i.rect)
      const box = bounds(rects)
      if (box) view.glide(fit(box, view.viewport, 120, ids ? 2 : 1))
    },
    [byId, cardById, view],
  )

  return { local, center, fitTo }
}
