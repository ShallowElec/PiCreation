import { act, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import type { Rect } from '../camera'
import { FOCUS_SWING } from '../flight'
import { View } from '../view'
import { useCameraBinding } from './useCameraBinding'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The frames asked for and not yet drawn; `frames(n)` draws n of them, 50 ms apart on the page's clock. */
let asked: ((now: number) => void)[] = []
let clock = 0
const frames = (n: number) =>
  act(() => {
    for (let i = 0; i < n; i++) asked.splice(0).forEach((draw) => draw((clock += 50)))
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

/** The canvas bound to a view, with picture `p` on it; what the binding set on the canvas and the world layer. */
function canvas() {
  const view = new View()
  const root = { classList: classes(), clientWidth: 800, clientHeight: 600 }
  const props: Record<string, string> = {}
  const world = { classList: classes(), style: { transform: '', setProperty: (name: string, value: string) => void (props[name] = value) } }
  const items = new Map<string, { rect: Rect }>([['p', { rect: { x: 0, y: 0, w: 200, h: 200 } }]])
  function Probe() {
    const projectsRef = useRef({ projectCamera: () => view.camera })
    useCameraBinding({
      view,
      rootRef: useRef(root as unknown as HTMLDivElement),
      worldRef: useRef(world as unknown as HTMLDivElement),
      itemsRef: useRef(items),
      projectsRef,
      focus: null,
    })
    return null
  }
  mount(<Probe />)
  return { view, root: root.classList.on, inv: () => props['--inv'] }
}

it('makes the canvas a 3D scene from the frame before the camera turns into a picture until it has turned back out', () => {
  const { view, root } = canvas()
  expect(root.has('in-depth')).toBe(false)
  act(() => view.openFocus('p', FOCUS_SWING))
  expect(root.has('in-depth')).toBe(true)
  frames(20)
  expect(view.open?.depth).toBe(1)
  act(() => view.closeDepth())
  frames(1)
  expect(root.has('in-depth')).toBe(true)
  frames(20)
  expect(root.has('in-depth')).toBe(false)
})

it('counts the canvas as moving from a move of the camera until it has been still a moment, but not for its first framing', () => {
  const { view, root } = canvas()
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
