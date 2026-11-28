import { useCallback, useContext, useEffect, useLayoutEffect, type RefObject } from 'react'
import { SkyContext } from '../../places/Stage'
import { framing, toWorld, worldTransform, type Camera, type Point, type Rect } from '../camera'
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
}

export interface CameraBinding {
  /** Where a pointer event is on screen, from the canvas's top-left corner. */
  local(e: { clientX: number; clientY: number }): Point
  /** The world point in the middle of the window. */
  center(): Point
}

/**
 * Keeps the world layer, the sky behind the stage and the viewport in step with the camera, and frames the pictures
 * once when the canvas first shows.
 */
export function useCameraBinding(b: Binding): CameraBinding {
  const { view, rootRef, worldRef, itemsRef, byId, projectsRef, layers } = b
  const sky = useContext(SkyContext)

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
        open && rect ? { rect, depth: open.depth, focus: open.focus, count: layers } : undefined,
      )
      world.style.setProperty('--inv', String(1 / view.camera.z))
      world.classList.toggle('far', view.camera.z < TITLES_GROW_BELOW)
      world.style.setProperty('--depth', String(open?.depth ?? 0))
      rootRef.current?.classList.toggle('in-depth', !!open)
      sky.follow(projectsRef.current.projectCamera())
    }
    apply()
    return view.subscribe(apply)
  }, [view, byId, worldRef, itemsRef, rootRef, projectsRef, layers, sky])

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

  return { local, center }
}
