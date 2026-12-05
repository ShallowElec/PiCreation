import { expect, it, vi } from 'vitest'
import type { Actor } from '@picreation/core'
import type { AgentState, AgentTurn } from '@picreation/kernel/shared/agent'
import { PROTOCOL, type Session } from '@picreation/kernel/shared/api'
import { start } from './bridge'
import { onPluginEvent, Store } from './store'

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
