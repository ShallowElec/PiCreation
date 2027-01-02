import type { Actor } from '@picreation/core'
import { PROTOCOL, type RunState, type Session, type Update } from '@picreation/kernel/shared/api'
import { defaultRecipe, type Recipe } from '@picreation/kernel/shared/image'
import type { DownloadGroup } from '@picreation/kernel/shared/models'
import { act, createElement } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { savePreferences, saveSettings } from './actions/commands'
import type { Draft } from './actions/image'
import { api, start } from './bridge'
import { mount } from './fakeDom'
import {
  chooseShot,
  connect,
  keepShot,
  keepShotEnglish,
  keepStart,
  keepUnsent,
  onPluginEvent,
  removeNext,
  Store,
  type AwaitedStart,
  type StartDraft,
} from './store'
import { keep, toast } from './toast'
import { register } from './unsaved'

vi.mock(import('./toast'), async (original) => ({ ...(await original()), toast: vi.fn(), keep: vi.fn() }))

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** The page's event stream, whose events the test fires. */
class FakeSource {
  static last: FakeSource | undefined
  readonly #listeners = new Map<string, (event: { data?: string }) => void>()
  constructor() {
    FakeSource.last = this
  }
  addEventListener(type: string, listener: (event: { data?: string }) => void): void {
    this.#listeners.set(type, listener)
  }
  close(): void {}
  fire(type: string, data?: unknown): void {
    this.#listeners.get(type)?.({ data: JSON.stringify(data) })
  }
  drop(): void {
    this.#listeners.get('error')?.({})
  }
}

it('a plugin’s event reaches only the listeners of that plugin and topic', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ app: 'PiCreation', version: '0.0.0', protocol: PROTOCOL })))
  vi.stubGlobal('EventSource', FakeSource)
  const started = start()
  await vi.waitFor(() => expect(FakeSource.last).toBeDefined())
  FakeSource.last?.fire('open')
  await started
  const heard: unknown[] = []
  for (const [plugin, topic] of [
    ['test.a', 't'],
    ['test.a', 'u'],
    ['test.b', 't'],
  ] as const) {
    onPluginEvent(plugin, topic, (payload) => heard.push([plugin, topic, payload]))
  }
  FakeSource.last?.fire('plugin', { plugin: 'test.a', topic: 't', payload: { done: 1 } })
  expect(heard).toEqual([['test.a', 't', { done: 1 }]])
})

/** Node `id`, which `actor` added. */
const added = (rev: number, actor: Actor, id: string): Update => ({
  broadcast: {
    rev,
    actor,
    command: 'node.add',
    changes: [{ table: 'nodes', id, after: { id, type: 'image', position: { x: 0, y: 0 }, params: {} } }],
  },
  history: {},
})

/** A store for a page whose holder has `account`, as a server's person does, and a write to it by `actor`. */
function page(account?: string) {
  const principal = { name: '小林', kind: 'person', scopes: ['view', 'edit'], ...(account === undefined ? {} : { account }) }
  const store = new Store(
    { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { dir: '/a' }, principal } as unknown as Session,
    { state: 'idle' },
  )
  return { store, write: (rev: number, actor: Actor, id: string) => store.update(added(rev, actor, id)) }
}

it('changes wires without invalidating the visible cards and keeps earlier snapshots intact when deleting both', () => {
  const { store, write } = page()
  write(1, 'user', 'a')
  write(2, 'user', 'b')
  const cards = store.state.doc.nodes
  const edge = { id: 'wire', from: { node: 'a', port: 'out' }, to: { node: 'b', port: 'reference' } }
  store.update({
    broadcast: { rev: 3, actor: 'user', command: 'edge.connect', changes: [{ table: 'edges', id: edge.id, after: edge }] },
    history: {},
  })
  const wired = store.state.doc
  expect(wired.nodes).toBe(cards)
  store.update({
    broadcast: {
      rev: 4,
      actor: 'user',
      command: 'node.delete',
      changes: [
        { table: 'edges', id: edge.id, before: edge },
        { table: 'nodes', id: 'b', before: cards.b },
      ],
    },
    history: {},
  })
  expect(store.state.doc).toEqual({ nodes: { a: cards.a }, edges: {} })
  expect(wired.edges.wire).toEqual(edge)
  expect(wired.nodes.b?.id).toBe('b')
})

it.each<[string, RunState[]]>([
  ['is cancelled or done', []],
  ['fails', [{ node: 'a', state: 'failed', kind: 'generate', message: '显存不足' }]],
])('a picture the person ran is theirs until that run %s, on a card or not, and no other with it', (_, after) => {
  const { store } = page()
  const queued = (node: string): RunState => ({ node, state: 'queued', kind: 'generate' })
  const push = (runs: RunState[]) => store.pushed({ runs: new Map(runs.map((run) => [run.node, run])) })
  store.set({ ordered: ['a', 'b'] })
  push([queued('a')])
  expect(store.state.ordered).toEqual(['a', 'b'])
  push(after)
  expect(store.state.ordered).toEqual(['b'])
})

it('a refusal before queueing releases only that picture, not one awaiting its first reply or one still running', () => {
  const { store } = page()
  const running: RunState = { node: 'c', state: 'running', kind: 'generate', progress: 0.3 }
  const refused: RunState = { node: 'a', state: 'failed', kind: 'generate', message: '参考图还没有结果' }
  store.set({ ordered: ['a', 'b', 'c'] })
  store.pushed({ runs: new Map([['c', running]]) })
  store.pushed({ runs: new Map([refused, running].map((run) => [run.node, run])) })
  expect(store.state.ordered).toEqual(['b', 'c'])
})

const settings = { model: 'm', tier: '', width: 1024, height: 1024, count: 1 }
const offered = { capabilities: [], models: [], samplers: [], schedulers: [], controls: [] }
/** What was written on an empty canvas: `prompt`, and the models picked for it and to start with. */
const written = (prompt: string): StartDraft => ({ recipe: defaultRecipe(settings, offered, prompt), picked: true, offer: 'sd' })

/** A window, by how a page loads in it with the project in `dir` for the person of `account`. */
function windowed(writing?: () => void) {
  const kept = new Map<string, string>()
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writing?.()
      kept.set(key, value)
    },
    removeItem: (key: string) => void kept.delete(key),
  }
  return (dir: string, account: string, downloads: DownloadGroup[] = []) => {
    const session = {
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      project: { name: '未命名项目', dir },
      principal: { account },
      downloads: { downloads },
    }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepStart(store, storage)
    return store
  }
}

it.each<[string, StartDraft, [dir: string, account: string], StartDraft]>([
  ['the words and the choices of this project', written('海边的灯塔'), ['/a', 'ann'], written('海边的灯塔')],
  ['none of another project', written('海边的灯塔'), ['/b', 'ann'], {}],
  ['none of another person', written('海边的灯塔'), ['/a', 'bob'], {}],
  // The sample clears a project without words away, and the next one gets its folder.
  ['no choices made without words', written(' '), ['/a', 'ann'], {}],
])('an empty canvas opened again in this window has %s', (_, start, [dir, account], shown) => {
  const load = windowed()
  load('/a', 'ann').set({ start })
  expect(load(dir, account).state.start).toEqual(shown)
})

it.each<[string, string | null | undefined, string, string | null | undefined]>([
  ['the shot selected', 's3', '/a', 's3'],
  ['none after the person let go of it', null, '/a', null],
  ['none chosen where none was', undefined, '/a', undefined],
  ['none chosen in another project', 's3', '/b', undefined],
])('a project opened again in this window has %s', (_, shot, dir, shown) => {
  const kept = new Map<string, string>()
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
  /** The page as it loads with the project in `dir`. */
  const load = (dir: string) => {
    const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { name: '潮汐来信', dir } }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepShot(store, storage)
    return store
  }
  const left = load('/a')
  if (shot !== undefined) chooseShot(left, shot)
  expect(load(dir).state.focusShot).toBe(shown)
})

/** A device, by how a page loads on it with the project in `dir` for the person of `account`. */
function device(stored?: string) {
  const kept = new Map<string, string>(stored === undefined ? [] : [['picreation.unsent', stored]])
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
  return (dir: string, account: string) => {
    const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { name: '潮汐来信', dir }, principal: { account } }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepUnsent(store, storage)
    keepShotEnglish(store, storage)
    return store
  }
}

it('restores a shot translation for its project and person only, including a handover in the same window', () => {
  const load = device()
  const here = load('/a', 'ann')
  const english = { 'shot:s1': [{ of: '码头', text: 'a pier' }] }
  here.set({ shotEnglish: english })
  const next = load('/a', 'ann')
  expect(next.state.shotEnglish).toEqual(english)
  expect(load('/b', 'ann').state.shotEnglish).toEqual({})
  expect(load('/a', 'bob').state.shotEnglish).toEqual({})
  const switchTo = (account: string) => next.set({ principal: { ...next.state.principal, account, scopes: ['view', 'edit'] } })
  switchTo('bob')
  expect(next.state.shotEnglish).toEqual({})
  switchTo('ann')
  expect(next.state.shotEnglish).toEqual(english)
})

it('keeps a shot translation when a project pauses to open another and when its kernel restarts', () => {
  const load = device()
  const here = load('/a', 'ann')
  const english = { 'shot:s1': [{ of: '码头', text: 'a pier' }] }
  here.set({ shotEnglish: english })
  here.set({ paused: true, online: false })
  expect(load('/b', 'ann').state.shotEnglish).toEqual({})
  const back = load('/a', 'ann')
  expect(back.state.shotEnglish).toEqual(english)
  back.set({ documentId: 'restarted' })
  expect(back.state.shotEnglish).toEqual(english)
  expect(load('/a', 'ann').state.shotEnglish).toEqual(english)
})

it('keeps valid shot translations after a damaged entry on this device', () => {
  const here = device()('/a', 'ann')
  const good = [{ of: '码头', text: 'a pier' }]
  const getItem = () => JSON.stringify({ 'shot:s1': good, 'shot:s2': [{ of: '灯塔', text: 12 }], 'shot:s3': [{ of: '海', text: '' }] })
  keepShotEnglish(here, { getItem, setItem: vi.fn() })
  expect(here.state.shotEnglish).toEqual({ 'shot:s1': good })
})

const DAY = 24 * 3_600_000

it.each<[string, (page: Store) => void, [dir: string, account: string], object]>([
  ['what was typed beside its pages and not sent', () => undefined, ['/a', 'ann'], { comment: '等潮水退去。' }],
  ['it for 30 days', () => vi.setSystemTime(30 * DAY), ['/a', 'ann'], { comment: '等潮水退去。' }],
  ['none of it after 30 days', () => vi.setSystemTime(30 * DAY + 1), ['/a', 'ann'], {}],
  ['none of it once it was sent', (page) => page.set({ unsent: {} }), ['/a', 'ann'], {}],
  ['none of it once the device was removed', (page) => page.set({ signedOut: 'removed' }), ['/a', 'ann'], {}],
  ['it while the account is disabled', (page) => page.set({ signedOut: 'disabled' }), ['/a', 'ann'], { comment: '等潮水退去。' }],
  ['it when nothing says why it is signed out', (page) => page.set({ signedOut: 'unsaid' }), ['/a', 'ann'], { comment: '等潮水退去。' }],
  ['none of another project', () => undefined, ['/b', 'ann'], {}],
  ['none of another person', () => undefined, ['/a', 'bob'], {}],
])('a project opened again on this device has %s', (_, since, [dir, account], shown) => {
  vi.useFakeTimers({ now: 0, toFake: ['Date'] })
  onTestFinished(() => void vi.useRealTimers())
  const load = device()
  const page = load('/a', 'ann')
  page.set({ unsent: { comment: '等潮水退去。' } })
  since(page)
  expect(load(dir, account).state.unsent).toEqual(shown)
})

it.each(['null', '[]', '{"ann"'])('keeps what is typed again on a device where what it kept is damaged: %s', (stored) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const load = device(stored)
  load('/a', 'ann').set({ unsent: { comment: '等潮水退去。' } })
  expect(load('/a', 'ann').state.unsent).toEqual({ comment: '等潮水退去。' })
})

it('two windows on one project keep what is typed in either', () => {
  const load = device()
  const [one, other] = [load('/a', 'ann'), load('/a', 'ann')]
  one.set({ unsent: { comment: '等潮水退去。' } })
  other.set({ unsent: { setting: '灯塔' } })
  expect(load('/a', 'ann').state.unsent).toEqual({ comment: '等潮水退去。', setting: '灯塔' })
})

it('a page someone else signs in to shows what they typed there themselves, and keeps the first person’s for them', async () => {
  const load = device()
  load('/a', 'bob').set({ unsent: { setting: '灯塔' } })
  const page = load('/a', 'ann')
  page.set({
    unsent: { comment: '等潮水退去。' },
    agentDraft: '草稿只留给我',
    agentDrafts: [{ name: 'Agent', text: '待确认的拟稿' }],
    agentPrompts: [{ turn: 't1', text: '上一轮' }],
  })
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    project: { name: '潮汐来信', dir: '/a' },
    principal: { account: 'bob' },
  }
  vi.spyOn(api, 'session').mockResolvedValueOnce(session as unknown as Session)
  vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
  await page.reload()
  expect([page.state.unsent, load('/a', 'ann').state.unsent]).toEqual([{ setting: '灯塔' }, { comment: '等潮水退去。' }])
  expect([page.state.agentDraft, page.state.agentDrafts, page.state.agentPrompts]).toEqual(['', [], []])
})

/** A start asked for in this window, which picture `p` waits on. */
const awaited: AwaitedStart = { ask: 3, call: 'asking', plan: 'sdxl', picture: 'p' }

/** A new picture still being written as the page goes. */
const unmade: Draft = { at: { x: 3, y: 4 }, recipe: defaultRecipe(settings, offered, '海边的灯塔'), inputs: [] }
/** One the kernel was asked for, the page gone before the answer. */
const sent: Draft = {
  ...unmade,
  at: { x: 900, y: 4 },
  ask: {
    id: 'second',
    params: { name: '灯塔', recipe: unmade.recipe, results: [], current: 0, size: 320, steps: [], outputs: {} },
    lines: [],
    use: false,
    kept: unmade.recipe,
  },
}
/** The start it waits on. */
const asked: AwaitedStart = { ask: 3, call: 'asking', plan: 'sdxl' }

it.each<[string, Draft[], [dir: string, account: string], Draft[], AwaitedStart | null]>([
  [
    'is there once this project is opened again, every one of them, with its wait',
    [unmade, sent, { ...unmade, at: { x: 1800, y: 4 } }],
    ['/a', 'ann'],
    [unmade, sent, { ...unmade, at: { x: 1800, y: 4 } }],
    { ...asked, ask: 0, call: 'taken' },
  ],
  ['is no other project’s', [unmade], ['/b', 'ann'], [], null],
  ['is no other person’s', [unmade], ['/a', 'bob'], [], null],
  // The next new picture would run by itself for a start it never asked for.
  ['that went takes its wait along', [], ['/a', 'ann'], [], null],
  ['an older version wrote takes its wait along', [{ ...unmade, recipe: {} as Recipe }], ['/a', 'ann'], [], null],
])('a new picture still being written as the page went %s', (_, drafts, [dir, account], shown, waits) => {
  const load = windowed()
  load('/a', 'ann').set({ drafts, awaitingStart: asked })
  const { state } = load(dir, account)
  expect([state.drafts, state.awaitingStart]).toEqual([shown, waits])
})

it.each<[string, [dir: string, account: string], AwaitedStart | null]>([
  // Nothing answers this page whether the start was taken, so it goes by what comes of it.
  ['waits on once this project is opened again', ['/a', 'ann'], { ...awaited, ask: 0, call: 'taken' }],
  ['is no other project’s', ['/b', 'ann'], null],
  ['is no other person’s', ['/a', 'bob'], null],
])('a picture that waited on a start in this window %s', (_, [dir, account], shown) => {
  const load = windowed()
  load('/a', 'ann').set({ awaitingStart: awaited })
  expect(load(dir, account).state.awaitingStart).toEqual(shown)
})

const discarded: DownloadGroup = { id: 'old', starter: 'sdxl', name: 'SDXL', state: 'cancelled', bytes: 0, parts: [] }

it('a cancellation first seen on reopening survives clearing the queue and reopening again, only for that person', () => {
  const writing = vi.fn()
  const load = windowed(writing)
  load('/a', 'ann').set({ awaitingStart: { ...awaited, keepModel: true } })
  load('/a', 'bob').set({ awaitingStart: awaited })
  writing.mockClear()
  const back = load('/a', 'ann', [discarded])
  expect(back.state.awaitingStart).toMatchObject({ cancellation: 'final', picture: 'p', keepModel: true })
  back.set({ downloads: { ...back.state.downloads, downloads: [] } })
  const again = load('/a', 'ann', [{ ...discarded, id: 'new', state: 'running' }])
  expect(again.state.awaitingStart).toMatchObject({ cancellation: 'final', picture: 'p', keepModel: true })
  expect(load('/a', 'bob').state.awaitingStart).toEqual({ ...awaited, ask: 0, call: 'taken' })
  expect(writing).toHaveBeenCalledOnce()
})

it('a cancellation undone while away stays undone on a second reopening', () => {
  const load = windowed()
  load('/a', 'ann', [{ ...discarded, state: 'paused', cancelPending: true }]).set({ awaitingStart: awaited })
  const back = load('/a', 'ann', [{ ...discarded, state: 'running' }])
  expect(back.state.awaitingStart).toEqual({ ...awaited, ask: 0, call: 'taken' })
  expect(load('/a', 'ann').state.awaitingStart).toEqual({ ...awaited, ask: 0, call: 'taken' })
})

it('a full window store cannot prevent the current page from honouring a cancellation', () => {
  const writing = vi.fn()
  const load = windowed(writing)
  load('/a', 'ann').set({ awaitingStart: awaited })
  const full = new Error('QuotaExceededError')
  const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  writing.mockImplementationOnce(() => {
    throw full
  })
  const back = load('/a', 'ann', [discarded])
  expect(back.state.awaitingStart).toMatchObject({ picture: 'p', cancellation: 'final' })
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('draft'), full)
  logged.mockRestore()
})

it('keeps unsaved pictures and text apart through two sign-ins when the tab has no room', async () => {
  const { store } = page('ann')
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const full = () => {
    throw new DOMException('Full', 'QuotaExceededError')
  }
  keepStart(store, { getItem: () => null, setItem: full, removeItem: full })
  const login = async (account: string) => {
    vi.spyOn(api, 'session').mockResolvedValueOnce({
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      project: { dir: '/a' },
      principal: { account, scopes: ['view', 'edit'] },
    } as unknown as Session)
    await store.reload()
  }
  const node = { id: 'new', type: 'text', position: { x: 20, y: 30 }, params: { name: '旁白', text: '还没有发出' } }
  store.set({ start: written('原稿'), drafts: [unmade], added: [{ key: node.id, node }] })
  await login('bob')
  expect([store.state.start, store.state.drafts, store.state.added]).toEqual([{}, [], []])
  store.set({ start: written('另一人的草稿') })
  await login('ann')
  expect(store.state.start.recipe?.prompt).toBe('原稿')
  expect(store.state.drafts).toMatchObject([{ recipe: { prompt: '海边的灯塔' } }])
  expect(store.state.added).toEqual([{ key: node.id, node }])
  await login('bob')
  expect([store.state.start.recipe?.prompt, store.state.added]).toEqual(['另一人的草稿', []])
})

it('a page someone else signs in to has nothing of how the first person started the project', async () => {
  const { store } = page('ann')
  store.set({ start: written('海边的灯塔'), awaitingStart: awaited, drafts: [unmade] })
  const principal = { account: 'bob', scopes: ['view', 'edit'] }
  const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { dir: '/a' }, principal } as unknown as Session
  vi.spyOn(api, 'session').mockResolvedValueOnce(session)
  vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
  await store.reload()
  const { start, awaitingStart, drafts } = store.state
  expect([start, awaitingStart, drafts]).toEqual([{}, null, []])
})

it('says until it is closed that a kernel that came back lost tasks a platform may charge for, with the way there', async () => {
  const { store } = page()
  const lostTasks = { project: '灯塔', mayBill: true }
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    project: { dir: '/a' },
    principal: { scopes: [] },
    preferences: {},
    lostTasks,
  }
  vi.spyOn(api, 'session').mockResolvedValueOnce(session as unknown as Session)
  vi.mocked(toast).mockReset().mockReturnValue(7)
  await store.reload()
  const [said, , action] = vi.mocked(toast).mock.lastCall!
  action!.run()
  expect([said, vi.mocked(keep).mock.lastCall, store.state.place]).toEqual([
    '「灯塔」的部分任务记录已损坏，云端任务可能仍在计费',
    [7],
    { place: 'engines' },
  ])
})

it('a page that takes the session again has caught up with its own commands only once that is in', async () => {
  const { store, write } = page()
  const again = Promise.withResolvers<Session>()
  vi.spyOn(api, 'session').mockReturnValueOnce(again.promise)
  await store.noteSending(Promise.resolve({ rev: 2 }))
  const caughtUp = vi.fn()
  void store.caughtUp().then(caughtUp)
  const back = store.reload()
  // Who else is on the project is told as the connection comes back, before the session is.
  store.set({ clients: [] })
  write(2, 'user', 'made')
  await Promise.resolve()
  const early = caughtUp.mock.calls.length
  const { document, project, principal } = { document: { nodes: {}, edges: {} }, project: { dir: '/a' }, principal: { scopes: [] } }
  again.resolve({ document, rev: 2, runs: [], project, principal } as unknown as Session)
  await back
  await Promise.resolve()
  expect([early, caughtUp.mock.calls.length]).toEqual([0, 1])
})

it('lets a new document settle without a lost answer and ignores its old revision if it finally arrives', async () => {
  const { openOnce, session } = tab()
  Object.assign(session, { documentId: 'before' })
  const store = await openOnce()
  const late = Promise.withResolvers<{ rev: number }>()
  const sent = store.noteSending(late.promise)
  const leaving = store.settled()
  Object.assign(session, { documentId: 'after' })
  await store.reload()
  await leaving
  expect(store.settled()).toBeNull()
  late.resolve({ rev: 17 })
  await sent
  expect([store.state.documentId, store.state.rev, store.settled()]).toEqual(['after', 0, null])
})

it('misses no change where the connection comes back before the last ask for the session has failed', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const { store, write } = page()
  const again = Promise.withResolvers<Response>()
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockReturnValue(again.promise))
  store.reload().catch(() => undefined)
  await vi.advanceTimersByTimeAsync(500)
  const back = store.reload()
  await vi.advanceTimersByTimeAsync(500)
  write(2, 'user', 'made since')
  const nodes = { missed: { id: 'missed', type: 'image', position: { x: 0, y: 0 }, params: {} } }
  again.resolve(Response.json({ document: { nodes, edges: {} }, rev: 1, runs: [], project: { dir: '/a' }, principal: { scopes: [] } }))
  await back
  expect(Object.keys(store.state.doc.nodes)).toEqual(['missed', 'made since'])
})

/** The page in one tab of a browser, loaded as often as `openOnce` is called, by `load` if given. */
function tab(load = connect) {
  const sessionStorageMap = new Map<string, string>()
  const localStorageMap = new Map<string, string>()
  const reload = vi.fn()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('document', { activeElement: null })
  vi.stubGlobal('location', { hostname: '127.0.0.1', pathname: '/', reload })
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => sessionStorageMap.get(k) ?? null,
    setItem: (k: string, v: string) => void sessionStorageMap.set(k, v),
    removeItem: (k: string) => void sessionStorageMap.delete(k),
  })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => localStorageMap.get(k) ?? null,
    setItem: (k: string, v: string) => void localStorageMap.set(k, v),
  })
  const session = {
    project: { name: '未命名项目', dir: '/projects/a' },
    document: { nodes: {}, edges: {} },
    rev: 0,
    history: {},
    backend: { models: [], backends: [], runsOn: {} },
    runs: [],
    llmSpent: [],
    spent: [],
    settings: {},
    preferences: { keys: {}, remoteMachines: false, budget: null },
    app: { version: '0.0.0' },
    plugins: { plugins: [] },
    contributions: { entries: [] },
    components: [],
    envs: [],
    gpu: {},
    models: { models: [], folders: [] },
    downloads: { downloads: [] },
    asks: [],
    questions: [],
    unseenLogs: 0,
    principal: { name: '本机', kind: 'person', scopes: ['view', 'edit', 'run', 'own'] },
    saved: { state: 'saved' },
  }
  vi.stubGlobal('fetch', (url: string) => {
    if (url === 'hello') return Promise.resolve(Response.json({ app: 'PiCreation', version: '0.0.0', protocol: PROTOCOL }))
    if (url === 'rpc/session') return Promise.resolve(Response.json(session))
    return Promise.resolve(Response.json({ providers: [], running: [], receipts: [] }))
  })
  vi.stubGlobal('EventSource', FakeSource)
  vi.mocked(toast).mockClear()

  const lastSource = (): FakeSource | undefined => FakeSource.last
  const openOnce = async () => {
    FakeSource.last = undefined
    const pending = load()
    await vi.waitFor(() => expect(lastSource()).toBeDefined())
    lastSource()?.fire('open')
    return pending
  }
  return { session, sessionStorageMap, reload, lastSource, openOnce }
}

it('keeps the new document and its edits when the previous session arrives last with a higher revision', async () => {
  const { openOnce, lastSource, session } = tab()
  const store = await openOnce()
  const late = Promise.withResolvers<Response>()
  vi.stubGlobal('fetch', vi.fn(globalThis.fetch).mockReturnValueOnce(late.promise))
  const earlier = store.reload()
  Object.assign(session, { documentId: 'new' })
  await store.reload()
  lastSource()!.fire('update', added(1, 'user', 'new picture'))
  late.resolve(Response.json({ ...session, documentId: 'old', rev: 9 }))
  await earlier
  expect([store.state.documentId, store.state.rev, Object.keys(store.state.doc.nodes)]).toEqual(['new', 1, ['new picture']])
})

it('takes the next step to undo as 小派 ends a turn, which changes nothing in the document, and not one from before a change', async () => {
  const { openOnce, lastSource } = tab()
  const store = await openOnce()
  lastSource()!.fire('update', added(1, 'user', 'new picture'))
  lastSource()!.fire('history', { rev: 1, history: { undo: '小派：加了 1 张图', undoRev: 1 } })
  lastSource()!.fire('history', { rev: 0, history: { undo: '旧的' } })
  expect(store.state.history).toEqual({ undo: '小派：加了 1 张图', undoRev: 1 })
})

it('keeps changes to the document, saving, spending and preferences heard while taking the session again', async () => {
  const { openOnce, lastSource } = tab()
  const store = await openOnce()
  const back = store.reload()
  const stream = lastSource()!
  stream.fire('update', added(1, 'user', 'new picture'))
  stream.fire('save', { state: 'failed', reason: '磁盘已满' })
  stream.fire('spent', [{ amount: 8, currency: 'CNY' }])
  stream.fire('person', { account: 'owner', settings: {}, preferences: { remoteMachines: true } })
  await back
  expect(store.state).toMatchObject({
    doc: { nodes: { 'new picture': { id: 'new picture' } } },
    saved: { state: 'failed', reason: '磁盘已满' },
    spent: [{ amount: 8, currency: 'CNY' }],
    preferences: { remoteMachines: true },
  })
})

it('keeps unacknowledged settings out of another window of the same project', async () => {
  const { openOnce, lastSource } = tab()
  const first = await openOnce()
  const second = await openOnce()
  const saving = Promise.withResolvers<void>()
  vi.spyOn(api, 'saveSettings').mockReturnValueOnce(saving.promise)
  saveSettings(first, { count: 4 })
  lastSource()!.fire('person', { account: 'owner', settings: { count: 2 }, preferences: {} })
  expect([first.state.settings.count, second.state.settings.count]).toEqual([4, 2])
  saving.resolve()
  await saving.promise
})

it('retains the workspace across a reconnect but leaves drafts, agent turns and pending preferences with their person', async () => {
  const { openOnce, session, lastSource } = tab()
  Object.assign(session.principal, { account: 'ann' })
  const store = await openOnce()
  const panels = { board: { right: false } }
  const promptDraft = { id: 'p', text: '等潮水退去' }
  const machineDraft = { name: '工作室', command: 'ssh studio' }
  store.set({ workspace: 'board', panels, promptDraft, machineDraft, search: '灯塔' })
  const saving = Promise.withResolvers<void>()
  vi.spyOn(api, 'saveSettings').mockReturnValueOnce(saving.promise)
  saveSettings(store, { count: 4 })
  await store.reload()
  expect(store.state).toMatchObject({ workspace: 'board', panels, promptDraft, machineDraft, search: '灯塔', settings: { count: 4 } })
  const spent = { amount: 0, currency: 'USD' }
  const turn = { turn: 't', label: '灯塔', status: '思考中', spent: [], model: { spent, cap: { ...spent, amount: 1 } } }
  store.set({
    agent: { providers: [], running: [turn], receipts: [] },
    following: turn.turn,
    followPrompt: { turn: turn.turn },
    agentEdit: { workspace: 'board', piece: 'p' },
  })
  store.update(added(1, 'agent:ann', 'p'))
  expect(store.state.wrote.get('p')?.actor).toBe('agent:ann')
  Object.assign(session.principal, { account: 'bob', scopes: ['view'] })
  await store.reload()
  lastSource()!.fire('person', { account: 'bob', settings: { count: 2 }, preferences: {} })
  expect(store.state).toMatchObject({
    workspace: 'board',
    panels,
    promptDraft: null,
    machineDraft: { name: '', command: '' },
    search: '',
    agent: null,
    wrote: new Map(),
    following: null,
    followPrompt: null,
    agentEdit: null,
    settings: { count: 2 },
  })
  saving.reject(new Error('旧账号的保存失败'))
  await saving.promise.catch(() => undefined)
  expect(store.state.settings.count).toBe(2)
  expect(toast).not.toHaveBeenCalled()
})

it('keeps a preference the page changed while the kernel tells of the ones before it, and takes what another page changed', async () => {
  const { lastSource, openOnce } = tab()
  const store = await openOnce()
  const answer = Promise.withResolvers<void>()
  const save = vi.spyOn(api, 'savePreferences').mockReturnValue(answer.promise)
  savePreferences(store, { budget: { amount: 5, currency: 'CNY' } })
  const news = { account: 'owner', settings: {}, preferences: { keys: {}, remoteMachines: true, budget: null } }
  lastSource()?.fire('person', news)
  const during = store.state.preferences
  answer.resolve()
  await vi.waitFor(() => expect(save).toHaveResolved())
  lastSource()?.fire('person', news)
  expect({ sent: save.mock.calls, during, after: store.state.preferences.budget }).toEqual({
    sent: [[{ budget: { amount: 5, currency: 'CNY' } }]],
    during: { keys: {}, remoteMachines: true, budget: { amount: 5, currency: 'CNY' } },
    after: null,
  })
})

it('sends only the default for new pictures it changed, and shows it with another another page changed meanwhile', async () => {
  const { lastSource, openOnce } = tab()
  const store = await openOnce()
  const answer = Promise.withResolvers<void>()
  const save = vi.spyOn(api, 'saveSettings').mockReturnValue(answer.promise)
  const told = (width: number) => lastSource()?.fire('person', { account: 'owner', settings: { count: 1, width }, preferences: {} })
  told(1024)
  saveSettings(store, { count: 4 })
  told(512)
  expect([save.mock.calls, store.state.settings]).toEqual([[[{ count: 4 }]], { count: 4, width: 512 }])
  answer.resolve()
  await vi.waitFor(() => expect(save).toHaveResolved())
})

it('shows what the kernel keeps again, and says why, when a change of the page cannot be saved', async () => {
  const { lastSource, openOnce } = tab()
  const store = await openOnce()
  const taskModels = { segment: { on: 'fal', model: 'cloud:fal:sam' }, erase: { on: 'fal', model: 'cloud:fal:erase' } }
  const news = { account: 'owner', settings: {}, preferences: { taskModels } }
  lastSource()?.fire('person', news)
  const answer = Promise.withResolvers<void>()
  vi.spyOn(api, 'savePreferences').mockReturnValue(answer.promise)
  savePreferences(store, { taskModels: { segment: null } })
  lastSource()?.fire('person', news)
  const during = store.state.preferences.taskModels
  answer.reject(new Error('磁盘已满'))
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('磁盘已满'))
  expect({ during, after: store.state.preferences.taskModels }).toEqual({ during: { erase: taskModels.erase }, after: taskModels })
})

/** Each reload has a new client and bridge. The old page stays paused even after its successor connects. */
function switchingTab() {
  let client: string
  const page = tab(async () => {
    vi.resetModules()
    client = (await import('./bridge')).client
    return (await import('./store')).connect()
  })
  return { ...page, switchHere: () => page.lastSource()!.fire('project', { by: '本机', client }) }
}

it('lands on home on fresh launch and enters canvas after project switch, toasting only for another tab', async () => {
  const { sessionStorageMap, reload, lastSource, openOnce, switchHere } = switchingTab()
  const fresh = await openOnce()
  expect(fresh.state.home).toBe(true)
  expect(toast).not.toHaveBeenCalled()

  // Same-tab project switch writes an empty SWITCHED_BY mark and enters canvas silently on reload.
  reload.mockClear()
  switchHere()
  await vi.waitFor(() => expect(reload).toHaveBeenCalled())
  expect(sessionStorageMap.get('picreation.switchedBy')).toBe('')
  const selfSwitched = await openOnce()
  expect(selfSwitched.state.home).toBe(false)
  expect(sessionStorageMap.has('picreation.switchedBy')).toBe(false)
  expect(toast).not.toHaveBeenCalled()

  // Another tab's project switch writes their name, enters canvas and shows the toast once.
  reload.mockClear()
  lastSource()?.fire('project', { by: '小林', client: 'other-tab' })
  await vi.waitFor(() => expect(reload).toHaveBeenCalled())
  expect(sessionStorageMap.get('picreation.switchedBy')).toBe('小林')
  const otherSwitched = await openOnce()
  expect(otherSwitched.state.home).toBe(false)
  expect(sessionStorageMap.has('picreation.switchedBy')).toBe(false)
  expect(toast).toHaveBeenCalledWith('小林 打开了另一个项目')
})

it('opens a project on the page it was left on, also after a start on the project page, and an imported one on its canvas', async () => {
  let isImported = false
  const { session, sessionStorageMap, openOnce } = tab(() => connect({ imported: isImported }))
  const [lighthouse, harbor] = [session.project, { name: '雾港', dir: '/projects/b' }]
  const open = async (project: typeof harbor) => {
    session.project = project
    sessionStorageMap.set('picreation.switchedBy', '')
    return openOnce()
  }
  const first = await open(lighthouse)
  first.set({ workspace: 'board' })
  const other = await open(harbor)
  expect((await openOnce()).state.home).toBe(true)
  const again = await open(lighthouse)
  expect([first, other, again].map((page) => [page.state.home, page.state.workspace])).toEqual([
    [false, 'board'],
    [false, 'canvas'],
    [false, 'board'],
  ])

  isImported = true
  expect((await open(lighthouse)).state.workspace).toBe('canvas')
})

it.each([
  ['has no room to keep', ['setItem']],
  ['refuses to keep or tell', ['getItem', 'setItem']],
])('opens, and turns its pages, while this device %s which one shows', async (_, refused) => {
  const { sessionStorageMap, openOnce } = tab()
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const full = new Error('QuotaExceededError')
  const device = localStorage
  const guarded =
    (method: 'getItem' | 'setItem') =>
    (key: string, value = '') => {
      if (refused.includes(method) && key.startsWith('picreation.page:')) throw full
      return device[method](key, value)
    }
  vi.stubGlobal('localStorage', { getItem: guarded('getItem'), setItem: guarded('setItem') })
  sessionStorageMap.set('picreation.switchedBy', '')
  const store = await openOnce()
  store.set({ workspace: 'script' })
  expect(store.state).toMatchObject({ home: false, workspace: 'script' })
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('page'), full)
  logged.mockRestore()
})

it.each(['localStorage', 'sessionStorage', 'both', 'refused reads'])(
  'opens a live project and keeps editing without %s',
  async (denied) => {
    const { openOnce, sessionStorageMap } = tab()
    sessionStorageMap.set('picreation.switchedBy', '')
    const refuse = () => {
      throw new DOMException('Blocked', 'SecurityError')
    }
    for (const key of ['sessionStorage', 'localStorage'] as const) {
      if (denied === 'refused reads') vi.stubGlobal(key, { getItem: refuse })
      if (denied !== key && denied !== 'both') continue
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)!
      Object.defineProperty(globalThis, key, { configurable: true, get: refuse })
      onTestFinished(() => {
        Object.defineProperty(globalThis, key, descriptor)
      })
    }
    const store = await openOnce()
    store.set({ home: false, workspace: 'board', focusShot: 's2', unsent: { comment: '风停了。' } })
    expect(store.state).toMatchObject({ online: true, workspace: 'board', focusShot: 's2', unsent: { comment: '风停了。' } })
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('浏览器限制了存储'))
  },
)

it('saves what was typed before 重新进入 loads the page anew', async () => {
  const { reload, lastSource, openOnce } = tab()
  await openOnce()
  reload.mockClear()
  let isLeft = true
  const loadsBefore: number[] = []
  const save = () => {
    loadsBefore.push(reload.mock.calls.length)
    isLeft = false
    return Promise.resolve(true)
  }
  onTestFinished(register({ left: () => (isLeft ? '剧本：正在保存' : undefined), save }))
  lastSource()?.fire('pluginsChanged', {})
  vi.mocked(toast).mock.calls.at(-1)![2]!.run()
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
  expect(loadsBefore).toEqual([0])
})

it('loads anew where the connection comes back with another project open, which shows nothing written in the one before', async () => {
  const { session, reload, openOnce } = tab()
  const before = await openOnce()
  before.set({ home: false, start: written('海边的灯塔') })
  session.project = { name: '夜航', dir: '/projects/b' }
  await before.reload()
  expect([reload.mock.calls.length, before.state.project.dir]).toEqual([1, '/projects/a'])

  const next = await openOnce()
  expect([next.state.home, next.state.start]).toEqual([false, {}])
})

/** The ways another project is opened from under a page. */
const SWITCHES: [string, (window: ReturnType<typeof tab>, page: Store) => unknown][] = [
  ['another window opens a project', ({ lastSource }) => lastSource()?.fire('project', { by: '小林', client: 'other-tab' })],
  [
    'the connection comes back with another project open',
    ({ session }, page) => {
      session.project = { name: '夜航', dir: '/projects/b' }
      return page.reload()
    },
  ],
]

it('freezes a clean page at the project event while a pending relocation finishes reading the library', async () => {
  const page = switchingTab()
  const store = await page.openOnce()
  const [{ api }, { projects }] = await Promise.all([import('./bridge'), import('./actions/projects')])
  const opening = Promise.withResolvers<null>()
  const started = Promise.withResolvers<void>()
  const opened = { dir: '/found', name: '旧稿', open: true }
  const fetch = vi.fn(async (url: string) => {
    if (url === 'rpc/openProject') {
      started.resolve()
      return Response.json(await opening.promise)
    }
    return Response.json(store.state.paused ? [opened] : [{ dir: '/gone', missing: true }])
  })
  vi.stubGlobal('fetch', fetch)
  const followed = vi.fn()
  const locating = projects.locate('/gone', '/found', followed)
  await started.promise
  page.switchHere()
  page.lastSource()!.fire('update', added(1, 'user', 'another project'))
  await expect(api.undo()).rejects.toMatchObject({ code: 'unavailable' })
  expect(store.state.doc.nodes).toEqual({})
  expect(page.reload).not.toHaveBeenCalled()
  opening.resolve(null)
  await locating
  expect(followed).toHaveBeenCalledWith(opened)
  expect(page.reload).toHaveBeenCalledOnce()
  await expect(api.listProjects()).rejects.toMatchObject({ code: 'unavailable' })
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['rpc/listProjects', 'rpc/openProject', 'rpc/listProjects'])
})

it.each(['打开', '重新进入'] as const)('guards the empty canvas before %s until the latest words survive a reload', async (then) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const page = switchingTab()
  const store = await page.openOnce()
  const [{ keepDrafts }, { saveToOpen, reopen }, { LeaveQuestion }] = await Promise.all([
    import('./canvas/hooks/useDraft'),
    import('./unsaved'),
    import('./chrome/LeaveQuestion'),
  ])
  onTestFinished(keepDrafts(store))
  const question = mount(createElement(LeaveQuestion))
  store.set({ start: written('原稿') })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const denied = vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  store.set({ start: written('新的灯塔') })
  let reply!: Promise<boolean>
  await question.settle(() => {
    reply = saveToOpen(then)
  })
  expect(question.text()).toContain(`新图片：未保存放弃并${then}`)
  await question.click('取消')
  expect(await reply).toBe(false)
  await expect(reopen()).rejects.toThrow('新图片：未保存')
  expect(page.reload).not.toHaveBeenCalled()
  store.set({ start: written('新的灯塔和海鸥') })
  denied.mockRestore()
  expect(await saveToOpen(then)).toBe(true)
  expect((await page.openOnce()).state.start.recipe?.prompt).toBe('新的灯塔和海鸥')
})

it('reloads after a project switch but leaves the old project alone when its removal cannot be passed on', async () => {
  const page = switchingTab()
  await page.openOnce()
  const [{ api }, { projects }] = await Promise.all([import('./bridge'), import('./actions/projects')])
  const notify = vi.fn()
  window.alert = notify
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(sessionStorage, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  vi.spyOn(api, 'openProject').mockImplementationOnce(async () => {
    queueMicrotask(page.switchHere)
    return null
  })
  await projects.removeOpen({ key: 'a', dir: '/projects/a', name: '旧稿', forget: true, keyed: false }, ['/projects/b'])
  await vi.waitFor(() => expect(page.reload).toHaveBeenCalledOnce())
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('「旧稿」仍保留在首页'))
  expect((await page.openOnce()).state.toRemove).toBeNull()
})

it('holds edits made while this tab opens a project and does not carry a cancelled removal into a later reload', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.resetModules()
  const [{ connect }, { api, client }, { register }, { LeaveQuestion }, { projects }] = await Promise.all([
    import('./store'),
    import('./bridge'),
    import('./unsaved'),
    import('./chrome/LeaveQuestion'),
    import('./actions/projects'),
  ])
  const window = tab(connect)
  const store = await window.openOnce()
  const opening = Promise.withResolvers<null>()
  const started = Promise.withResolvers<void>()
  vi.spyOn(api, 'openProject').mockImplementationOnce(() => {
    started.resolve()
    return opening.promise
  })
  const project = { key: 'a', dir: '/projects/a', name: '旧稿', forget: true, keyed: false }
  const removing = projects.removeOpen(project, ['/projects/b'])
  await started.promise
  onTestFinished(register({ left: () => '剧本：未连接', save: () => Promise.resolve(false) }))
  const question = mount(createElement(LeaveQuestion))
  window.lastSource()?.fire('project', { by: '本机', client })
  window.lastSource()?.fire('update', added(1, 'user', 'another project'))
  expect([store.state.paused, store.state.doc.nodes]).toEqual([true, {}])
  await act(async () => {
    opening.resolve(null)
    await removing
  })
  expect(question.text()).toContain('剧本：未连接')
  await question.click('取消')
  expect(window.reload).not.toHaveBeenCalled()
  expect(window.sessionStorageMap.has('picreation.toRemove')).toBe(false)
  expect(window.sessionStorageMap.has('picreation.switchedBy')).toBe(false)
})

it.each(SWITCHES)('asks where %s while edits wait, which stay on a page that stands still on 取消', async (_, switched) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Its modules go on standing still, so it has its own.
  vi.resetModules()
  const [{ connect }, { send }, { register }, { LeaveQuestion }] = await Promise.all([
    import('./store'),
    import('./actions/commands'),
    import('./unsaved'),
    import('./chrome/LeaveQuestion'),
  ])
  const window = tab(connect)
  const store = await window.openOnce()
  onTestFinished(register({ left: () => '「第 1 集」的剧本：未连接', save: () => Promise.resolve(false) }))
  const question = mount(createElement(LeaveQuestion))
  const asked = () =>
    vi.waitFor(async () => {
      await question.settle()
      expect(question.text()).toBe('有修改没有保存「第 1 集」的剧本：未连接放弃并打开取消')
    })

  void switched(window, store)
  await asked()
  await question.click('取消')
  window.lastSource()?.fire('update', added(9, 'user', 'theirs'))
  expect([window.reload.mock.calls, store.state.paused, store.state.doc.nodes]).toEqual([[], true, {}])
  // The project open now is another, which must not get what is done on this one's canvas.
  const asks = vi.spyOn(globalThis, 'fetch')
  expect(await send('node.add', {}, { store })).toMatchObject({ ok: false })
  expect(asks).not.toHaveBeenCalled()

  window.lastSource()?.fire('project', { by: '小林', client: 'other-tab' })
  await asked()
  await question.click('放弃并打开')
  await vi.waitFor(() => expect(window.reload).toHaveBeenCalledOnce())
})

/** Cuts the page off from its kernel; the function it returns joins them again, and answers what the page asked for since. */
function cutOff() {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const kernel = globalThis.fetch as (url: string) => Promise<Response>
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')))
  FakeSource.last!.drop()
  return async () => {
    const saved = () => Promise.resolve(Response.json({ ok: true, rev: 1, result: {} }))
    const fetch = vi.fn((url: string, _init?: RequestInit) => (url === 'rpc/execute' ? saved() : kernel(url)))
    vi.stubGlobal('fetch', fetch)
    await vi.advanceTimersByTimeAsync(500)
    FakeSource.last!.fire('open')
    await vi.advanceTimersByTimeAsync(2000)
    return fetch.mock.calls.map(([url, init]) => [url, JSON.parse((init?.body as string | undefined) ?? 'null') as unknown])
  }
}

it.each([
  ['stands still for edits that wait', '「第 1 集」的剧本：未连接', [0, true]],
  ['is loaded anew', undefined, [1, false]],
])('sends another project, open once the connection is back, nothing asked for before: the page %s', async (_, unsaved, becomes) => {
  // Its modules go on standing still, or being loaded anew, so it has its own.
  vi.resetModules()
  const [{ connect }, { api }, { register }] = await Promise.all([import('./store'), import('./bridge'), import('./unsaved')])
  const window = tab(connect)
  const store = await window.openOnce()
  onTestFinished(register({ left: () => unsaved, save: () => Promise.resolve(false) }))
  const join = cutOff()
  api.undo().catch(() => undefined)
  window.session.project = { name: '夜航', dir: '/projects/b' }
  expect(await join()).toEqual([['rpc/session', []]])
  expect([window.reload.mock.calls.length, store.state.paused]).toEqual(becomes)
})

it('a project switch during reconnect cannot send a waiting undo to the new project', async () => {
  vi.resetModules()
  const [{ connect }, { api, client }] = await Promise.all([import('./store'), import('./bridge')])
  const window = tab(connect)
  const store = await window.openOnce()
  const late = Promise.withResolvers<Response>()
  const kernel = globalThis.fetch as (url: string) => Promise<Response>
  const sent: string[] = []
  vi.stubGlobal('fetch', (url: string) => {
    sent.push(url)
    return url === 'rpc/session' ? late.promise : kernel(url)
  })
  const join = cutOff()
  const undo = expect(api.undo()).rejects.toMatchObject({ code: 'unavailable' })
  await join()
  window.lastSource()!.fire('project', { by: '本机', client })
  late.resolve(Response.json({ ...window.session, rev: 9 }))
  await vi.advanceTimersByTimeAsync(0)
  await undo
  expect(sent).toEqual(['rpc/session'])
  expect([store.state.rev, store.state.online, window.reload.mock.calls.length]).toEqual([0, false, 1])
})

it('starts with the new stream’s session if the first stream went away while the page was loading', async () => {
  vi.resetModules()
  const { connect } = await import('./store')
  const window = tab(connect)
  const kernel = globalThis.fetch as (url: string) => Promise<Response>
  const asked = Promise.withResolvers<void>()
  const late = Promise.withResolvers<Response>()
  let first = true
  vi.stubGlobal('fetch', (url: string) => {
    if (url !== 'rpc/session' || !first) return kernel(url)
    first = false
    asked.resolve()
    return late.promise
  })
  const loading = window.openOnce()
  await asked.promise
  window.lastSource()!.fire('update', added(7, 'user', 'old picture'))
  window.lastSource()!.fire('save', { state: 'saving' })
  const join = cutOff()
  Object.assign(window.session, { documentId: 'new' })
  await join()
  late.resolve(Response.json({ ...window.session, documentId: 'old' }))
  const { state } = await loading
  expect([state.documentId, state.doc.nodes, state.saved.state]).toEqual(['new', {}, 'saved'])
})

it('stays offline with commands held after the session fails, then sends them once the project is known', async () => {
  vi.resetModules()
  const [{ connect }, { api }] = await Promise.all([import('./store'), import('./bridge')])
  const window = tab(connect)
  const store = await window.openOnce()
  const kernel = globalThis.fetch as (url: string) => Promise<Response>
  const requested: string[] = []
  vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
  vi.stubGlobal('fetch', (url: string) => {
    requested.push(url)
    if (url === 'rpc/session' && requested.length === 1) return Promise.resolve(Response.json({ code: 'unavailable' }, { status: 503 }))
    return kernel(url)
  })
  const join = cutOff()
  const undo = api.undo()
  await join()
  const caughtUp = vi.fn()
  void store.caughtUp().then(caughtUp)
  await vi.advanceTimersByTimeAsync(0)
  expect([store.state.online, caughtUp.mock.calls.length, requested.includes('rpc/undo')]).toEqual([false, 0, false])
  await expect(api.run(['p'])).rejects.toMatchObject({ message: '未连接，未生成' })
  window.lastSource()!.fire('open')
  await undo
  expect([store.state.online, caughtUp.mock.calls.length, requested.filter((url) => url === 'rpc/undo')]).toEqual([true, 1, ['rpc/undo']])
})

it('waits on where the connection drops again before the page has the project, and so does what was asked for', async () => {
  vi.resetModules()
  const [{ connect }, { api }] = await Promise.all([import('./store'), import('./bridge')])
  const window = tab(connect)
  const store = await window.openOnce()
  const kernel = globalThis.fetch
  const late = Promise.withResolvers<Response>()
  const sessions = [() => late.promise]
  vi.stubGlobal('fetch', (url: string) => ((url === 'rpc/session' && sessions.shift()) || kernel)(url))
  const join = cutOff()
  api.undo().catch(() => undefined)
  const asked = await join()
  window.lastSource()!.fire('update', added(9, 'user', 'old picture'))
  const joinAgain = cutOff()
  late.resolve(Response.json({ ...window.session, rev: 8 }))
  await vi.advanceTimersByTimeAsync(100)
  expect([asked, store.state.online, store.state.rev]).toEqual([[['rpc/session', []]], false, 0])
  expect((await joinAgain()).slice(0, 2)).toEqual([
    ['rpc/session', []],
    ['rpc/undo', []],
  ])
  expect(store.state.online).toBe(true)
})

it('saves once what was set while the kernel was gone, when the page has the project from the one started again', async () => {
  vi.resetModules()
  const [{ connect }, { changeCards }] = await Promise.all([import('./store'), import('./film/project')])
  const window = tab(connect)
  const nodes = { p: { id: 'p', type: 'image', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }
  Object.assign(window.session, { documentId: 'before', document: { nodes, edges: {} } })
  const store = await window.openOnce()
  const join = cutOff()
  changeCards(store, [{ id: 'p', params: { name: '海边' } }])
  Object.assign(window.session, { documentId: 'since' })
  const saves = (await join()).filter(([url]) => url === 'rpc/execute')
  expect(saves).toMatchObject([['rpc/execute', [{ documentId: 'since' }]]])
})

it.each(SWITCHES)(
  'lands on home again where %s while it shows, and on the canvas of a project then opened from it',
  async (_, switched) => {
    const window = switchingTab()
    const { reload, openOnce, switchHere } = window
    await switched(window, await openOnce())
    await vi.waitFor(() => expect(reload).toHaveBeenCalled())
    const again = await openOnce()

    reload.mockClear()
    switchHere()
    await vi.waitFor(() => expect(reload).toHaveBeenCalled())
    expect([again.state.home, (await openOnce()).state.home]).toEqual([true, false])
  },
)

it('lands on home after a switch made to delete the project before, which that page is to do and no later one', async () => {
  const { reload, openOnce, switchHere } = switchingTab()
  await openOnce()
  const before = { key: 'b', dir: '/projects/b', name: '旧稿', forget: false, keyed: false }
  removeNext(before)
  switchHere()
  await vi.waitFor(() => expect(reload).toHaveBeenCalled())

  const next = await openOnce()
  expect([next.state.home, next.state.toRemove]).toEqual([true, before])
  expect((await openOnce()).state.toRemove).toBeNull()
})
