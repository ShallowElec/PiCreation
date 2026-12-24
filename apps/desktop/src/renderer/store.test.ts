import type { Actor } from '@picreation/core'
import type { AgentState, AgentTurn } from '@picreation/kernel/shared/agent'
import { PROTOCOL, type Session, type Update } from '@picreation/kernel/shared/api'
import { defaultRecipe, type Recipe } from '@picreation/kernel/shared/image'
import { createElement } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { savePreferences, saveSettings } from './actions/commands'
import type { Draft } from './actions/image'
import { api, client, start } from './bridge'
import { mount } from './fakeDom'
import {
  chooseShot,
  connect,
  keepShot,
  keepStart,
  keepUnsent,
  noteSending,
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
const turning: AgentState = { providers: [], running: [{ turn: 't' } as AgentTurn], receipts: [] }

it('outlines the pictures the agent writes while a turn runs, and none once no turn runs', () => {
  const { store, write } = page()
  write(1, 'agent:builtin', 'before the turn')
  store.set({ agent: turning })
  write(2, 'agent:builtin', 'by the agent')
  write(3, 'user', 'by the person')
  expect([...store.state.agentTouched]).toEqual(['by the agent'])
  store.set({ agent: { ...turning, running: [] } })
  expect(store.state.agentTouched.size).toBe(0)
})

it("outlines on a server the pictures the person's own agent writes, not another person's", () => {
  const { store, write } = page('ann')
  store.set({ agent: turning })
  write(1, 'agent:ann', 'by her agent')
  write(2, 'agent:bob', "by bob's agent")
  write(3, 'agent:builtin', 'by no one')
  expect([...store.state.agentTouched]).toEqual(['by her agent'])
})

const settings = { model: 'm', tier: '', width: 1024, height: 1024, count: 1 }
const offered = { capabilities: [], models: [], samplers: [], schedulers: [], controls: [] }
/** What was written on an empty canvas: `prompt`, and the models picked for it and to start with. */
const written = (prompt: string): StartDraft => ({ recipe: defaultRecipe(settings, offered, prompt), picked: true, offer: 'sd' })

/** A window, by how a page loads in it with the project in `dir` for the person of `account`. */
function windowed() {
  const kept = new Map<string, string>()
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  }
  return (dir: string, account: string) => {
    const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { name: '未命名项目', dir }, principal: { account } }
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
    return store
  }
}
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
  page.set({ unsent: { comment: '等潮水退去。' } })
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
  await noteSending(Promise.resolve({ rev: 2 }))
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

it('lands on home on fresh launch and enters canvas after project switch, toasting only for another tab', async () => {
  const { sessionStorageMap, reload, lastSource, openOnce } = tab()
  const fresh = await openOnce()
  expect(fresh.state.home).toBe(true)
  expect(toast).not.toHaveBeenCalled()

  // Same-tab project switch writes an empty SWITCHED_BY mark and enters canvas silently on reload.
  reload.mockClear()
  lastSource()?.fire('project', { by: '本机', client })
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
  expect(await send('node.add', {})).toMatchObject({ ok: false })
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
  const joinAgain = cutOff()
  late.resolve(Response.json(window.session))
  await vi.advanceTimersByTimeAsync(100)
  expect([asked, store.state.online]).toEqual([[['rpc/session', []]], false])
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
    const window = tab()
    const { reload, lastSource, openOnce } = window
    await switched(window, await openOnce())
    await vi.waitFor(() => expect(reload).toHaveBeenCalled())
    const again = await openOnce()

    reload.mockClear()
    lastSource()?.fire('project', { by: '本机', client })
    await vi.waitFor(() => expect(reload).toHaveBeenCalled())
    expect([again.state.home, (await openOnce()).state.home]).toEqual([true, false])
  },
)

it('lands on home after a switch made to delete the project before, which that page is to do and no later one', async () => {
  const { reload, lastSource, openOnce } = tab()
  await openOnce()
  const before = { key: 'b', dir: '/projects/b', name: '旧稿', forget: false, keyed: false }
  removeNext(before)
  lastSource()?.fire('project', { by: '本机', client })
  await vi.waitFor(() => expect(reload).toHaveBeenCalled())

  const next = await openOnce()
  expect([next.state.home, next.state.toRemove]).toEqual([true, before])
  expect((await openOnce()).state.toRemove).toBeNull()
})
