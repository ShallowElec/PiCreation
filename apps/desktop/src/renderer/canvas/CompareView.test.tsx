import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { CompareView, type Compared } from './CompareView'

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

/** The page with these pictures, for a page that may only look. */
const storeOf = (nodes: Record<string, ReturnType<typeof picture>>) =>
  new Store(
    {
      document: { nodes, edges: {} },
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

const compare = (store: Store, items: Compared[]) =>
  mount(<CompareView store={store} items={items} from={() => null} viewport={{ w: 1600, h: 1000 }} onClose={() => undefined} />)

it('puts every caption’s differences on a row of their own, the first’s empty, so the captions line up', () => {
  const store = storeOf({ a: picture('a', 1), b: picture('b', 2), c: picture('c', 3) })
  const page = compare(store, [{ node: 'a' }, { node: 'b' }, { node: 'c' }])
  expect(page.tagged('div').filter((attrs) => attrs.class === 'compare-diffs')).toHaveLength(3)
  // The second and third differ from the first; the first has nothing to differ from.
  expect(page.tagged('span').filter((attrs) => attrs['aria-label'] === '不同之处')).toHaveLength(2)
})

it('two results of one picture compare side by side, each by its number, the other marked where it differs from the shown one', () => {
  const a = picture('a', 1)
  const results = [...a.params.results, picture('a', 2).params.results[0]!]
  const page = compare(storeOf({ a: { ...a, params: { ...a.params, results, current: 1 } } }), [
    { node: 'a', result: 1 },
    { node: 'a', result: 0 },
  ])
  const diffs = page.tagged('span').filter((attrs) => attrs.class === 'focus-diff')
  expect({ named: ['第 2 张，当前', '第 1 张'].filter((n) => page.text().includes(n)), tips: diffs.map((d) => d['data-tip']) }).toEqual({
    named: ['第 2 张，当前', '第 1 张'],
    tips: ['种子：1 → 2'],
  })
})
