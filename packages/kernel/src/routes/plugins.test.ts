import { describe, expect, it } from 'vitest'
import type { BackendCatalog, Cost, Manifest } from '@picreation/plugin-api'
import { APP_MANIFEST } from '../appManifest'
import { Backends, type BackendCalls } from '../backend'
import { Contributions, type ContributionSource } from '../contributions'
import type { LedgerEntry } from '../ledger'
import type { OwnActivity } from '../ownActivity'
import type { Payer } from '../pluginApi'
import type { PluginManager } from '../pluginManager'
import type { RequestFolders } from '../requestFolders'
import type { Contribution } from '../shared/api'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { ROLES, type Scope } from '../shared/auth'
import { pluginsCalls } from '../shared/calls/plugins'
import type { CallContext } from '../shared/rpc'
import { NOTHING, SpendGate, type Spending } from '../spend'
import { bindCalls } from '.'
import { pluginsRoutes } from './plugins'

/** A record of settings that keeps nothing. */
const UNKEPT = { record: () => Promise.resolve() } as unknown as OwnActivity

const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })

/**
 * The calls over a plugin whose command `acme.voice.dub`, of effect `run`, spends ¥0.6 on its platform after
 * estimating ¥0.5, in an empty project with a ¥0.4 budget whose questions get `answer`.
 */
function serve(answer: AskAnswer['action']) {
  const entries: LedgerEntry[] = []
  const project: Spending = {
    bus: { document: { nodes: {}, edges: {} } },
    runs: { states: () => [], origin: () => undefined, agreed: () => undefined },
    ledger: {
      total: () => entries.flatMap((e) => e.cost),
      spentBy: () => [],
      outsideRuns: () => [],
      add: async (entry) => void entries.push(entry),
    },
    job: () => 'nothing runs',
    estimate: async () => NOTHING,
    priceable: async () => undefined,
    charged: () => [],
    lostJob: () => undefined,
    othersJobs: () => [],
    openCosts: () => [],
    generate: () => {},
    runSteps: () => {},
    continueRuns: () => {},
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
  const backends = new Backends(
    () => ({ fields: [], values: {} }),
    () => {},
    {} as RequestFolders,
  )
  const { dispatch } = bindCalls(
    pluginsCalls,
    pluginsRoutes({
      plugins,
      backends,
      contributions: new Contributions(APP_MANIFEST, () => {}),
      current: () => expect.fail('no project call'),
      spend,
      ownActivity: UNKEPT,
    }),
  )
  return { entries, asked, spend, run: (ctx: CallContext = { client: 'page' }) => dispatch('runPluginCommand', ['acme.voice.dub'], ctx) }
}

/**
 * The credential calls over plugins `acme.cloud`, whose backend runs at a platform, `acme.engine`, whose backend runs
 * on this machine, `acme.later`, whose backend has not said where it runs yet, `acme.off`, turned off, whose backend
 * would run on this machine, `acme.keys`, which asks for a key and declares no backend, and `acme.site`, a model site's.
 */
function credentials() {
  const saved: string[] = []
  const recorded: unknown[] = []
  const plugins = {
    saveCredential: async (plugin: string) => void saved.push(plugin),
    credentialHint: () => '1234',
    credentialsInfo: (plugin: string) => [{ key: 'apiKey', type: 'secret', saved: saved.includes(plugin) }],
    name: (id: string) => id,
  } as unknown as PluginManager
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const plugin = (id: string, contributes: Manifest['contributes'], enabled = true): ContributionSource => ({
    manifest: { schemaVersion: 2, id, version: '1.0.0', name: id, engines: { '@picreation/plugin-api': '^0.1.0' }, contributes },
    builtIn: false,
    enabled,
  })
  const key = { apiKey: { type: 'secret' as const, title: 'API Key' } }
  contributions.rebuild([
    ...['cloud', 'engine', 'later'].map((id) => plugin(`acme.${id}`, { backends: [{ id, name: id }], credentials: key })),
    plugin('acme.off', { backends: [{ id: 'off', name: 'off' }], credentials: key }, false),
    plugin('acme.keys', { credentials: key }),
    plugin('acme.site', { sites: ['sites/acme.json'], credentials: key }),
  ])
  const backends = new Backends(
    () => ({ fields: [], values: {} }),
    () => {},
    {} as RequestFolders,
  )
  backends.attach(
    contributions.list('backends', { enabled: true }).map(({ id, plugin }) => ({ id, name: id, plugin, version: '1.0.0' })),
    {} as BackendCalls,
  )
  const offering = (cloud: boolean): BackendCatalog => ({
    ready: true,
    ...(cloud ? { cloud } : {}),
    models: [],
    capabilities: [],
    vaes: [],
    loras: [],
    samplers: [],
    schedulers: [],
    controls: [],
  })
  backends.catalog('cloud', offering(true))
  backends.catalog('engine', offering(false))
  const { dispatch } = bindCalls(
    pluginsCalls,
    pluginsRoutes({
      plugins,
      backends,
      contributions,
      current: () => expect.fail('no project call'),
      spend: {} as SpendGate,
      ownActivity: { record: async (_: unknown, changes: unknown[]) => void recorded.push(...changes) } as unknown as OwnActivity,
    }),
  )
  const as = (scopes: Scope[], name: 'saveCredential' | 'credentialHint', plugin: string) =>
    dispatch(name, name === 'saveCredential' ? [plugin, 'apiKey', 'sk-1'] : [plugin, 'apiKey'], {
      principal: { id: 'p1', name: '小林', kind: 'person', scopes, createdAt: 0, expiresAt: null },
    }).then(
      () => 'done',
      (error: { code: string }) => error.code,
    )
  return { saved, recorded, as, dispatch }
}

const MEMBER: Scope[] = [...ROLES.member]

it('records that a key was replaced, and nothing of the key', async () => {
  const { recorded, as } = credentials()
  await as(MEMBER, 'saveCredential', 'acme.cloud')
  expect(recorded).toEqual([{ field: 'credential.acme.cloud.apiKey', title: 'acme.cloud API Key', secret: 'replaced' }])
})
const OWNER: Scope[] = [...ROLES.owner]

describe('plugins routes', () => {
  it('tells an agent whether a secret exists, never its suffix', async () => {
    const { as, dispatch } = credentials()
    const check = () =>
      dispatch('credentialHint', ['acme.cloud', 'apiKey'], {
        principal: { kind: 'agent', id: 'a', name: 'Agent', scopes: ['own'], createdAt: 1, expiresAt: null },
        agent: { actor: 'external:a', grant: () => expect.fail('no edit'), spend: async () => expect.fail('no spend') },
      })
    expect(await check()).toBeNull()
    await as(MEMBER, 'saveCredential', 'acme.cloud')
    expect(await check()).toBe('saved')
  })
  it('charges a command initiated by a tool to the agent and task, without asking as a page', async () => {
    const { run, spend, entries, asked } = serve('decline')
    const actor = 'external:codex'
    await run({
      principal: { kind: 'agent', id: 'codex', name: 'Codex', scopes: ['edit', 'run'], createdAt: 1, expiresAt: null },
      agent: {
        actor,
        grant: () => expect.fail('no bus command'),
        spend: (request) =>
          spend.run({
            ...request,
            actor,
            turn: 'task',
            account: 'a',
            consent: { mode: 'bypass', sends: () => true, ask: async () => expect.fail('no second approval') },
          }),
      },
    })
    expect(asked).toEqual([])
    expect(entries).toMatchObject([{ actor, turn: 'task', account: 'a', cost: [yuan(0.6)] }])
  })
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

  it.each([
    ['a cloud platform’s key with own', 'acme.cloud', MEMBER, 'done'],
    ['a model site’s token with own', 'acme.site', MEMBER, 'done'],
    ['an engine’s on this machine only with admin', 'acme.engine', MEMBER, 'forbidden'],
    ['an engine’s on this machine with admin', 'acme.engine', OWNER, 'done'],
    ['a backend’s that has not said where it runs only with admin', 'acme.later', MEMBER, 'forbidden'],
    ['a turned-off plugin’s backend only with admin', 'acme.off', MEMBER, 'forbidden'],
    ['a plugin’s that declares no backend, site or agent provider only with admin', 'acme.keys', MEMBER, 'forbidden'],
    ['a plugin’s that is not found yet only with admin', 'acme.unknown', MEMBER, 'forbidden'],
  ] as const)('saves and hints at %s', async (_, plugin, scopes, outcome) => {
    const { saved, as } = credentials()
    expect([await as(scopes, 'saveCredential', plugin), await as(scopes, 'credentialHint', plugin)]).toEqual([outcome, outcome])
    expect(saved).toEqual(outcome === 'done' ? [plugin] : [])
  })

  it('lets an editor neither save nor hint at any credential', async () => {
    const { saved, as } = credentials()
    expect(await as([...ROLES.editor], 'saveCredential', 'acme.cloud')).toBe('forbidden')
    expect(await as([...ROLES.editor], 'credentialHint', 'acme.cloud')).toBe('forbidden')
    expect(saved).toEqual([])
  })
})
