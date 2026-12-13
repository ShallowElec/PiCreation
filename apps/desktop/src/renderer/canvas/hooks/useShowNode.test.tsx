import type { Session } from '@picreation/kernel/shared/api'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import type { Camera, Rect } from '../camera'
import { Navigation, type NavigableView } from '../navigation'
import { useShowNode } from './useShowNode'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const RECT: Rect = { x: 0, y: 0, w: 400, h: 300 }

// The window is 1000 px wide, so an open inspector rests at its right, from x 664 (inspectorRest).
it.each([
  ['a text lands in the middle of the whole window', 'text', false, 500],
  ['a text lands in the middle of the whole window, though a picture selected before has the inspector open', 'text', true, 500],
  ['a picture lands left of the inspector it opens', 'picture', false, 332],
])('a search hit for %s', (_, hit, open, middle) => {
  const store = new Store(
    {
      project: { name: 'Sea', dir: '/projects/sea' },
      document: { nodes: {}, edges: {} },
      runs: [],
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: { keys: {} },
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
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
