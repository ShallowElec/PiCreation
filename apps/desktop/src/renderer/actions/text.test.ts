import type { Change, NodeRecord } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, PROMPT } from '@picreation/kernel/shared/image'
import { cardFootprint, intersects, pictureFootprint } from '@picreation/kernel/shared/layout'
import { readWords, TEXT, TEXT_OUT, textBox } from '@picreation/kernel/shared/text'
import { createElement } from 'react'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { CopyWords } from '../chrome/CopyWords'
import { mount } from '../fakeDom'
import { resumeEdits } from '../film/project'
import { keepStart, Store } from '../store'
import { toast } from '../toast'
import { left, saveAll } from '../unsaved'
import { named, withAdded, type Added } from './added'
import { run } from './image'
import { createText, dropAdded, hearAdded, textFor, writeAdded } from './text'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('document', { activeElement: null })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('sessionStorage', { getItem: () => null })
})

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
beforeEach(async () => {
  // The newest revision a test's commands brought lasts as long as a real page; the session taken anew forgets it.
  vi.spyOn(api, 'session').mockResolvedValueOnce(sessionOf('me'))
  await page(null).reload()
  vi.mocked(toast).mockClear()
})

/** A session of `id` with the project open, which holds `nodes` at revision 0. */
const sessionOf = (id: string, nodes: Record<string, NodeRecord> = {}) =>
  ({
    document: { nodes, edges: {} },
    project: { dir: '/a' },
    rev: 0,
    history: {},
    runs: [],
    principal: { id, scopes: ['view', 'edit', 'run'] },
  }) as unknown as Session

it('a text added just above a picture is placed so that, grown to its 12 lines, it does not cover the picture', () => {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const store = page(null)
  store.set({ doc: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 300 }, params } }, edges: {} } })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 't' }, rev: 1 })

  createText(store, { x: 160, y: 180 })
  const { position } = execute.mock.calls[0]?.[0].args as { position: { x: number; y: number } }
  const grown = cardFootprint({ ...position, ...textBox(Array.from({ length: 12 }, () => '行').join('\n')) })
  expect(intersects(grown, pictureFootprint({ x: 0, y: 300, w: 320, h: 240 }))).toBe(false)
})

/** A page at revision 0 holding picture `p` 320 × 240 with its top-left at `at`, or nothing. */
function page(at: { x: number; y: number } | null) {
  const params = { name: '灯塔', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  return new Store(sessionOf('me', at ? { p: { id: 'p', type: IMAGE, position: at, params } } : {}), { state: 'idle' })
}

it('a text added at the top edge of the window lands inside it', () => {
  const view = { x: 0, y: 0, w: 1600, h: 900 }
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 't' }, rev: 1 })

  createText(page(null), { x: 800, y: 0 }, view)
  const { position } = execute.mock.calls.at(-1)?.[0].args as { position: { x: number; y: number } }
  const card = cardFootprint({ ...position, ...textBox('') })
  expect(card.y >= view.y && card.y + card.h <= view.y + view.h).toBe(true)
})

/** Has `store` hear at revision `rev` that the kernel made node `t` as `request` asks. */
function made(store: Store, request: unknown, rev: number) {
  const { type, position, params } = (request as { args: Omit<NodeRecord, 'id'> }).args
  const after = { id: 't', type, position, params }
  store.update({ broadcast: { rev, actor: 'user', command: 'node.create', changes: [{ table: 'nodes', id: 't', after }] }, history: {} })
}

/**
 * A kernel asked for a text: `answers` has it make that as node `t`, elsewhere by now if `moved`, and say so; `make` waits
 * until the page has heard. It takes the words sent then.
 */
function kernel(store: Store) {
  /** The page hears of the person's step. */
  const step = (changes: Change[]) => {
    const rev = store.state.rev + 1
    store.update({ broadcast: { rev, actor: 'user:me', command: '', changes }, history: store.state.history })
    return rev
  }
  const execute = vi.spyOn(api, 'execute').mockReset()
  const answer = Promise.withResolvers<never>()
  execute.mockReturnValueOnce(answer.promise).mockImplementation(async ({ args }) => {
    const { id, params } = args as Pick<NodeRecord, 'id' | 'params'>
    const node = store.state.doc.nodes[id]
    const after = node && { ...node, params: { ...node.params, ...params } }
    return { ok: true, result: null, rev: after ? step([{ table: 'nodes', id, after }]) : store.state.rev }
  })
  const answers = (moved?: { x: number; y: number }) => {
    const { type, params, position } = store.state.added.at(-1)!.node!
    const after = { id: 't', type, position: moved ?? position, params: { ...params, text: '' } }
    const line = { id: 'e', from: { node: 't', port: TEXT_OUT }, to: { node: 'p', port: PROMPT } }
    const lines = store.state.doc.nodes['p'] ? [{ table: 'edges', id: 'e', after: line } as const] : []
    const rev = step([{ table: 'nodes', id: 't', after }, ...lines])
    answer.resolve({ ok: true, result: { id: 't', ids: ['t'] }, rev } as never)
  }
  const make = async (moved?: { x: number; y: number }) => {
    answers(moved)
    await vi.waitFor(() => expect(store.state.added.at(-1)).toMatchObject({ id: 't' }))
  }
  return { execute, answers, make }
}

/** A page with picture `p`, which takes a prompt. */
function pictured() {
  const store = page({ x: 0, y: 0 })
  const p = store.state.doc.nodes['p']!
  const offers = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, offers, '灯塔')
  store.set({ doc: { nodes: { p: { ...p, params: { ...p.params, recipe } } }, edges: {} } })
  return store
}

it('a text that finds no room in the window has the canvas bring it into sight at once', () => {
  // The picture's card fills the window, so the text can only go outside it.
  const view = { x: -40, y: -40, w: 400, h: 400 }
  const store = page({ x: 0, y: 0 })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const text = createText(store, { x: 160, y: 120 }, view)
  expect(store.state.bringIntoSight).toEqual({ ids: [text], clear: null })
})

it('a text stands on the canvas before the kernel has made it, and once it has, what was written on it by then is sent', async () => {
  const store = page(null)
  const { execute, make } = kernel(store)
  const text = createText(store, { x: 0, y: 0 })
  writeAdded(store, text, '雾中灯塔', '')
  const { doc, added } = store.state
  await make()
  expect([readWords(withAdded(doc, added).nodes[text])?.text, [...named(new Set([text]), store.state.added)]]).toEqual(['雾中灯塔', ['t']])
  await vi.waitFor(() => expect(left()).toEqual([]))
  expect(execute.mock.calls[1]?.[0]).toMatchObject({ command: 'node.setParams', args: { id: 't', params: { text: '雾中灯塔' } } })
})

it('a text the kernel did not answer for keeps its words, counts as unsaved, and is asked for again in the same words', async () => {
  const store = page(null)
  const execute = vi.spyOn(api, 'execute').mockReset().mockRejectedValue(new TypeError('Failed to fetch'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  await vi.waitFor(() => expect(store.state.added[0]?.notMade?.message).toBe('操作未完成，请重试'))
  expect(left()).toEqual(['提示词片段 1：未保存'])
  execute.mockResolvedValue({ ok: true, result: { id: 't' }, rev: 1 })
  store.state.added[0]!.notMade!.retry()
  const [first, ...again] = execute.mock.calls
  expect(again).toEqual([first, first])
  // It came in after all.
  made(store, first![0], 1)
  await vi.waitFor(() => expect([left(), store.state.added[0]?.notMade]).toEqual([[], undefined]))
})

it('words written on a text before the kernel has made it stay on its card while they cannot be saved, and count as unsaved', async () => {
  const store = page(null)
  const { execute, make } = kernel(store)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  execute.mockRejectedValue(new TypeError('Failed to fetch'))
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  await make()
  await vi.waitFor(() => expect(left()).toEqual(['「提示词片段 1」：未连接']))
  expect(readWords(store.state.doc.nodes['t'])?.text).toBe('雾中灯塔')
})

it.each([
  ['has its words waited for too', true, []],
  ['is named where its words are not saved in time', false, ['「提示词片段 1」：正在保存']],
])('a text made while everything is being saved %s', async (_, takes, unsaved) => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const store = page(null)
  // As on a page that has loaded, what is set on cards is asked to be saved before what is added.
  resumeEdits(store)
  const { execute, answers } = kernel(store)
  const taken = Promise.withResolvers<void>()
  const take = execute.getMockImplementation()!
  execute.mockImplementation(async (request) => (await taken.promise, take(request)))
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  const saved = vi.fn()
  void saveAll().then(saved)
  answers()
  await vi.advanceTimersByTimeAsync(1000)
  const before = saved.mock.calls.length
  if (takes) taken.resolve()
  await vi.advanceTimersByTimeAsync(3000)
  expect([before, saved.mock.calls]).toEqual([0, [[unsaved]]])
})

it('the words on a text not made yet are copied with the others that are not saved', async () => {
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const store = page(null)
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  await mount(createElement(CopyWords, { className: '' })).click('复制文字')
  expect(writeText).toHaveBeenCalledWith('「提示词片段 1」的文字\n雾中灯塔')
})

/** One window with the project open, whom `signIn` hands to another person there, and a text of `me` with words on it. */
async function handed() {
  const kept = new Map<string, string>()
  const store = page(null)
  keepStart(store, {
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, value),
    removeItem: (key) => void kept.delete(key),
  })
  hearAdded(store)
  const execute = vi.spyOn(api, 'execute').mockReset()
  execute.mockReturnValue(new Promise(() => undefined))
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  /** `id` signs in, with `nodes` in the project by then. */
  const signIn = async (id: string, nodes: Record<string, NodeRecord> = {}) => {
    vi.spyOn(api, 'session').mockResolvedValueOnce(sessionOf(id, nodes))
    await store.reload()
  }
  return { store, execute, signIn, request: execute.mock.calls[0]![0] as { args: Omit<NodeRecord, 'id'> } }
}

it('the words on a text not made yet are not the next person’s who signs in, and are back with theirs, sent as they ask', async () => {
  const { store, execute, signIn, request } = await handed()
  await signIn('bob')
  const next = [store.state.added, left()]
  await signIn('me')
  const [text] = store.state.added
  // The place it had among what was asked for on the page before says nothing on this one.
  expect(text?.begun).toBeUndefined()
  const back = [readWords(text?.node)?.text, text?.notMade?.message, left(), execute.mock.calls.length]
  text!.notMade!.retry()
  expect([next, back, execute.mock.calls[1]?.[0]]).toEqual([
    [[], []],
    ['雾中灯塔', '文字未保存，请重试', ['提示词片段 1：未保存'], 1],
    request,
  ])
})

it.each([
  ['made meanwhile, waits with its words on that one', '', ['t', '雾中灯塔']],
  ['made with its words after all, is done', '雾中灯塔', ['t', undefined]],
  ['made and written on by someone else, leaves theirs alone', '晴天', [undefined, '雾中灯塔']],
])('back with its person, a text %s', async (_, text, expected) => {
  const { store, execute, signIn, request } = await handed()
  await signIn('bob')
  await signIn('me', { t: { id: 't', ...request.args, params: { ...request.args.params, text } } })
  const [{ id, node }] = store.state.added as [Added]
  expect([id, readWords(node)?.text]).toEqual(expected)
  expect(execute).toHaveBeenCalledTimes(1)
})

it('the words on a text made while their person was away are sent to it as they ask', async () => {
  const { store, execute, signIn, request } = await handed()
  await signIn('bob')
  await signIn('me', { t: { id: 't', ...request.args } })
  store.state.added[0]!.notMade!.retry()
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
  expect(execute.mock.calls[1]![0]).toMatchObject({ command: 'node.setParams', args: { id: 't', params: { text: '雾中灯塔' } } })
})

it('words given up on a text made while their person was away leave it as the document has it', async () => {
  const { store, signIn, request } = await handed()
  await signIn('bob')
  await signIn('me', { t: { id: 't', ...request.args } })
  dropAdded(store, store.state.added[0]!.key)
  expect([withAdded(store.state.doc, store.state.added), left()]).toEqual([store.state.doc, []])
})

it('the words brought back with their person to a text deleted since are let go of, to be copied', async () => {
  const { store, signIn, request } = await handed()
  await signIn('bob')
  await signIn('me', { t: { id: 't', ...request.args } })
  store.set({ doc: { nodes: {}, edges: {} } })
  expect([withAdded(store.state.doc, store.state.added).nodes, left()]).toEqual([{}, []])
  expect(vi.mocked(toast).mock.calls.map(([said, , , words]) => [said, words])).toEqual([
    ['卡片已删除，未保存的文字可在详情中复制', expect.stringContaining('雾中灯塔')],
  ])
})

it('a text deleted before its answer came says so, and asked for again is another', async () => {
  const store = page(null)
  const execute = vi
    .spyOn(api, 'execute')
    .mockReset()
    .mockResolvedValue({ ok: true, result: { id: 't' }, rev: 0 })
  createText(store, { x: 0, y: 0 })
  await vi.waitFor(() => expect(store.state.added[0]?.notMade?.message).toBe('内容已被删除，请重试'))
  store.state.added[0]!.notMade!.retry()
  const [first, again] = execute.mock.calls.map(([request]) => request)
  expect([again?.args, again?.id === first?.id]).toEqual([first?.args, false])
})

it('words on a text someone else wrote on before its answer came are saved beside theirs', async () => {
  const store = page(null)
  const { execute, answers } = kernel(store)
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  const { node } = store.state.added[0]!
  answers()
  const after = { ...node!, id: 't', params: { ...node!.params, text: '晴天' } }
  const theirs = { rev: 2, actor: 'user:bob' as const, command: '', changes: [{ table: 'nodes' as const, id: 't', after }] }
  store.update({ broadcast: theirs, history: {} })
  await vi.waitFor(() => expect(left()).toEqual([]))
  expect(execute.mock.calls.slice(1).map(([{ args }]) => args)).toEqual([{ id: 't', params: { text: '晴天雾中灯塔' } }])
})

it('a text being written as the kernel makes it goes on being written, as tall as its lines', async () => {
  const store = page(null)
  const { make } = kernel(store)
  const text = createText(store, { x: 0, y: 0 })
  store.set({ writeText: text, growing: { id: text, h: 136 } })
  await make()
  expect([store.state.writeText, store.state.growing]).toEqual(['t', { id: 't', h: 136 }])
})

it('a text deleted before the kernel has its words leaves none unsaved, and the words to be copied', async () => {
  const store = page(null)
  const { execute, make } = kernel(store)
  execute.mockReturnValue(new Promise(() => undefined))
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  await make()
  const before = left()
  store.set({ doc: { nodes: {}, edges: {} } })
  expect([before, left()]).toEqual([['「提示词片段 1」：正在保存'], []])
  expect(vi.mocked(toast).mock.calls.map(([said, , , words]) => [said, words])).toEqual([
    ['卡片已删除，未保存的文字可在详情中复制', expect.stringContaining('雾中灯塔')],
  ])
})

it('a picture run while words wait on a text that feeds it says so, and is started once, when the kernel has them', async () => {
  const store = pictured()
  const { make } = kernel(store)
  const asked = vi
    .spyOn(api, 'run')
    .mockReset()
    .mockResolvedValue({} as never)
  writeAdded(store, textFor(store, 'p')!, '雾中灯塔', '')
  const running = [run(store, ['p']), run(store, ['p'])]
  const before = [asked.mock.calls.length, [...store.state.starting]]
  await make()
  await Promise.all(running)
  expect([before, asked.mock.calls, store.state.starting.size]).toEqual([[0, [['p', '提示词片段 1 正在保存']]], [[['p'], undefined]], 0])
  expect(vi.mocked(toast).mock.calls).toEqual([['已在排队']])
})

it('a picture run while words wait on a text that feeds it is not started for the next person who signs in, nor said to be', async () => {
  const { store, signIn } = await handed()
  const asked = vi.spyOn(api, 'run').mockReset()
  store.set({ added: store.state.added.map((a) => ({ ...a, feeds: 'p' })), doc: pictured().state.doc })
  const running = run(store, ['p'])
  await signIn('bob', pictured().state.doc.nodes)
  await running
  expect([asked.mock.calls, vi.mocked(toast).mock.calls]).toEqual([[], []])
})

it('a picture run while a text waits that does not feed it is started at once', async () => {
  const store = pictured()
  kernel(store)
  const asked = vi
    .spyOn(api, 'run')
    .mockReset()
    .mockResolvedValue({} as never)
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  await run(store, ['p'])
  expect(asked).toHaveBeenCalledTimes(1)
})

it('a text moved before the page has it gets the words written on it, as the answer tells which it is', async () => {
  const store = page(null)
  const { execute, make } = kernel(store)
  writeAdded(store, createText(store, { x: 0, y: 0 }), '雾中灯塔', '')
  await make({ x: 900, y: 0 })
  expect(execute.mock.calls[1]?.[0]).toMatchObject({ command: 'node.setParams', args: { id: 't', params: { text: '雾中灯塔' } } })
})

it('someone else’s text just like it in its place is not taken for a text the kernel has not answered for', () => {
  const store = page(null)
  const { execute } = kernel(store)
  createText(store, { x: 0, y: 0 })
  made(store, execute.mock.calls[0]![0], 1)
  expect(store.state.added[0]?.id).toBeUndefined()
})

it.each([
  ['undone while its step is the newest, so that 撤销 does not bring it back', 1, ['undo']],
  ['deleted after a later step', 5, ['node.delete']],
])('a text closed before the kernel has made it is %s', async (_, undoRev, takes) => {
  const store = page(null)
  const { execute, answers } = kernel(store)
  const undoing = vi.spyOn(api, 'undo').mockReset().mockResolvedValue({ ok: false, code: 'nothing_to_undo', message: '', rev: 1 })
  const text = createText(store, { x: 0, y: 0 })
  answers()
  store.set({ history: { undoRev }, rev: 5 })
  dropAdded(store, text)
  const taken = () => [...undoing.mock.calls.map(() => 'undo'), ...execute.mock.calls.slice(1).map(([{ command }]) => command)]
  await vi.waitFor(() => expect(taken()).toEqual(takes))
})

/**
 * Picture `p`, fed by one text, is given another, which is closed before the kernel has made it, as step 1, and the
 * picture is started. By then the person's newest step is at `undoRev`. What is done then, in order.
 */
async function closedAndRun(undoRev: number) {
  const store = pictured()
  const old = { id: 'o', type: TEXT, position: { x: -400, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } }
  const line = { id: 'l', from: { node: 'o', port: TEXT_OUT }, to: { node: 'p', port: PROMPT } }
  const before = { nodes: { ...store.state.doc.nodes, o: old }, edges: { l: line } }
  store.set({ doc: before })
  const { execute, answers } = kernel(store)
  const done: unknown[] = []
  vi.spyOn(api, 'undo').mockImplementation(async (_, meant) => {
    done.push(['undo', meant])
    store.ownRev = 2
    store.set({ doc: before, rev: 2, history: {} })
    return { ok: true, result: { label: '粘贴', kept: 0, nodes: ['t'] }, rev: 2 }
  })
  vi.spyOn(api, 'run').mockImplementation(async (ids) => (done.push(['run', ids]), {}))
  const text = textFor(store, 'p')!
  answers()
  // A step the page heard of came with a revision.
  store.set({ history: { undoRev }, rev: Math.max(2, undoRev) })
  dropAdded(store, text)
  const running = run(store, ['p'])
  const why = store.state.starting.get('p')
  await running
  return { store, why, done, sent: execute.mock.calls.length }
}

it('a text closed on its way is undone, so that the one it took the place of is back before the picture starts', async () => {
  const { store, why, done, sent } = await closedAndRun(1)
  expect({ why, done, sent, added: store.state.added }).toEqual({
    why: '提示词片段 2 正在移除',
    done: [
      ['undo', { step: 1 }],
      ['run', ['p']],
    ],
    sent: 1,
    added: [],
  })
})

it('a picture that waits for the words on a text does not start once that is closed, which says so, and can be started again', async () => {
  const store = pictured()
  kernel(store)
  const asked = vi.spyOn(api, 'run').mockReset().mockResolvedValue({})
  const text = textFor(store, 'p')!
  writeAdded(store, text, '雾中灯塔', '')
  const running = run(store, ['p'])
  dropAdded(store, text)
  await running
  expect([vi.mocked(toast).mock.calls, asked.mock.calls, store.state.starting.size]).toEqual([[['提示词片段 1 已关闭，未生成']], [], 0])
})

it('a text closed while the one added before it at the same picture is on its way is never asked for', async () => {
  const store = pictured()
  const { execute, make } = kernel(store)
  textFor(store, 'p')
  const later = textFor(store, 'p')!
  dropAdded(store, later)
  await make()
  expect([execute.mock.calls.length, store.state.added.length]).toEqual([1, 1])
})

it('a text closed on its way that a later step keeps from being undone stands, and the picture does not start', async () => {
  const { store, done, sent } = await closedAndRun(5)
  expect({ done, sent, added: store.state.added }).toMatchObject({ done: [], sent: 1, added: [{ id: 't', closing: undefined }] })
  expect(vi.mocked(toast).mock.calls).toEqual([['之后又改过项目，请用工具栏的「撤销」逐步撤销'], ['提示词片段 2 未移除，未生成']])
})

it('a text closed on its way that the kernel then refuses is gone, and holds no picture back', async () => {
  const store = pictured()
  vi.spyOn(api, 'execute').mockReset().mockResolvedValue({ ok: false, code: 'denied', message: '', rev: 0 })
  const asked = vi.spyOn(api, 'run').mockReset().mockResolvedValue({})
  dropAdded(store, textFor(store, 'p')!)
  await run(store, ['p'])
  expect([store.state.added, asked.mock.calls.length]).toEqual([[], 1])
})

it('an empty text the kernel makes as someone else signs in stays, as it is not theirs to delete', async () => {
  const { store, execute, signIn } = await handed()
  const answer = Promise.withResolvers<never>()
  execute.mockReset().mockReturnValue(answer.promise)
  createText(store, { x: 0, y: 400 })
  const params = { name: '提示词片段 2', text: '' }
  await signIn('bob', { t: { id: 't', type: TEXT, position: { x: 0, y: 400 }, params } })
  answer.resolve({ ok: true, result: { id: 't' }, rev: 0 } as never)
  // All that follows from the answer, has by the next task.
  await new Promise((resolve) => setTimeout(resolve))
  expect(execute).toHaveBeenCalledTimes(1)
})

it('another text standing where one was put is not taken for it, though no answer came', async () => {
  const store = page(null)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const execute = vi.spyOn(api, 'execute').mockReset().mockRejectedValue(new TypeError('Failed to fetch'))
  createText(store, { x: 0, y: 0 })
  const { args } = execute.mock.calls[0]![0] as { args: NodeRecord }
  made(store, { args: { ...args, params: { ...args.params, name: '晴' } } }, 1)
  await vi.waitFor(() => expect(store.state.added[0]?.notMade).toBeDefined())
  expect(store.state.added[0]?.id).toBeUndefined()
})

it('a second text added before the kernel has made the first has a name and a place of its own', () => {
  const store = page(null)
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  createText(store, { x: 0, y: 0 })
  createText(store, { x: 0, y: 0 })
  const [one, two] = store.state.added.map((a) => a.node!)
  expect([one?.params.name, two?.params.name]).toEqual(['提示词片段 1', '提示词片段 2'])
  expect(intersects({ ...one!.position, ...textBox('') }, { ...two!.position, ...textBox('') })).toBe(false)
})
