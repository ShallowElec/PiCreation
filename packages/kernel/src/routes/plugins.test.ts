import { describe, expect, it } from 'vitest'
import type { Cost } from '@picreation/plugin-api'
import type { LedgerEntry } from '../ledger'
import type { Payer } from '../pluginApi'
import type { PluginManager } from '../pluginManager'
import type { Contribution } from '../shared/api'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { pluginsCalls } from '../shared/calls/plugins'
import { SpendGate, type Spending } from '../spend'
import { bindCalls } from '.'
import { pluginsRoutes } from './plugins'

const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })

/**
 * The calls over a plugin whose command `acme.voice.dub`, of effect `run`, spends ¥0.6 on its platform after
 * estimating ¥0.5, in an empty project with a ¥0.4 budget whose questions get `answer`.
 */
function serve(answer: AskAnswer['action']) {
  const entries: LedgerEntry[] = []
  const project: Spending = {
    bus: { document: { nodes: {}, edges: {} } },
    runs: { states: () => [], start: () => {}, origin: () => undefined },
    ledger: { outsideRuns: () => entries.flatMap((e) => e.cost), add: async (entry) => void entries.push(entry) },
    estimate: async () => [],
    charged: () => [],
    runSteps: () => {},
  }
  const asked: AskRequest[] = []
  const spend = new SpendGate({
    session: () => project,
    budget: () => yuan(0.4),
    ask: async (request) => {
      asked.push(request)
      return answer === 'accept' ? { action: answer, values: {} } : { action: answer }
    },
    warn: (message) => expect.fail(message),
  })
  const entry = { plugin: 'acme.voice', id: 'dub', data: { title: '配音', effect: 'run' } } as Contribution<'commands'>
  const plugins = {
    command: () => entry,
    runCommand: async (_: unknown, __: unknown, payer?: Payer) =>
      payer?.({ kind: 'spend', title: '生成配音', estimate: async () => [yuan(0.5)], spend: async () => [yuan(0.6)] }),
  } as unknown as PluginManager
  const { dispatch } = bindCalls(pluginsCalls, pluginsRoutes({ plugins, current: () => expect.fail('no project call'), spend }))
  return { entries, asked, run: () => dispatch('runPluginCommand', ['acme.voice.dub'], { client: 'page' }) }
}

describe('plugins routes', () => {
  it.each([
    ['records it as the person’s once they agree', 'accept', 'done', [yuan(0.6)]],
    ['refuses it and records nothing when they decline', 'decline', 'refused', []],
  ] as const)('a command that may spend past the budget asks the page that ran it, and %s', async (_, answer, outcome, cost) => {
    const { entries, asked, run } = serve(answer)
    expect(
      await run().then(
        () => 'done',
        (error: { code: string }) => error.code,
      ),
    ).toBe(outcome)
    expect(asked).toEqual([expect.objectContaining({ title: '生成配音后会超出预算', client: 'page' })])
    expect(entries.flatMap((e) => (e.actor === 'user' ? e.cost : []))).toEqual(cost)
  })
})
