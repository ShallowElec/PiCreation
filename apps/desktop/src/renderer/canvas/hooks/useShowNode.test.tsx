import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { act, useLayoutEffect } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { setMotion } from '../../motion'
import { Store, useStore } from '../../store'
import type { Camera, Rect } from '../camera'
import { Navigation, type NavigableView } from '../navigation'
import { View } from '../view'
import { useScene } from './useScene'
import { useSelection, useShowNode } from './useShowNode'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const RECT: Rect = { x: 0, y: 0, w: 400, h: 300 }

/** A page that may edit a project of pictures `ids`. */
const page = (...ids: string[]) => {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 320 }
  const nodes = Object.fromEntries(ids.map((id, i) => [id, { id, type: IMAGE, position: { x: 400 * i, y: 0 }, params }]))
  const session = {
    project: { name: 'Sea', dir: '/projects/sea' },
    document: { nodes, edges: {} },
    runs: [],
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {} },
    principal: { scopes: ['view', 'edit'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

// The window is 1000 px wide, so an open inspector rests at its right, from x 664 (inspectorRest).
it.each([
  ['a text lands in the middle of the whole window', 'text', false, 500],
  ['a text lands in the middle of the whole window, though a picture selected before has the inspector open', 'text', true, 500],
  ['a picture lands left of the inspector it opens', 'picture', false, 332],
])('a search hit for %s', (_, hit, open, middle) => {
  const store = page()
  const view = {
    camera: { x: 0, y: 0, z: 1 } as Camera,
    // Its glides land at once.
    get heading(): Camera {
      return view.camera
    },
    viewport: { w: 1000, h: 800 },
    insets: { bottomRight: { w: 0, h: 0 }, inspector: open, left: 0 },
    subscribe: () => () => undefined,
    fly(target: Camera) {
      view.camera = target
      return Promise.resolve(true)
    },
    pulse: () => undefined,
  } satisfies NavigableView
  const navigation = new Navigation(view)
  navigation.setScope('project')
  const byId = new Map(hit === 'picture' ? [[hit, { rect: RECT }]] : [])
  const cardById = new Map(hit === 'text' ? [[hit, { rect: RECT }]] : [])
  function Probe() {
    useShowNode({ store, navigation, byId, cardById, setSelection: () => undefined, inspectorShown: true })
    return null
  }
  mount(<Probe />)
  act(() => store.set({ showNode: hit }))
  expect(view.camera.x + (RECT.x + RECT.w / 2) * view.camera.z).toBe(middle)
})

const NONE: ReadonlyMap<string, never> = new Map()
it.each([
  ['what was selected still is, less a card deleted meanwhile', null, ['a'], ['a']],
  ['a card another page asks for is selected once the camera is there, and none before', 'c', [], ['c']],
])('back on the canvas, %s', async (_, asked, opens, then) => {
  // The camera cuts to where it flies, on a frame that comes as soon as the page lets go.
  setMotion({ motion: 'off', still: [] })
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => {
    queueMicrotask(() => draw(0))
    return 1
  })
  const store = page('a', 'b', 'c')
  const view = new View()
  view.setViewport({ w: 1600, h: 1000 })
  const navigation = new Navigation(view)
  navigation.setScope('project')
  let select: (ids: ReadonlySet<string>) => void = () => undefined
  function Canvas() {
    const [selection, setSelection] = useSelection(store)
    const doc = useStore(store, (s) => s.doc)
    const { selected, byId, cardById } = useScene(doc, null, selection, view, NONE, NONE)
    useLayoutEffect(() => store.set({ selected }), [selected])
    useShowNode({ store, navigation, byId, cardById, setSelection, inspectorShown: true })
    select = setSelection
    return null
  }
  const shown = mount(<Canvas />)
  act(() => select(new Set(['a', 'b'])))
  shown.show(null)
  const { b: _deleted, ...nodes } = store.state.doc.nodes
  store.set({ doc: { nodes, edges: {} }, showNode: asked })
  shown.show(<Canvas />)
  const first = [...store.state.selected]
  await shown.settle()
  expect([first, [...store.state.selected]]).toEqual([opens, then])
})
