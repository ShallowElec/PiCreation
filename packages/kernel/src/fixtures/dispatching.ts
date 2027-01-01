/** A project of two pictures and a dispatcher over tools of each effect, for the tests of what a call may do. */
import type { Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { join } from 'node:path'
import { expect } from 'vitest'
import { z } from 'zod'
import { Activity, callUnderWay } from '../activity'
import { Ask } from '../ask'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { Live } from '../live'
import { NodeTypes } from '../nodeTypes'
import { decided, questionsIn } from './decided'
import { Grants } from '../permissions'
import { Project } from '../project'
import { LOCAL_LANE, type RunOrigin } from '../runs'
import { Session, type SessionBackends } from '../session'
import { shownSaid } from '../said'
import type { AskAnswer, AskRequest } from '../shared/ask'
import type { AgentQuestion } from '../shared/question'
import { SpendGate, type Spending } from '../spend'
import { Dispatcher, type Scope } from '../tools/dispatcher'
import { handle } from '../tools/handles'
import { ToolRegistry } from '../tools/registry'

export const usd = (amount: number): Cost => ({ amount, currency: 'USD' })
export const unused = () => {
  throw new Error('not used by these tests')
}
const backends: SessionBackends = {
  runner: () => ({ generate: unused }),
  check: unused,
  listed: () => undefined,
  unpriced: () => undefined,
  priceable: async () => undefined,
  blocked: () => null,
  keepPlace: () => undefined,
  offering: () => ({ models: [], backends: [] }),
  laneOf: () => LOCAL_LANE,
  platforms: { platformOf: () => null, holds: () => false, query: async () => 'unknown' },
  running: () => true,
  steps: { check: unused, run: unused, contribution: unused, settingsProblem: () => null },
  task: unused,
  checkTask: unused,
  named: () => ({}),
  quoted: async (named) => named,
  newRecipe: unused,
  current: () => undefined,
  starting: () => false,
  provenance: () => undefined,
  used: () => undefined,
  embed: unused,
  pipeline: unused,
}

/** Fixture tools of each effect; each records in `ran` that it ran. */
function register(registry: ToolRegistry, ran: string[]): void {
  const items = z.object({ items: z.array(handle('p')).min(1) })
  registry.register({
    name: 'look',
    title: '查看',
    description: 'Lists the pictures with their handles.',
    effect: 'read',
    input: z.object({ page: z.int().min(1).default(1) }),
    source: 'builtin',
    does: [],
    async run(_args, ctx) {
      ran.push('look')
      const ids = Object.keys(ctx.session.bus.document.nodes)
      return { text: ids.map((id) => ctx.handles.of('p', id)).join(' ') }
    },
  })
  registry.register({
    name: 'rename',
    title: '改名',
    description: 'Renames pictures.',
    effect: 'edit',
    input: items,
    source: 'builtin',
    does: [],
    async run({ items }) {
      ran.push(`rename ${items.join(',')}`)
      return { text: 'renamed' }
    },
  })
  registry.register({
    name: 'remove',
    title: '删除图片',
    description: 'Deletes pictures.',
    effect: 'destructive',
    input: items,
    source: 'builtin',
    does: [],
    targets: ({ items }) => items,
    async run({ items }, ctx) {
      const outcome = ctx.session.bus.execute({
        command: 'node.delete',
        args: { ids: items },
        actor: ctx.actor,
        ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
        grant: ctx.grant('node.delete'),
      })
      if (!outcome.ok) throw new Error(outcome.message)
      ran.push(`remove ${items.join(',')}`)
      return { text: 'deleted' }
    },
  })
  registry.register({
    name: 'make',
    title: '生成',
    description: 'Starts runs.',
    effect: 'run',
    input: items,
    source: 'builtin',
    does: [],
    async run({ items }, ctx) {
      await ctx.spend({ kind: 'generate', nodes: items })
      ran.push(`make ${items.join(',')}`)
      return { text: 'started' }
    },
  })
  registry.register({
    name: 'make_twice',
    title: '生成',
    description: 'Spends on two things, the first of them free.',
    effect: 'run',
    input: items,
    source: 'builtin',
    does: [],
    async run({ items }, ctx) {
      await ctx.spend({ kind: 'spend', title: '准备', estimate: async () => [], spend: async () => [] })
      await ctx.spend({ kind: 'generate', nodes: items })
      ran.push(`make ${items.join(',')}`)
      return { text: 'started' }
    },
  })
}

/**
 * A project of two pictures in `dir`, `session` open on it, and a dispatcher whose questions get `answer`; with `pages`, they go to the kernel's own
 * questions instead, with a page open or not, and `reached` hears each a page is shown.
 */
export async function dispatching(
  dir: string,
  answer: AskAnswer['action'] = 'accept',
  price = 0.5,
  pages?: { open: boolean; reached?(): void },
  served = false,
) {
  const grants = new Grants()
  let ids = 0
  const fails = (error: unknown) => expect.fail(String(error))
  const session = new Session(
    await Project.open(dir, 'p', '0.1.0'),
    backends,
    {
      update: () => undefined,
      runs: () => undefined,
      llmSpent: () => undefined,
      spent: () => undefined,
      save: () => undefined,
      openRequests: () => undefined,
      error: fails,
    },
    () => `id${++ids}`,
    await KeptRuns.open(join(dir, 'runs.json'), fails),
    grants,
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
    false,
    await Activity.open(join(dir, 'agent', 'activity.jsonl'), { cut: (text) => shownSaid(text, []), warn: (e) => expect.fail(e) }),
    undefined,
    undefined,
    await questionsIn(dir),
  )
  const add = () => {
    const outcome = session.execute(
      { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '灯塔' } } },
      undefined,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  const a = add()
  const b = add()
  const started: { nodes: string[]; origin: RunOrigin }[] = []
  const spending: Spending = {
    bus: session.bus,
    runs: { states: () => [], origin: () => undefined, agreed: () => undefined },
    ledger: session.ledger,
    job: (node, account) => session.job(node, account),
    estimate: async () => ({ cost: [usd(price)], unpriced: [] }),
    priceable: async () => undefined,
    charged: () => [],
    lostJob: () => undefined,
    othersJobs: () => [],
    openCosts: () => [],
    generate: (nodes, origin) => started.push({ nodes, origin }),
    runSteps: unused,
    continueRuns: unused,
  }
  const asked: AskRequest[] = []
  const waited: AgentQuestion[] = []
  const asks = new Ask({ present: () => pages?.open ?? false, emit: (list) => list.length && pages?.reached?.() })
  const ask = async (request: AskRequest, signal?: AbortSignal): Promise<AskAnswer> => {
    asked.push(request)
    if (pages) return asks.ask(request, signal)
    callUnderWay.getStore()?.answered(answer, 5)
    return answer === 'accept' ? { action: 'accept', values: {} } : { action: answer }
  }
  const errors: string[] = []
  const registry = new ToolRegistry()
  const ran: string[] = []
  register(registry, ran)
  const live = new Live({
    open: () => session,
    emit: () => undefined,
    keepStopped: async () => undefined,
    downloads: { underWay: () => false, filesOf: (id) => [id], cancel: () => undefined },
  })
  const dispatcher = new Dispatcher({
    missing: async () => null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
    registry,
    live,
    session: () => session,
    grants,
    spend: new SpendGate({ session: () => spending, budget: () => null, ask, warn: unused }),
    served,
    error: (message) => errors.push(message),
    newId: unused,
  })
  const stop = new AbortController()
  const caller = {
    actor: 'agent:a' as Actor,
    turn: 't1',
    client: 'tab',
    signal: stop.signal,
    progress: () => undefined,
  }
  const call = (name: string, args: unknown, scope: Partial<Scope> = {}) => {
    const once = () =>
      dispatcher.call(name, args, caller, { audience: 'builtin', tier: 'run', allowance: { cap: usd(1), used: () => [] }, ...scope })
    return decided(session, once, answer === 'accept', waited)
  }
  // The model knows the pictures by the handles a read tool gave it.
  await call('look', {})
  ran.length = 0
  return { session, a, b, call, ran, asked, waited, started, errors, registry, stop, asks, live, dispatcher }
}
