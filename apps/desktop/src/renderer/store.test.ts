import { expect, it, vi } from 'vitest'
import type { Actor } from '@picreation/core'
import type { AgentState, AgentTurn } from '@picreation/kernel/shared/agent'
import { PROTOCOL, type Session } from '@picreation/kernel/shared/api'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { api, client, start } from './bridge'
import { chooseShot, connect, keepShot, keepStart, keepUnsent, onPluginEvent, Store, type StartDraft } from './store'
import { toast } from './toast'

vi.mock(import('./toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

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

/** A store for a page whose holder has `account`, as a server's person does, and a write to it by `actor`. */
function page(account?: string) {
  const principal = { name: '小林', kind: 'person', scopes: ['view', 'edit'], ...(account === undefined ? {} : { account }) }
  const store = new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [], principal } as unknown as Session, { state: 'idle' })
  const write = (rev: number, actor: Actor, id: string) =>
    store.update({
      broadcast: {
        rev,
        actor,
        command: 'node.add',
        changes: [{ table: 'nodes', id, after: { id, type: 'image', position: { x: 0, y: 0 }, params: {} } }],
      },
      history: {},
    })
  return { store, write }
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

it.each<[string, StartDraft, [dir: string, account: string], StartDraft]>([
  ['the words and the choices of this project', written('海边的灯塔'), ['/a', 'ann'], written('海边的灯塔')],
  ['none of another project', written('海边的灯塔'), ['/b', 'ann'], {}],
  ['none of another person', written('海边的灯塔'), ['/a', 'bob'], {}],
  // The sample clears a project without words away, and the next one gets its folder.
  ['no choices made without words', written(' '), ['/a', 'ann'], {}],
])('an empty canvas opened again in this window has %s', (_, start, [dir, account], shown) => {
  const kept = new Map<string, string>()
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  }
  /** The page as it loads with the project in `dir` for the person of `account`. */
  const load = (dir: string, account: string) => {
    const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { name: '未命名项目', dir }, principal: { account } }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepStart(store, storage)
    return store
  }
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

it.each<[string, [dir: string, account: string], object]>([
  ['what was typed beside its pages and not sent', ['/a', 'ann'], { comment: '等潮水退去。' }],
  ['none of another project', ['/b', 'ann'], {}],
  ['none of another person', ['/a', 'bob'], {}],
])('a project opened again in this window has %s', (_, [dir, account], shown) => {
  const kept = new Map<string, string>()
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  }
  const load = (dir: string, account: string) => {
    const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { name: '潮汐来信', dir }, principal: { account } }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepUnsent(store, storage)
    return store
  }
  load('/a', 'ann').set({ unsent: { comment: '等潮水退去。' } })
  expect(load(dir, account).state.unsent).toEqual(shown)
})

it('a page someone else signs in to shows nothing of what was written on its empty canvas', async () => {
  const { store } = page('ann')
  store.set({ start: written('海边的灯塔') })
  const principal = { account: 'bob', scopes: ['view', 'edit'] }
  const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], principal } as unknown as Session
  vi.spyOn(api, 'session').mockResolvedValueOnce(session)
  vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
  await store.reload()
  expect(store.state.start).toEqual({})
})

it('lands on home on fresh launch and enters canvas after project switch, toasting only for another tab', async () => {
  const sessionStorageMap = new Map<string, string>()
  const localStorageMap = new Map<string, string>()
  const reload = vi.fn()
  vi.stubGlobal('window', { addEventListener: () => undefined })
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
    const pending = connect()
    await vi.waitFor(() => expect(lastSource()).toBeDefined())
    lastSource()?.fire('open')
    return pending
  }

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
