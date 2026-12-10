/**
 * Where the library puts each project, and how its camera relates to a project's. The library is the sky above the
 * open project: each project is an island, a card the shape of the box around its pictures, all of one size so the
 * grid reads at a glance. Each island stands on the foot of its cell of the grid, so the names under a row of islands
 * line up whatever their shapes. The open project's island is in the cell at the origin and the others round it,
 * those opened last nearest. A project's pictures map onto its island by one scale and shift, so a camera over the
 * project and a camera over the library can show the same thing, and the canvas swaps one for the other without
 * anything moving.
 */
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import type { Camera, Point, Rect } from '../camera'

/** The longer side of every island, in library units. */
const ISLAND = 1000
/** From one island's middle to the next: an island and a gap of half of one. */
const PITCH = ISLAND * 1.5

/**
 * What an island of a project without pictures stands for: about what its page first shows, an empty canvas round its
 * middle, so a flight into such an island ends on that page as it loads.
 */
const EMPTY: Rect = { x: -480, y: -300, w: 960, h: 600 }

export interface Island {
  project: ProjectSummary
  /** Where it lies in the library. */
  rect: Rect
  /** The box, in the project's own units, that maps onto `rect`. */
  content: Rect
}

const hasArea = (r: Rect) => r.w > 0 && r.h > 0

/** Where an island lies and what it stands for, whichever project it is. */
export type Placed = Pick<Island, 'rect' | 'content'>

/** The place of an island whose project's pictures fill `bounds`, centred on `at`. */
function placed(bounds: Rect, at: Point): Placed {
  const content = hasArea(bounds) ? bounds : EMPTY
  const k = ISLAND / Math.max(content.w, content.h)
  const w = content.w * k
  const h = content.h * k
  return { rect: { x: at.x - w / 2, y: at.y - h / 2, w, h }, content }
}

/** The place of a project about to be made at `at`, as its island will be while it has no pictures. */
export const newIsland = (at: Point): Placed => placed(EMPTY, at)

/** The top of an island `h` high on the foot of the cell whose middle is at `y`. */
const onFoot = (y: number, h: number): number => y + ISLAND / 2 - h

/** The place of an island whose project's pictures fill `bounds`, in the cell whose middle is `at`, on its foot. */
function inCell(bounds: Rect, at: Point): Placed {
  const { rect, content } = placed(bounds, at)
  return { rect: { ...rect, y: onFoot(at.y, rect.h) }, content }
}

/**
 * The places round the origin, nearest first: by distance, then those level with it before those above or below, so
 * the first neighbours sit beside the open project on a screen wider than tall.
 */
function cells(count: number): Point[] {
  const reach = Math.ceil(Math.sqrt(count) / 2) + 1
  const all: Point[] = []
  for (let j = -reach; j <= reach; j++) for (let i = -reach; i <= reach; i++) if (i || j) all.push({ x: i, y: j })
  return all
    .sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y) || Math.abs(a.y) - Math.abs(b.y) || a.y - b.y || a.x - b.x)
    .slice(0, count)
}

/**
 * Every project as an island: `current`, the open one as the page has it now, at the origin, and the other projects of
 * `summaries` on a grid round it, those opened last nearest, then the others by when they were saved.
 */
export function islandsOf(summaries: readonly ProjectSummary[], current: ProjectSummary): Island[] {
  const others = summaries
    .filter((s) => !s.open && s.dir !== current.dir)
    .sort((a, b) => (a.opened ?? Infinity) - (b.opened ?? Infinity) || b.modified - a.modified)
  const places = cells(others.length)
  return [
    { project: current, ...inCell(current.bounds, { x: 0, y: 0 }) },
    ...others.map((project, i) => {
      const cell = places[i] ?? { x: 0, y: 0 }
      return { project, ...inCell(project.bounds, { x: cell.x * PITCH, y: cell.y * PITCH }) }
    }),
  ]
}

/**
 * The place after the last of `islands`, laid out by `islandsOf`, where the library offers to make a new project: as
 * large as the open project's island, and on the foot of its cell as the islands are, so their names are on one line.
 */
export function spareIsland(islands: readonly Island[]): Rect {
  const others = islands.length - 1
  const cell = cells(others + 1)[others] ?? { x: 0, y: 0 }
  const { w, h } = islands[0]?.rect ?? newIsland({ x: 0, y: 0 }).rect
  return { x: cell.x * PITCH - w / 2, y: onFoot(cell.y * PITCH, h), w, h }
}

/**
 * The library camera that shows `island` where `camera` shows its project: a point of the project is on the same pixel
 * through either, so the canvas can trade one for the other between two frames.
 */
export function toLibraryCamera(camera: Camera, island: Placed): Camera {
  const { rect, content } = island
  const k = rect.w / content.w
  const z = camera.z / k
  return { x: camera.x - (rect.x - content.x * k) * z, y: camera.y - (rect.y - content.y * k) * z, z }
}

/** The project camera that shows the project where `camera` shows `island`: `toLibraryCamera` undone. */
export function toProjectCamera(camera: Camera, island: Placed): Camera {
  const { rect, content } = island
  const k = rect.w / content.w
  return { x: camera.x + (rect.x - content.x * k) * camera.z, y: camera.y + (rect.y - content.y * k) * camera.z, z: camera.z * k }
}

/** Where a project's point `p` lies in the library, on its island. */
export function onIsland(p: Point, island: Placed): Point {
  const { rect, content } = island
  const k = rect.w / content.w
  return { x: rect.x + (p.x - content.x) * k, y: rect.y + (p.y - content.y) * k }
}

/** The library camera the canvas flies out to: the open project's island in the middle, its neighbours round it. */
export function overview(view: { w: number; h: number }): Camera {
  const z = Math.min(view.w, view.h) / (3 * PITCH)
  return { x: view.w / 2, y: view.h / 2, z }
}
