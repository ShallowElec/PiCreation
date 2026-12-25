import { expect, it, vi } from 'vitest'
import { modeSetter } from './modeSetter'
import type { AgentMode, ModeSet } from './shared/agentMode'
import type { Principal } from './shared/auth'

const person: Principal = { id: 'owner', name: '我', kind: 'owner', scopes: ['view', 'edit', 'own'], createdAt: 0, expiresAt: null }
const agent = (mode?: ModeSet): Principal => ({ ...person, id: 'codex', name: 'Codex', kind: 'agent', ...(mode ? { mode } : {}) })

function setup(here: Record<string, ModeSet> = {}) {
  const kept: (ModeSet | null)[] = []
  const letLoose = vi.fn(async () => undefined)
  const hold = vi.fn(async () => undefined)
  const setMode = modeSetter({
    standings: { setMode: async (_account, _id, mode) => (kept.push(mode), { name: 'Codex', mode }) },
    persons: { patch: async () => expect.fail('not the built-in agent') },
    preferences: () => ({ agentMode: { is: 'auto' } }),
    ownActivity: { record: async () => undefined },
    open: () => ({ modes: { of: (key: string) => here[key] } }) as unknown as ReturnType<Parameters<typeof modeSetter>[0]['open']>,
    hold,
    letLoose,
  })
  return { kept, letLoose, hold, set: (by: Principal, mode: AgentMode = 'bypass') => setMode(by, { agent: 'codex', mode, here: false }) }
}

it.each<[string, Principal, Record<string, ModeSet>, boolean]>([
  ['a person', person, {}, true],
  ['an agent of no mode', agent(), {}, false],
  ['an agent in 自动', agent({ is: 'auto' }), {}, false],
  ['an agent in 全部放行', agent({ is: 'bypass' }), {}, true],
  ['an agent whose 全部放行 is over', agent({ is: 'bypass', until: 1 }), {}, false],
  ['an agent in 全部放行 but not in this project', agent({ is: 'bypass' }), { 'external:codex': { is: 'review' } }, false],
])('lets %s set a mode, or refuses', async (_, by, here, may) => {
  const { kept, letLoose, hold, set } = setup(here)
  const said = await set(by).then(
    () => 'set',
    (error: Error) => error.message,
  )
  expect(said).toBe(may ? 'set' : '只有人能切换 Agent 的模式')
  expect([kept.length, letLoose.mock.calls.length, hold.mock.calls.length]).toEqual(may ? [1, 1, 1] : [0, 0, 0])
})
