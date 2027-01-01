import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, runRecipe, type Recipe } from '@picreation/kernel/shared/image'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store, type State } from '../store'
import { ChineseUnread, EnglishPrompt, keepEnglish } from './EnglishPrompt'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const offers = { vaes: [], loras: [], samplers: ['euler'], schedulers: [], controls: [] }
const model = { id: 'sdxl', name: 'SDXL', tiers: [], backend: 'b', capabilities: ['text-to-image'], promptLanguages: ['en'] }
const backend = { backends: [{ id: 'b', name: '引擎', ready: true, offers }], models: [model], runsOn: {}, ...offers }
const PROVIDER = { id: 'p', name: '提供商', auth: [], billing: 'metered', loggedIn: 'api_key', models: ['opus'], latest: 'opus' }

/** A project of a card for each of `prompts`, by `a`, `b`…, on a model that reads no Chinese. */
function project(prompts: string[], provider: object = PROVIDER) {
  const recipe = (prompt: string) =>
    defaultRecipe({ model: 'sdxl', tier: '', width: 64, height: 64, count: 1 }, backend as unknown as State['backend'], prompt)
  const node = (prompt: string, i: number) => {
    const id = String.fromCharCode(97 + i)
    const params = { name: id, recipe: recipe(prompt), results: [], current: 0, size: 256, steps: [], outputs: {} }
    return [id, { id, type: IMAGE, position: { x: 0, y: 0 }, params }] as const
  }
  const session = {
    ...{ document: { nodes: Object.fromEntries(prompts.map(node)), edges: {} }, rev: 1, runs: [], backend, models: { models: [] } },
    ...{ principal: { id: 'me', scopes: ['view', 'edit'] }, plugins: { plugins: [], problems: [] } },
    preferences: { keys: {}, agent: { provider: null, model: null } },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ agent: { providers: [provider] } as unknown as State['agent'] })
  return store
}
const recipeOf = (store: Store, id: string): Recipe => readImage(store.state.doc.nodes[id])!.recipe!

it('puts the Chinese of all selected cards in English with one request and one step to undo, the same words once', async () => {
  const store = project(['灯塔', '灯塔', '码头', 'a pier'])
  const ids = ['a', 'b', 'c', 'd']
  const translate = vi.spyOn(api, 'agentTranslate').mockResolvedValue(['a lighthouse', 'a dock'])
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 2 })
  const runs = ids.map((id) => runRecipe(store.state.doc, id, recipeOf(store, id)))
  const page = mount(<ChineseUnread store={store} runs={runs} put={(english) => keepEnglish(store, ids, english)} />)
  expect(page.text()).toMatch(/SDXL 看不懂中文提示词.*提供商 opus.*可能产生费用/)
  await page.click('翻译成英文（2 段）')
  expect(translate.mock.calls).toMatchObject([[{ provider: 'p', model: 'opus', texts: ['灯塔', '码头'] }]])
  expect(execute).toHaveBeenCalledTimes(1)
  const sent = JSON.stringify(execute.mock.calls[0])
  expect([sent.split('"a lighthouse"').length - 1, sent.split('"a dock"').length - 1]).toEqual([2, 1])
})

it('says nothing of a subscription costing money, and leads to the login where 小派 has none', async () => {
  const show = (provider: object) => {
    const store = project(['灯塔'], provider)
    const page = mount(<ChineseUnread store={store} runs={[recipeOf(store, 'a')]} put={() => undefined} />)
    return { store, page }
  }
  expect(show({ ...PROVIDER, billing: 'plan' }).page.text()).not.toContain('费用')
  const { store, page } = show({ ...PROVIDER, loggedIn: null })
  await page.click('登录小派后翻译')
  expect(store.state.place).toMatchObject({ place: 'settings', section: 'agent' })
})

it('shows the English sent in place of the Chinese, which the person can go back to', async () => {
  const store = project(['灯塔'])
  const own = { ...recipeOf(store, 'a'), english: [{ of: '灯塔', text: 'a lighthouse' }] }
  const set = vi.fn<(patch: Partial<Recipe>) => void>()
  const page = mount(<EnglishPrompt store={store} own={own} runs={own} set={set} />)
  expect(page.text()).toContain('a lighthouse')
  expect(page.text()).not.toContain('看不懂')
  await page.click('改用原文')
  expect(set.mock.calls).toEqual([[{ english: [] }]])
})
