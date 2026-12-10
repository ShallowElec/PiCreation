import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { CompareView } from './CompareView'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test. Comparing listens for its keys on the window.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const recipe = defaultRecipe(
  { model: 'moss-image', tier: 'high', width: 512, height: 384, count: 1 },
  { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] },
)

/** Picture `id`, made with seed `seed` from one recipe otherwise. */
const picture = (id: string, seed: number) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name: id,
    recipe: null,
    results: [{ asset: `${String(seed).padStart(64, '0')}.png`, width: 4, height: 3, made: { recipe, inputs: [], seed } }],
    current: 0,
    size: 420,
    steps: [],
    outputs: {},
  },
})

it('puts every caption’s differences on a row of their own, the first’s empty, so the captions line up', () => {
  const store = new Store(
    {
      document: { nodes: { a: picture('a', 1), b: picture('b', 2), c: picture('c', 3) }, edges: {} },
      backend: { models: [], backends: [] },
      models: { models: [] },
      runs: [],
      preferences: {},
      contributions: { entries: [] },
      downloads: { downloads: [] },
      principal: { scopes: ['view'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(
    <CompareView store={store} ids={['a', 'b', 'c']} from={() => null} viewport={{ w: 1600, h: 1000 }} onClose={() => undefined} />,
  )
  expect(page.tagged('div').filter((attrs) => attrs.class === 'compare-diffs')).toHaveLength(3)
  // The second and third differ from the first; the first has nothing to differ from.
  expect(page.tagged('span').filter((attrs) => attrs['aria-label'] === '不同之处')).toHaveLength(2)
})
