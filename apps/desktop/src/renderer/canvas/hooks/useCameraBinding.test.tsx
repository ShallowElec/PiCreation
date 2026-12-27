import { act, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import type { Rect } from '../camera'
import { View } from '../view'
import { useCameraBinding } from './useCameraBinding'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The frames asked for and not yet drawn; `frames(n)` draws n of them, 50 ms apart by default. */
let asked: ((now: number) => void)[] = []
let clock = 0
const frames = (n: number, ms = 50) =>
  act(() => {
    for (let i = 0; i < n; i++) asked.splice(0).forEach((draw) => draw((clock += ms)))
  })
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  asked = []
  clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => asked.push(draw))
  vi.stubGlobal('cancelAnimationFrame', (n: number) => {
    if (n) asked[n - 1] = () => undefined
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined
      disconnect = () => undefined
    },
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** A class list as the binding reads and writes it. */
function classes() {
  const on = new Set<string>()
  return {
    on,
    add: (name: string) => void on.add(name),
    remove: (name: string) => void on.delete(name),
    toggle: (name: string, force: boolean) => void (force ? on.add(name) : on.delete(name)),
  }
}

/**
 * The canvas of a project bound to a view, with picture `p` on it; what the binding set on the canvas and the world layer.
 * `open` shows project `dir` in it, first giving the canvas's place to another page when it is `left`.
 */
function canvas() {
  const view = new View()
  const root = { classList: classes(), clientWidth: 800, clientHeight: 600 }
  const props: Record<string, string> = {}
  const world = { classList: classes(), style: { transform: '', setProperty: (name: string, value: string) => void (props[name] = value) } }
  const items = new Map<string, { rect: Rect }>([['p', { rect: { x: 0, y: 0, w: 200, h: 200 } }]])
  function Probe({ dir = '/projects/sea' }) {
    useCameraBinding({
      view,
      project: dir,
      rootRef: useRef(root as unknown as HTMLDivElement),
      worldRef: useRef(world as unknown as HTMLDivElement),
      itemsRef: useRef(items),
      focus: null,
    })
    return null
  }
  const page = mount(<Probe />)
  const open = (left: boolean, dir?: string) => {
    if (left) page.show(null)
    page.show(<Probe dir={dir} />)
  }
  return { view, root: root.classList.on, inv: () => props['--inv'], transform: () => world.style.transform, open }
}

it('opens where it was left once another page has had its place', () => {
  const { view, open } = canvas()
  const left = { x: 10, y: 0, z: 2 }
  act(() => view.setCamera(left))
  open(true)
  expect(view.camera).toEqual(left)
})

it('frames the pictures of another project that opens in its place, as once a lost connection is back', () => {
  const { view, open } = canvas()
  const framed = view.camera
  act(() => view.setCamera({ x: 10, y: 0, z: 2 }))
  open(false, '/projects/harbour')
  expect(view.camera).toEqual(framed)
})

it.each([
  ['the first paint', false],
  ['the paint after a stale timestamp', true],
] as const)('prepares the world layer at the starting pose when %s of a flight is late', (_, stale) => {
  const { view, root, transform } = canvas()
  const before = transform()
  act(() => void view.fly({ x: -2706, y: 119.344, z: 1.25 }, 360))
  if (stale) frames(1, 0)
  frames(1, 83.3)
  expect(root.has('moving')).toBe(true)
  expect(transform()).toBe(before)
  frames(1, 16.7)
  expect(transform()).not.toBe(before)
  frames(10)
  act(() => {
    vi.advanceTimersByTime(200)
  })
  expect(root.has('moving')).toBe(false)
  expect(asked).toHaveLength(0)
})

it('makes the canvas a 3D scene from the frame before the camera flies into a picture until it has flown back out', () => {
  const { view, root } = canvas()
  expect(root.has('in-depth')).toBe(false)
  act(() => view.openFocus('p'))
  expect(root.has('in-depth')).toBe(true)
  frames(20)
  expect(view.open?.depth).toBe(1)
  act(() => view.closeDepth())
  frames(1)
  expect(root.has('in-depth')).toBe(true)
  frames(20)
  expect(root.has('in-depth')).toBe(false)
})

it.each([
  ['framed', false],
  ['as it was left', true],
])('counts the canvas, opened %s, as moving from a move of the camera until it has been still a moment, but not before', (_, left) => {
  const { view, root, open } = canvas()
  if (left) open(true)
  expect(root.has('moving')).toBe(false)
  act(() => view.setCamera({ x: 10, y: 0, z: 1 }))
  expect(root.has('moving')).toBe(true)
  act(() => {
    vi.advanceTimersByTime(100)
  })
  act(() => view.setCamera({ x: 20, y: 0, z: 1 }))
  act(() => {
    vi.advanceTimersByTime(100)
  })
  expect(root.has('moving')).toBe(true)
  act(() => {
    vi.advanceTimersByTime(1000)
  })
  expect(root.has('moving')).toBe(false)
})

it('lets what has one size on screen drift at most 1.4 times from it through a zoom, and sizes it exactly once the zoom settles', () => {
  const { view, inv } = canvas()
  const zoomBy = (f: number) => act(() => view.setCamera({ ...view.camera, z: view.camera.z * f }))
  const before = inv()
  zoomBy(1.2)
  expect(inv()).toBe(before)
  zoomBy(1.2)
  expect(inv()).toBe(String(1 / view.camera.z))
  const banded = inv()
  zoomBy(1 / 1.3)
  expect(inv()).toBe(banded)
  act(() => {
    vi.advanceTimersByTime(1000)
  })
  expect(inv()).toBe(String(1 / view.camera.z))
})

it('sizes what has one size on screen anew at once as the camera makes up for a world that changed its size', () => {
  const { view, inv } = canvas()
  act(() => view.setCamera({ ...view.camera, z: view.camera.z * 0.9 }, { resized: true }))
  expect(inv()).toBe(String(1 / view.camera.z))
})
