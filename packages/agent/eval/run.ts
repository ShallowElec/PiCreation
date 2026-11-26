/**
 * The built-in agent's eval: each case's request goes to the newest Claude Opus with the real system prompt, over the
 * stand-in tools, and the calls it makes are judged. It needs ANTHROPIC_API_KEY and spends a little, so it runs only
 * by hand (`pnpm --filter @picreation/agent eval`), never in CI or `pnpm check`; Vitest prints each case's result.
 */
import { loginProviderSchema } from '@picreation/plugin-api'
import { expect, it } from 'vitest'
import anthropic from '../../../plugins/agent-providers/providers/anthropic.json'
import { BuiltInAgent, createAgentModels, SYSTEM_PROMPT } from '../src'
import raw from './cases.json'
import { judge, readCases } from './cases'
import { canvasNote, fixtureHost } from './host'

const key = process.env.ANTHROPIC_API_KEY
if (!key) throw new Error('The eval asks Claude: set ANTHROPIC_API_KEY.')

const { fixtures, cases } = readCases(raw)
const vault = new Map<string, Record<string, string>>()
const models = createAgentModels({
  // The app's own Anthropic login, so the eval picks the model the app would.
  providers: [loginProviderSchema.parse(anthropic)],
  secrets: { get: async (namespace) => vault.get(namespace) ?? {}, set: async (namespace, entries) => void vault.set(namespace, entries) },
})
await models.login('anthropic', 'api_key', { prompt: async () => key, notify: () => {} })

it.each(cases)('$id: $request', async (c) => {
  const fixture = fixtures[c.fixture]
  if (!fixture) throw new Error(`no fixture ${c.fixture}`)
  const { host, calls } = fixtureHost(fixture, c.selection)
  const agent = new BuiltInAgent({ models, host, systemPrompt: SYSTEM_PROMPT, onEvent: () => {}, onUsage: () => {} })
  const summary = await agent.prompt(c.request, {
    turn: c.id,
    provider: 'anthropic',
    effort: 'medium',
    viewNote: canvasNote(fixture, c.selection),
  })
  expect(summary.error).toBeUndefined()
  expect(judge(c, fixture, calls), `calls: ${calls.map((call) => `${call.name} ${JSON.stringify(call.args)}`).join('; ')}`).toEqual([])
})
