import type { Session } from '@picreation/kernel/shared/api'
import { afterEach, expect, it, vi } from 'vitest'
import { Navigation } from '../canvas/navigation'
import { View } from '../canvas/view'
import { mount } from '../fakeDom'
import { setMotion } from '../motion'
import { Store } from '../store'
import { ZoomCluster } from './ViewMenu'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test. Node has no animation frames: one every 16 ms of the clock.
vi.hoisted(() => {
  vi.stubGlobal('requestAnimationFrame', (frame: (now: number) => void) => setTimeout(() => frame(performance.now()), 16))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  vi.useRealTimers()
  setMotion({ motion: 'system', still: [] })
})

const session = (wheel = 'zoom') =>
  ({
    project: { name: '海', dir: '/projects/sea' },
    document: { nodes: {}, edges: {} },
    runs: [],
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {}, wheel },
    principal: { scopes: ['view'] },
  }) as unknown as Session

it.each([
  ['zooms', 'zoom', '鼠标滚轮或双指捏合缩放'],
  ['pans', 'pan', '鼠标滚轮平移，Ctrl+滚轮或双指捏合缩放'],
])('the view menu says the mouse wheel %s where the setting says so', async (_, wheel, note) => {
  const store = new Store(session(wheel), { state: 'idle' })
  const view = new View()
  const page = mount(<ZoomCluster store={store} view={view} navigation={new Navigation(view)} map={null} />)
  await page.click('缩放 100%')
  expect(page.text()).toContain(note)
})

it.each([
  ['before the first glide lands', 74],
  ['after the first glide lands', 500],
])('two clicks on 缩小 %s each take a step out', async (_, gap) => {
  vi.useFakeTimers()
  setMotion({ motion: 'normal', still: [] })
  const view = new View()
  view.setViewport({ w: 1000, h: 800 })
  const page = mount(
    <ZoomCluster store={new Store(session(), { state: 'idle' })} view={view} navigation={new Navigation(view)} map={null} />,
  )
  const out = page.said().find((label) => label.startsWith('缩小')) ?? ''
  await page.click(out)
  await page.settle(() => vi.advanceTimersByTime(gap))
  await page.click(out)
  await page.settle(() => vi.advanceTimersByTime(500))
  expect(view.camera.z).toBeCloseTo(1 / 1.5 ** 2)
})

it('a click on 缩小 after the camera is moved during a glide steps out from where it was moved to', async () => {
  vi.useFakeTimers()
  setMotion({ motion: 'normal', still: [] })
  const view = new View()
  view.setViewport({ w: 1000, h: 800 })
  const page = mount(
    <ZoomCluster store={new Store(session(), { state: 'idle' })} view={view} navigation={new Navigation(view)} map={null} />,
  )
  const out = page.said().find((label) => label.startsWith('缩小')) ?? ''
  await page.click(out)
  await page.settle(() => vi.advanceTimersByTime(74))
  const moved = view.camera.z
  await page.settle(() => view.setCamera({ x: 300, y: 0, z: moved }))
  await page.click(out)
  await page.settle(() => vi.advanceTimersByTime(500))
  // About the window's middle, x 500: 200 px right of the moved camera's origin, 200 / 1.5 once zoomed out.
  expect(view.camera.z).toBeCloseTo(moved / 1.5)
  expect(view.camera.x).toBeCloseTo(500 - 200 / 1.5)
})
