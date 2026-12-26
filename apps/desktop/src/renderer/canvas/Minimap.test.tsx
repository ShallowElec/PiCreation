import type { RunState, Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store, useStore } from '../store'
import { NOTHING, useScene, useSceneActivity } from './hooks/useScene'
import { Minimap } from './Minimap'
import { mapSize } from './minimapModel'
import type { Navigation } from './navigation'
import { View } from './view'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. The map is
// drawn at the screen's pixel ratio in the colours of the page's style.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('devicePixelRatio', 1)
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))
})

const viewport = { w: 1000, h: 800 }

/** The map shown over a canvas with one picture far off, the camera at the origin; no frame of a glide comes. */
function map() {
  const store = new Store({ document: { nodes: {}, edges: {} }, runs: [], preferences: { minimap: 'shown' } } as unknown as Session, {
    state: 'idle',
  })
  const view = new View()
  view.setViewport(viewport)
  const navigation = { goTo: vi.fn() } as unknown as Navigation
  const pictures = [{ id: 'p', rect: { x: 3000, y: 2000, w: 320, h: 240 }, state: 'idle' as const, liked: false }]
  const page = mount(<Minimap store={store} view={view} navigation={navigation} pictures={pictures} frames={[]} />)
  return { page, view }
}

it('changes the map colour and wire flow on run transitions without redrawing the scene for progress alone', async () => {
  const node = {
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: '海面', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} },
  }
  const store = new Store({ document: { nodes: { p: node }, edges: {} }, runs: [] } as unknown as Session, { state: 'idle' })
  const view = new View()
  view.setViewport(viewport)
  const steps = new Map()
  let draws = 0
  function Scene() {
    const doc = useStore(store, (s) => s.doc)
    const scene = useScene(doc, null, NOTHING, view, steps, store.state.added)
    const { running, mapPictures } = useSceneActivity(store, scene)
    draws++
    return (
      <span>
        {mapPictures[0]?.state}
        {running.has('p') ? ' flowing' : ''}
      </span>
    )
  }
  const page = mount(<Scene />)
  const show = (run: RunState) => page.settle(() => store.set({ runs: new Map([[run.node, run]]) }))
  const picture = { node: 'p', kind: 'generate' } as const
  await show({ ...picture, state: 'queued', paused: true })
  expect(page.text()).toBe('idle')
  await show({ ...picture, state: 'queued' })
  expect(page.text()).toBe('running')
  await show({ ...picture, state: 'running', progress: 0.1 })
  expect(page.text()).toBe('running flowing')
  const before = draws
  await show({ ...picture, state: 'running', progress: 0.8, preview: 2 })
  expect(draws).toBe(before)
  await show({ ...picture, state: 'failed', message: '未连接' })
  expect(page.text()).toBe('failed')
  await show({ ...picture, state: 'failed', message: '已中断', interrupted: true })
  expect(page.text()).toBe('idle')
})

it('two arrow presses on the map in quick succession pan two whole steps', async () => {
  const { page, view } = map()
  const press = { key: 'ArrowRight', preventDefault: () => undefined, stopPropagation: () => undefined }
  await page.fire('keydown', 'minimap-map', press)
  await page.fire('keydown', 'minimap-map', press)
  expect(view.heading.x).toBe(-2 * 0.1 * viewport.w)
})

it('a click on the map while a zoom glides goes there at the zoom the glide is heading for', async () => {
  const { page, view } = map()
  view.glide({ x: 0, y: 0, z: 2 })
  // The map's top right corner, clear of the window's area at its top left and of the picture at its bottom right.
  const at = { button: 0, pointerId: 1, clientX: mapSize(viewport).w - 2, clientY: 2 }
  await page.fire('pointerdown', 'minimap-map', at)
  await page.fire('pointerup', 'minimap-map', at)
  expect({ moved: view.heading.x !== 0, z: view.heading.z }).toEqual({ moved: true, z: 2 })
})

it('the window’s area is drawn whole on the map while the camera is far from the work, not as a mark on its rim', async () => {
  const { page } = map()
  await page.settle()
  const style = page.styleOf('minimap-view')!
  const [x = NaN, y = NaN] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(String(style.transform))?.slice(1).map(Number) ?? []
  const [w, h] = [parseFloat(String(style.width)), parseFloat(String(style.height))]
  const size = mapSize(viewport)
  // At the scale the map is drawn at, the window's area keeps the window's shape, which a mark on the rim does not.
  expect({ inside: x >= 0 && y >= 0 && x + w <= size.w && y + h <= size.h, shape: Math.round((w / h) * 100) / 100 }).toEqual({
    inside: true,
    shape: viewport.w / viewport.h,
  })
})
