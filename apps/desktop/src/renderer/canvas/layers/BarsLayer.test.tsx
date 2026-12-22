import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, nodeRect, readImage } from '@picreation/kernel/shared/image'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { useGesture, type GestureState } from '../hooks/usePointerGestures'
import { BarsLayer } from './BarsLayer'
import type { Picture } from './NodesLayer'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    devicePixelRatio: 1,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  vi.stubGlobal('HTMLElement', class {})
})

const backend = { models: [], backends: [], runsOn: {} } as unknown as BackendInfo
const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 384, count: 1 }, backend, '海边的灯塔')
const node = {
  id: 'n1',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '灯塔', recipe, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 },
}
const p = readImage(node)
if (!p) throw new Error('not a picture')
const picture: Picture = { node, p, rect: nodeRect(node, p), frame: undefined }

/** Picture `n1` on the canvas, with a new picture drafted beside it if `drafting`; `gestures` is the press going on. */
function scene(drafting: boolean, gestures: { state?: GestureState } = {}) {
  const store = new Store(
    {
      document: { nodes: { n1: node }, edges: {} },
      rev: 0,
      runs: [],
      backend,
      settings: { model: 'm', tier: '', width: 512, height: 384, count: 1 },
      models: { models: [] },
      preferences: {},
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const none = () => undefined
  const ghost = { x: 400, y: 0, w: 320, h: 240 }
  const Scene = () => (
    <BarsLayer
      store={store}
      draft={drafting ? { at: { x: ghost.x, y: ghost.y }, recipe, inputs: [] } : null}
      ghost={drafting ? ghost : null}
      drop={null}
      takes={null}
      changeDraft={none}
      finishDraft={none}
      cancelDraft={none}
      leaveDraft={none}
      editing={null}
      byId={new Map([['n1', picture]])}
      gestures={(gestures.state = useGesture())}
    />
  )
  return mount(<Scene />)
}

it.each([
  ['a new picture being drafted shows as a card at its place', true],
  ['no new picture’s card shows while none is drafted', false],
])('%s', async (_, drafting) => {
  const page = scene(drafting)
  await page.settle()
  expect(page.styleOf('draft-card') !== undefined).toBe(drafting)
})

it('draws the guides a dragged picture lines up with as they change, and none once it is let go', () => {
  const gestures: { state?: GestureState } = {}
  const page = scene(false, gestures)
  const drag = { kind: 'move' as const, ids: ['n1'], start: { x: 0, y: 0 }, delta: { x: 0, y: 0 }, moved: true }
  act(() => gestures.state?.follow({ ...drag, guides: [{ axis: 'x', at: 100, from: -20, to: 300 }] }))
  expect(page.tagged('line')).toEqual([{ x1: '100', x2: '100', y1: '-20', y2: '300' }])
  act(() => gestures.state?.track(null))
  expect(page.tagged('line')).toEqual([])
})
