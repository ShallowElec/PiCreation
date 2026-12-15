import { describe, expect, it } from 'vitest'
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { toScreen } from '../camera'
import { islandsOf, onIsland, spareIsland, toLibraryCamera, toProjectCamera } from './layout'

const project = (dir: string, extra: Partial<ProjectSummary> = {}): ProjectSummary => ({
  key: dir,
  dir,
  name: dir,
  modified: 0,
  pictures: 1,
  videos: 0,
  bytes: 0,
  format: 3,
  open: false,
  bounds: { x: 0, y: 0, w: 400, h: 300 },
  layout: [],
  ...extra,
})

const middle = (r: { x: number; y: number; w: number; h: number }) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })
/** The middle of an island's bottom edge, which its name hangs under. */
const foot = (r: { x: number; y: number; w: number; h: number }) => ({ x: r.x + r.w / 2, y: r.y + r.h })

describe('islandsOf', () => {
  it('places the current project at the origin and the others by last opened', () => {
    const current = project('/open', { open: true, bounds: { x: -2000, y: 500, w: 800, h: 1600 } })
    const summaries = [
      project('/never-opened-old', { modified: 1 }),
      project('/opened-second', { opened: 2 }),
      current,
      project('/never-opened-new', { modified: 9 }),
      project('/opened-first', { opened: 1 }),
    ]
    const [open, ...others] = islandsOf(summaries, current)
    expect(open?.project.dir).toBe('/open')
    expect(middle(open!.rect)).toEqual({ x: 0, y: 0 })
    // Its island has the shape of the box round its pictures.
    expect(open!.rect.w / open!.rect.h).toBeCloseTo(800 / 1600)
    expect(others.map((i) => i.project.dir)).toEqual(['/opened-first', '/opened-second', '/never-opened-new', '/never-opened-old'])
    const home = foot(open!.rect)
    const distances = others.map((i) => Math.hypot(foot(i.rect).x - home.x, foot(i.rect).y - home.y))
    expect(distances).toEqual([...distances].sort((a, b) => a - b))
    // No two islands share a place.
    expect(new Set(others.map((i) => `${foot(i.rect).x},${foot(i.rect).y}`)).size).toBe(others.length)
  })

  it('stands a 4:3 island, a square one and the new project’s tile beside them on one line, so their names line up', () => {
    const current = project('/open', { open: true, bounds: { x: 0, y: 0, w: 1200, h: 900 } })
    const islands = islandsOf([project('/square', { bounds: { x: 0, y: 0, w: 400, h: 400 } })], current)
    const feet = [...islands.map((i) => i.rect), spareIsland(islands)].map((r) => foot(r).y)
    expect([feet.length, new Set(feet).size]).toEqual([3, 1])
  })
})

describe('spareIsland', () => {
  it('is the size of the open project’s island and level with it, so their names line up', () => {
    const current = project('/open', { open: true, bounds: { x: 0, y: 0, w: 2400, h: 900 } })
    const [open] = islandsOf([current], current)
    const spare = spareIsland([open!])
    const { w, h, y } = open!.rect
    expect({ w: spare.w, h: spare.h, y: spare.y }).toEqual({ w, h, y })
    expect(spare.x + spare.w <= open!.rect.x || spare.x >= open!.rect.x + w).toBe(true)
  })
})

describe('toLibraryCamera', () => {
  it.each([
    ['with pictures', { x: -300, y: 120, w: 2400, h: 900 }],
    ['without pictures', { x: 0, y: 0, w: 0, h: 0 }],
  ])('maps the project camera to the library camera and back without a jump: %s', (_, bounds) => {
    const current = project('/open', { open: true, bounds })
    const [island, neighbour] = islandsOf([project('/other')], current)
    const camera = { x: 210, y: -75, z: 0.35 }
    for (const placed of [island!, neighbour!]) {
      const library = toLibraryCamera(camera, placed)
      for (const p of [
        { x: 0, y: 0 },
        { x: 1700, y: -400 },
      ]) {
        const there = toScreen(library, onIsland(p, placed))
        expect(there.x).toBeCloseTo(toScreen(camera, p).x)
        expect(there.y).toBeCloseTo(toScreen(camera, p).y)
      }
      const back = toProjectCamera(library, placed)
      expect(back.x).toBeCloseTo(camera.x)
      expect(back.y).toBeCloseTo(camera.y)
      expect(back.z).toBeCloseTo(camera.z)
    }
  })
})
