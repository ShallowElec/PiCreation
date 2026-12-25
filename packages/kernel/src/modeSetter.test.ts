import { expect, it, vi } from 'vitest'
import { modeSetter } from './modeSetter'
import type { AgentMode, ModeSet } from './shared/agentMode'
import type { Principal } from './shared/auth'

const person: Principal = { id: 'owner', name: '我', kind: 'owner', scopes: ['view', 'edit', 'own'], createdAt: 0, expiresAt: null }
const agent = (mode?: ModeSet): Principal => ({ ...person, id: 'codex', name: 'Codex', kind: 'agent', ...(mode ? { mode } : {}) })

function setup(here: Record<string, ModeSet> = {}, inApp = false) {
  const kept: (ModeSet | null)[] = []
  const letLoose = vi.fn(async () => undefined)
  const hold = vi.fn(async () => undefined)
  const setMode = modeSetter({
    standings: { setMode: async (_account, _id, mode) => (kept.push(mode), { name: 'Codex', mode }) },
    persons: { patch: async () => expect.fail('not the built-in agent') },
    preferences: () => ({ agentMode: { is: 'auto' } }),
    ownActivity: { record: async () => undefined },
    inApp,
    open: () => ({ modes: { of: (key: string) => here[key] } }) as unknown as ReturnType<Parameters<typeof modeSetter>[0]['open']>,
    hold,
    letLoose,
  })
  return {
    kept,
    letLoose,
    hold,
    set: (by: Principal | undefined, mode: AgentMode = 'bypass', until?: number) =>
      setMode(by, { agent: 'codex', mode, here: false, ...(until === undefined ? {} : { until }) }),
  }
}

it.each<[string, Principal, Record<string, ModeSet>, boolean]>([
  ['a person through the desktop app’s dialog', { ...person, shell: true }, {}, true],
  ['an agent of no mode', agent(), {}, false],
  ['an agent in 自动', agent({ is: 'auto' }), {}, false],
  ['an approved action in 自动', { ...agent({ is: 'auto' }), acting: { actor: 'external:codex', turn: 't' } }, {}, true],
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

const DAY = 24 * 60 * 60_000
const at = (kind: 'desktop' | 'browser', shell?: true): Principal => ({
  ...person,
  device: { id: 'd', name: '书房', kind, ...(shell && { shell }) },
})
it.each<[string, Principal | undefined, boolean, number | undefined, number | string]>([
  ['a browser, for good', at('browser'), false, undefined, '只能限时'],
  ['a browser, for a day', at('browser'), false, 1, 1],
  ['a browser, for longer than a token made there', at('browser'), false, 90, 30],
  ['a page in the desktop app at a server', at('desktop', true), false, 1, '系统对话框'],
  ['a desktop app nobody let in by such a dialog, for good', at('desktop'), false, undefined, '重新配对'],
  ['a desktop app nobody let in by such a dialog, for longer than a browser may', at('desktop'), false, 90, 30],
  ['a page in the desktop app at its own kernel', person, true, 1, '系统对话框'],
  ['the desktop app itself, at its own kernel', undefined, true, 90, 90],
  ['the desktop app itself, at a server', { ...at('desktop', true), shell: true }, false, 90, 90],
])('lets 全部放行 be set from %s as long as it may, or refuses', async (_, by, inApp, days, then) => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const { kept, set } = setup({}, inApp)
  const said = await set(by, 'bypass', days && days * DAY).then(
    () => (kept[0]?.until ?? 0) / DAY,
    (error: Error) => error.message,
  )
  vi.useRealTimers()
  // What it was refused with has more words around these.
  expect(typeof said === 'string' && said.includes(String(then)) ? then : said).toBe(then)
})

it('keeps when a time was set beside when it ends', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 5 })
  const { kept, set } = setup()
  await set({ ...person, shell: true }, 'bypass', 9)
  vi.useRealTimers()
  expect(kept).toEqual([{ is: 'bypass', until: 9, at: 5 }])
})

it('has a page in the desktop app set the modes that ask', async () => {
  const { kept, set } = setup({}, true)
  await set(person, 'review')
  expect(kept).toEqual([{ is: 'review' }])
})
