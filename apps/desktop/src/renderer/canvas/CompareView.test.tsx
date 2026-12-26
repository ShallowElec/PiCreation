import type { Session } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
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

/** The page with these pictures, for a page that holds `scopes`: one that may only look, unless told otherwise. */
const storeOf = (nodes: Record<string, ReturnType<typeof picture>>, scopes: Scope[] = ['view']) =>
  new Store(
    {
      document: { nodes, edges: {} },
      backend: { models: [], backends: [] },
      models: { models: [] },
      runs: [],
      preferences: {},
      contributions: { entries: [] },
      downloads: { downloads: [] },
      principal: { scopes },
    } as unknown as Session,
    { state: 'idle' },
  )

const compare = (store: Store, items: Compared[]) =>
  mount(<CompareView store={store} items={items} from={() => null} viewport={{ w: 1600, h: 1000 }} onClose={() => undefined} />)

it('lets recordings play side by side instead of offering image zoom and focus', () => {
  const sound = (id: string) => {
    const item = picture(id, 1)
    const results = [{ ...item.params.results[0]!, kind: 'audio' as const, asset: `${id.repeat(64)}.wav`, duration: 3 }]
    return { ...item, params: { ...item.params, results } }
  }
  const page = compare(storeOf({ a: sound('a'), b: sound('b') }), [{ node: 'a' }, { node: 'b' }])
  expect(page.tagged('audio').map((attrs) => attrs['aria-label'])).toEqual(['a', 'b'])
  expect(page.tagged('img')).toEqual([])
  expect(page.said().some((name) => name.startsWith('聚焦'))).toBe(false)
})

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

/** Five pictures compared, `a` to `d` and then `e` alone, on a page that may like them, with the commands it has sent. */
function compareFive() {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: undefined, rev: 1 })
  const listening = vi.spyOn(window, 'addEventListener')
  const nodes = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((id, i) => [id, picture(id, i)]))
  const items = Object.keys(nodes).map((node) => ({ node }))
  const around = createRef<HTMLDivElement>()
  const page = mount(
    <div ref={around}>
      <CompareView
        store={storeOf(nodes, ['view', 'edit'])}
        items={items}
        from={() => null}
        viewport={{ w: 1600, h: 1000 }}
        onClose={() => undefined}
      />
    </div>,
  )
  const press = (key: string) =>
    page.settle(() => {
      const heard = listening.mock.calls.findLast(([type]) => type === 'keydown')![1] as (e: object) => void
      heard({ key, preventDefault: () => undefined })
    })
  return { page, around, press, sent: () => execute.mock.calls.map(([request]) => request) }
}

it('L likes the picture that → brings under the pointer, before the pointer leaves it and comes back', async () => {
  const { page, around, press, sent } = compareFive()
  await page.fire('pointerover', 'compare-item')
  await press('ArrowRight')
  // With `a` gone from under it, the browser says only that the pointer came onto `e`, from what held them both.
  await page.fire('pointerover', 'compare-item', { relatedTarget: around.current })
  await press('l')
  expect(sent()).toEqual([{ command: 'image.like', args: { items: [{ id: 'e', index: 0 }], liked: true } }])
})

it.each([
  ['→ and ‹', { first: [], key: 'ArrowRight', back: '上一组 ←' }],
  ['← and ›', { first: ['下一组 →'], key: 'ArrowLeft', back: '下一组 →' }],
])('L likes nothing where %s bring back the picture the pointer was on, but not under the pointer', async (_, { first, key, back }) => {
  const { page, press, sent } = compareFive()
  for (const label of first) await page.click(label)
  await page.fire('pointerover', 'compare-item')
  await press(key)
  await page.click(back)
  await press('l')
  expect(sent()).toEqual([])
})
