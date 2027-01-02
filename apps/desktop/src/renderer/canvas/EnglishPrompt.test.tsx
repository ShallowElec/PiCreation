import type { AgentProvider } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, runRecipe, type Recipe } from '@picreation/kernel/shared/image'
import { afterEach, expect, it, vi } from 'vitest'
import { run } from '../actions'
import { cardPrompt, keepEnglish } from '../actions/translation'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { signedInAgent } from '../fakeProject'
import { Store, type State } from '../store'
import { ChineseUnread, EnglishPrompt } from './EnglishPrompt'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const offers = { vaes: [], loras: [], samplers: ['euler'], schedulers: [], controls: [] }
const model = { id: 'sdxl', name: 'SDXL', tiers: [], backend: 'b', capabilities: ['text-to-image'], promptLanguages: ['en'] }
const backend = { backends: [{ id: 'b', name: '引擎', ready: true, offers }], models: [model], runsOn: {}, ...offers }
const PROVIDER = signedInAgent.providers[0]!

/** A project of a card for each of `prompts`, by `a`, `b`…, on a model that reads no Chinese. */
function project(prompts: string[], provider = PROVIDER) {
  const recipe = (prompt: string) =>
    defaultRecipe({ model: 'sdxl', tier: '', width: 64, height: 64, count: 1 }, backend as unknown as State['backend'], prompt)
  const node = (prompt: string, i: number) => {
    const id = String.fromCharCode(97 + i)
    const params = { name: id, recipe: recipe(prompt), results: [], current: 0, size: 256, steps: [], outputs: {} }
    return [id, { id, type: IMAGE, position: { x: 0, y: 0 }, params }] as const
  }
  const session = {
    ...{ document: { nodes: Object.fromEntries(prompts.map(node)), edges: {} }, rev: 1, runs: [], backend, models: { models: [] } },
    ...{ principal: { id: 'me', scopes: ['view', 'edit', 'run'] }, plugins: { plugins: [], problems: [] } },
    documentId: 'sea',
    project: { dir: '/sea', name: '海' },
    preferences: { keys: {}, agent: { provider: null, model: null } },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ agent: { ...signedInAgent, providers: [provider] } })
  return store
}
const recipeOf = (store: Store, id: string): Recipe => readImage(store.state.doc.nodes[id])!.recipe!

it('puts the Chinese of all selected cards in English with one request and one step to undo, the same words once', async () => {
  const store = project(['灯塔', '灯塔', '码头', 'a pier'])
  const ids = ['a', 'b', 'c', 'd']
  const translate = vi.spyOn(api, 'agentTranslate').mockResolvedValue(['a lighthouse', 'a dock'])
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 2 })
  const cards = ids.map((id) => ({ id, key: cardPrompt(id), runs: runRecipe(store.state.doc, id, recipeOf(store, id)) }))
  const page = mount(<ChineseUnread store={store} items={cards} put={(english) => keepEnglish(store, cards, english)} />)
  expect(page.text()).toMatch(/SDXL 看不懂中文提示词.*提供商 opus.*可能产生费用/)
  await page.click('翻译成英文（2 段）')
  expect(translate.mock.calls).toMatchObject([[{ provider: 'p', model: 'opus', texts: ['灯塔', '码头'] }]])
  expect(execute).toHaveBeenCalledTimes(1)
  const sent = JSON.stringify(execute.mock.calls[0])
  expect([sent.split('"a lighthouse"').length - 1, sent.split('"a dock"').length - 1]).toEqual([2, 1])
})

it('says nothing of a subscription costing money, and leads to the login where 小派 has none', async () => {
  const show = (provider: AgentProvider) => {
    const store = project(['灯塔'], provider)
    const page = mount(<EnglishPrompt store={store} target="a" runs={recipeOf(store, 'a')} />)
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
  const node = store.state.doc.nodes.a!
  store.set({ doc: { nodes: { a: { ...node, params: { ...node.params, recipe: own } } }, edges: {} } })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const page = mount(<EnglishPrompt store={store} target="a" runs={own} />)
  expect(page.text()).toContain('a lighthouse')
  expect(page.text()).not.toContain('看不懂')
  await page.click('改用原文')
  expect(execute.mock.calls).toMatchObject([[{ command: 'image.setRecipe', args: { id: 'a', recipe: { english: [] } } }]])
})

const notice = (store: Store, id = 'a') => <EnglishPrompt store={store} target={id} runs={recipeOf(store, id)} />

it('keeps a paid translation on the original card when both notices disappear, without holding another card', async () => {
  const store = project(['灯塔', '灯塔'])
  const answer = Promise.withResolvers<string[]>()
  const translate = vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  const abort = vi.spyOn(api, 'agentTranslateAbort').mockResolvedValue(undefined)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const sent = vi.spyOn(api, 'run').mockResolvedValue({})
  const card = mount(notice(store))
  const panel = mount(notice(store))
  await panel.click('翻译成英文')
  expect(card.text()).toContain('小派正在翻译')
  expect(card.said()).not.toContain('翻译成英文')
  expect(translate).toHaveBeenCalledOnce()
  card.show(null)
  panel.show(notice(store, 'b'))
  expect(panel.said()).toContain('翻译成英文')
  await run(store, ['a', 'b'])
  expect(sent).not.toHaveBeenCalled()
  await run(store, ['b'])
  expect(sent.mock.calls.map(([ids]) => ids)).toEqual([['b']])
  await panel.settle(() => answer.resolve(['a lighthouse']))
  expect(abort).not.toHaveBeenCalled()
  expect(execute.mock.calls).toMatchObject([[{ args: { id: 'a', recipe: { english: [{ of: '灯塔', text: 'a lighthouse' }] } } }]])
  expect(recipeOf(store, 'b').english).toBeUndefined()
})

it('stopping from the other notice leaves a later translation in charge even when the first answer arrives late', async () => {
  const store = project(['灯塔'])
  const old = Promise.withResolvers<string[]>()
  const next = Promise.withResolvers<string[]>()
  const ask = vi.spyOn(api, 'agentTranslate').mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
  const abort = vi.spyOn(api, 'agentTranslateAbort').mockResolvedValue(undefined)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const card = mount(notice(store))
  const panel = mount(notice(store))
  await card.click('翻译成英文')
  await panel.click('停止')
  expect(abort).toHaveBeenCalledExactlyOnceWith(ask.mock.calls[0]![0].id)
  await panel.click('翻译成英文')
  await card.settle(() => old.resolve(['old']))
  expect(card.text()).toContain('小派正在翻译')
  expect(execute).not.toHaveBeenCalled()
  await card.settle(() => next.resolve(['new']))
  expect(execute.mock.calls).toMatchObject([[{ args: { id: 'a', recipe: { english: [{ text: 'new' }] } } }]])
})

it('a failed translation shows the problem and leaves the original available for generation', async () => {
  const store = project(['灯塔'])
  vi.spyOn(api, 'agentTranslate').mockRejectedValue(new Error('翻译失败'))
  const sent = vi.spyOn(api, 'run').mockResolvedValue({})
  const page = mount(notice(store))
  await page.click('翻译成英文')
  expect(page.tagged('p')).toContainEqual(expect.objectContaining({ role: 'alert' }))
  expect(page.said()).toContain('翻译成英文')
  await run(store, ['a'])
  expect(sent.mock.calls.map(([ids]) => ids)).toEqual([['a']])
})

it.each(['prompt', 'model', 'project', 'account', 'permission', 'removed'])(
  'does not apply an obsolete answer after a change of %s',
  async (what) => {
    const store = project(['灯塔'])
    const answer = Promise.withResolvers<string[]>()
    const ask = vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
    const page = mount(notice(store))
    await page.click('翻译成英文')
    expect(ask).toHaveBeenCalledOnce()
    page.show(null)
    const { doc, principal } = store.state
    const node = doc.nodes.a!
    const recipe = { ...recipeOf(store, 'a'), [what]: '港口' }
    if (what === 'project') store.set({ documentId: 'another' })
    else if (what === 'account') store.set({ principal: { ...principal, account: 'bob' } })
    else if (what === 'permission') store.set({ principal: { ...principal, scopes: ['view'] } })
    else if (what === 'removed') store.set({ doc: { nodes: {}, edges: {} } })
    else store.set({ doc: { ...doc, nodes: { a: { ...node, params: { ...node.params, recipe } } } } })
    await page.settle(() => answer.resolve(['a lighthouse']))
    expect(execute).not.toHaveBeenCalled()
  },
)
