import type { Actor, ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { describe, expect, it, vi } from 'vitest'
import type { RunOrigin } from './runs'
import type { RunKind, RunState } from './shared/api'
import type { AskAnswer, AskRequest } from './shared/ask'
import { COLAB_LANE } from './shared/calls/colab'
import { defaultRecipe, IMAGE, type ImageParams, type Recipe } from './shared/image'
import type { LedgerEntry } from './ledger'
import { OWNER } from './auth'
import { KernelError } from './shared/rpc'
import type { Unpriced } from './shared/steps'
import { NOTHING, SpendGate, type Allowance, type Estimate, type OutsideSpend, type SpendRequest, type Spending } from './spend'

const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })
const recipe = (count: number): Recipe =>
  defaultRecipe(
    { model: 'cloud', tier: 'high', width: 64, height: 64, count },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  )

/** A picture named `id`; `spent`, what its one result cost. */
function picture(id: string, spent?: number) {
  const params: ImageParams = {
    name: `图${id}`,
    recipe: recipe(1),
    results:
      spent === undefined
        ? []
        : [{ asset: `${'0'.repeat(64)}.png`, width: 64, height: 64, made: { recipe: recipe(1), inputs: [], seed: 0, cost: yuan(spent) } }],
    current: 0,
    size: 260,
    steps: [],
    outputs: {},
  }
  return { id, type: IMAGE, position: { x: 0, y: 0 }, params }
}

/**
 * A project of pictures a, b and s, where making a or b costs ¥1, running a's edit steps ¥0.3, a planned picture ¥1
 * for each it makes, and s has spent `spent`, which the ledger has; `going` are queued, calls to language models cost
 * `llm`, and the runs under way have put `charged` down in the ledger, by node. `entries` are what was put in the
 * ledger since, `weighed` what each picture's edit steps were started with, and `kinds` what kind a run reports, by
 * node, when not a generation.
 */
function project(going: string[] = [], spent = 0, llm: Cost[] = [], charged: Record<string, Cost[]> = {}) {
  let document: ProjectDocument = {
    nodes: { a: picture('a'), b: picture('b'), s: picture('s', spent) },
    edges: {},
  }
  /** Changes the pictures, as deleting or pasting one does. */
  const edit = (change: (nodes: ProjectDocument['nodes']) => ProjectDocument['nodes']) => {
    document = { ...document, nodes: change(document.nodes) }
  }
  const queued = [...going]
  /** Who started each run queued here. */
  const origins = new Map<string, RunOrigin>()
  const costs: Record<string, Cost[]> = { 'generate:a': [yuan(1)], 'generate:b': [yuan(1)], 'steps:a': [yuan(0.3)] }
  const entries: LedgerEntry[] = []
  const weighed = new Map<string, Estimate>()
  /** Calls at a price nobody knows, by `<kind>:<node>` as the costs are, or `planned` for those of a planned picture. */
  const unpriced: Record<string, Unpriced[]> = {}
  /** The requests still open at their platforms, as `Spending.openCosts` tells them. */
  const open: ReturnType<Spending['openCosts']> = []
  const kinds = new Map<string, RunKind>()
  const session: Spending = {
    bus: {
      get document() {
        return document
      },
    },
    runs: {
      states: () => queued.map((node) => ({ node, state: 'queued' as const, kind: kinds.get(node) ?? 'generate' })),
      origin: (node) => origins.get(node),
      agreed: () => undefined,
    },
    generate: (nodes, origin) => {
      for (const node of nodes.filter((n) => !queued.includes(n))) {
        queued.push(node)
        origins.set(node, origin)
      }
    },
    ledger: {
      total: () => [...(spent ? [yuan(spent)] : []), ...llm, ...entries.flatMap((e) => e.cost)],
      spentBy: (account) => entries.flatMap((e) => (e.account === account ? e.cost : [])),
      outsideRuns: () => llm,
      add: async (entry) => {
        entries.push(entry)
      },
    },
    job: (node) => ({ node, recipe: recipe(1), inputs: [] }),
    estimate: async (node: string, kind: RunKind, _account: string | undefined, planned?: Recipe) =>
      planned
        ? { cost: [yuan(planned.count)], unpriced: unpriced['planned'] ?? [] }
        : { cost: costs[`${kind}:${node}`] ?? [], unpriced: unpriced[`${kind}:${node}`] ?? [] },
    priceable: async () => undefined,
    charged: (node) => charged[node] ?? [],
    lostJob: () => undefined,
    othersJobs: () => [],
    openCosts: () => open,
    runSteps: (node, _origin, { weighed: at }) => {
      queued.push(`steps:${node}`)
      weighed.set(node, at)
    },
    continueRuns: () => undefined,
  }
  return { session, queued, entries, weighed, unpriced, kinds, edit, open }
}

/** A gate over `session` with `budget` (in yuan) whose questions get `answer`, and the questions it asked. */
function gate(session: Spending, budget: number | null, answer: AskAnswer['action'] = 'accept', agreed: Unpriced[] = []) {
  const asked: AskRequest[] = []
  const spend = new SpendGate({
    session: () => session,
    budget: () => (budget === null ? null : yuan(budget)),
    agreed: (_account, call) => agreed.includes(call),
    warn: (message) => expect.fail(message),
    ask: async (request) => {
      asked.push(request)
      return answer === 'accept' ? { action: 'accept', values: {} } : { action: answer }
    },
  })
  return { spend, asked }
}

const user = (nodes: string[], more: Partial<SpendRequest> = {}): SpendRequest => ({
  actor: 'user',
  kind: 'generate',
  nodes,
  client: 'tab',
  ...more,
})
const agent = (nodes: string[]): SpendRequest => ({ actor: 'agent:built-in' as Actor, kind: 'generate', nodes })
const allowance = (cap: number, used = 0): Allowance => ({ cap: yuan(cap), used: () => [yuan(used)] })
/** A spend outside runs by `actor` that is expected to cost `estimate` yuan and costs `actual`; `done` counts it. */
function outside(actor: Actor, estimate: number, actual: Cost[] | undefined, done = { count: 0 }): OutsideSpend {
  return {
    actor,
    kind: 'spend',
    title: '生成配音',
    estimate: async () => [yuan(estimate)],
    spend: async () => {
      done.count++
      return actual
    },
  }
}
/** All that the agent's run of a costs, about `estimate` yuan, weighed again as it is sent. */
const whole = (estimate: number): OutsideSpend => ({ ...outside('agent:built-in', estimate, []), more: { node: 'a' } })

describe('SpendGate', () => {
  it('counts only new images against a single order, not a recovered request or a second handle on a running job', async () => {
    const { session, queued } = project()
    session.lostJob = (node) => (node === 'a' ? 'existing' : undefined)
    const { spend } = gate(session, null)
    const compute = { pictures: { remaining: 1, ordered: 0 } }
    const order = (...nodes: string[]) => spend.run({ ...agent(nodes), compute }, allowance(5))
    await order('a', 'b')
    await order('b')
    await expect(order('s')).rejects.toThrow('不能再生成')
    expect(queued).toEqual(['a', 'b'])
  })

  it('rechecks a shared single-picture limit after consent instead of releasing two concurrent orders', async () => {
    const { session, queued } = project()
    const { spend } = gate(session, null)
    const compute = { pictures: { remaining: 1, ordered: 0 } }
    const settled = await Promise.allSettled(['a', 'b'].map((id) => spend.run({ ...agent([id]), compute })))
    expect(settled.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(queued).toHaveLength(1)
  })

  it.each([
    ['no budget', null],
    ['a budget it would not fit in', 1.5],
  ])('orders nothing in place of a lost job that came while another run was weighed, with %s', async (_, budget) => {
    const priced = Promise.withResolvers<Estimate>()
    let lost: string | undefined = 'r1'
    const ordered: string[] = []
    const session: Spending = {
      ...project().session,
      estimate: () => priced.promise,
      lostJob: (node) => (node === 'b' ? lost : undefined),
      generate: (nodes, _origin, { waiting }) => void ordered.push(...nodes.filter((node) => !waiting.has(node))),
    }
    const { spend, asked } = gate(session, budget)
    const runs = [spend.run(agent(['a']), allowance(5)), spend.run(user(['b']))]
    lost = undefined
    priced.resolve({ cost: [yuan(1)], unpriced: [] })
    await Promise.all(runs)
    expect({ ordered, asked }).toEqual({ ordered: ['a'], asked: [] })
  })

  it.each<[string, SpendRequest]>([
    ['Agent 想生成「图a」', agent(['a'])],
    ['Agent 想生成 2 张图', agent(['a', 'b'])],
    [
      'Agent 想生成 5 张图',
      { ...agent(['a']), planned: [1, 3].map((count) => ({ on: 's', recipe: recipe(count) })) as SpendRequest['planned'] & {} },
    ],
    ['Agent 想运行 2 张卡片的编辑步骤', { ...agent(['a', 'b']), kind: 'steps' }],
  ])('asks whether 「%s」, by all it is of', async (title, request) => {
    const { session } = project()
    const { spend, asked } = gate(session, null)
    await spend.run(request)
    expect(asked.map((ask) => ask.title)).toEqual([title])
  })

  const done = { count: 0 }
  it.each<[string, SpendRequest | OutsideSpend]>([
    ['a generation', agent(['a'])],
    ['edit steps', { ...agent(['a']), kind: 'steps' }],
    ['what a plugin spends', outside('agent:built-in', 1, [], done)],
  ])('begins nothing of %s stopped while it is priced, nor of one waiting behind it', async (_, request) => {
    const { session, queued } = project()
    const priced = Promise.withResolvers<void>()
    const late = async () => (await priced.promise, { cost: [yuan(1)], unpriced: [] })
    const { spend } = gate({ ...session, estimate: late }, null)
    const stop = new AbortController()
    const { signal } = stop
    const held = request.kind === 'spend' ? { ...request, estimate: async () => (await late()).cost } : request
    const runs = [held, held].map((r) => spend.run({ ...r, signal }, allowance(5)))
    const ended = Promise.allSettled(runs)
    await Promise.resolve()
    stop.abort(new Error('stopped'))
    priced.resolve()
    expect((await ended).map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect({ queued, done: done.count }).toEqual({ queued: [], done: 0 })
  })

  it.each([
    ['a picture not under way', user(['a']), [], [yuan(1)]],
    ['nothing for a picture already queued or running', user(['a', 'b']), ['b'], [yuan(1)]],
    ['a picture asked for twice once', user(['a', 'a']), [], [yuan(1)]],
    ["a picture's edit steps", user(['a'], { kind: 'steps' }), [], [yuan(0.3)]],
    [
      'pictures about to be added with the one they go beside',
      user(['a'], { planned: [{ on: 'a', recipe: recipe(2) }] }),
      [],
      [yuan(1), yuan(2)],
    ],
  ])('estimates %s', async (_, request, going, expected) => {
    expect(await gate(project(going).session, 10).spend.estimate(request)).toEqual({ cost: expected, unpriced: [] })
  })

  it.each([
    ['with no budget', null, [] as string[]],
    ['within the budget', 1.5, []],
    ['spending exactly what is left', 2, ['b']],
  ])('starts a run by the person %s without asking', async (_, budget, going) => {
    const { session, queued } = project(going)
    const { spend, asked } = gate(session, budget)
    await spend.run(user(['a']))
    expect(asked).toEqual([])
    expect(queued).toContain('a')
  })

  it('asks the page that started a run past the budget, on top of what is spent and under way, once, and starts it on yes', async () => {
    const { session, queued } = project(['b'], 0.5)
    const { spend, asked } = gate(session, 2)
    await spend.run(user(['a']))
    expect(asked).toEqual([
      expect.objectContaining({
        title: '生成后会超出预算',
        message: '生成后，本项目的花费预计达到 ¥2.50，超出预算 ¥2.00。',
        accept: '仍要生成',
        danger: true,
        origin: { kind: 'budget', label: '预算', node: 'a' },
        client: 'tab',
        details: [
          {
            type: 'costs',
            rows: [
              { label: '已花费', cost: [yuan(0.5)] },
              { label: '进行中', cost: [yuan(1)] },
              { label: '这次生成', cost: [yuan(1)] },
            ],
            total: [yuan(2.5)],
          },
        ],
      }),
    ])
    expect(queued).toEqual(['b', 'a'])
  })

  it('lists the parts an outside spend past the budget is made of in place of one row', async () => {
    const { spend, asked } = gate(project([], 0.5).session, 1)
    const parts = [
      { label: '连接（约 2 分钟）', cost: [yuan(0.2)] },
      { label: '空闲等待（10 分钟）', cost: [yuan(1)] },
    ]
    await spend.run({ ...outside('user', 1.2, []), parts })
    expect(asked[0]?.details).toEqual([{ type: 'costs', rows: [{ label: '已花费', cost: [yuan(0.5)] }, ...parts], total: [yuan(1.7)] }])
  })

  it.each([
    ['declined', 'decline', '未运行：没有同意这笔花费'],
    ['not answered in time', 'timeout', '未运行：花费确认超时'],
    ['asked with no page to answer', 'unavailable', '未运行：需要确认花费，打开 PiCreation 后重试'],
  ] as const)('refuses a run past the budget %s and starts nothing', async (_, answer, reason) => {
    const { session, queued } = project()
    const { spend } = gate(session, 0.1, answer)
    await expect(spend.run(user(['a'], { kind: 'steps' }))).rejects.toMatchObject({ code: 'refused', message: reason })
    expect(queued).toEqual([])
  })

  it.each([
    ['as weighed for an agent', agent(['a', 'b']), null, [yuan(0.3)]],
    ['as nothing for the person with no budget, who is not weighed', user(['a', 'b']), null, []],
    ['as weighed for the person past the budget, once they agree', user(['a', 'b']), 0.1, [yuan(0.3)]],
  ] as const)('starts each picture’s edit steps with what they were weighed at, %s', async (_, request, budget, a) => {
    const { session, weighed } = project()
    const { spend } = gate(session, budget)
    await spend.run({ ...request, kind: 'steps' }, allowance(10))
    expect(Object.fromEntries(weighed)).toEqual({ a: { cost: a, unpriced: [] }, b: NOTHING })
  })

  /** A cut-out on a platform that tells no price. */
  const FAL: Unpriced = { task: 'remove-background', on: 'fal', model: 'birefnet', platform: 'fal' }

  it.each([
    ['an agent, whatever it was allowed', agent(['b']), [], [], [FAL], '会用到 fal，价格未知。'],
    ['an agent, beside what is priced', agent(['a']), [], [yuan(0.3)], [FAL], '预计花费 ¥0.30。另外 fal 的价格未知。'],
    ['an agent, whatever the person chose for themselves', agent(['b']), [FAL], [], [FAL], '会用到 fal，价格未知。'],
    ['no one, at a page, whose button says so', user(['b']), [], [], [], undefined],
  ])('a run on a platform at a price nobody knows is asked about for %s', async (_, request, agreed, cost, unpriced, message) => {
    const { session, weighed, unpriced: calls } = project()
    const [node] = request.nodes as [string]
    calls[`steps:${node}`] = [FAL]
    const { spend, asked } = gate(session, null, 'accept', agreed)
    await spend.run({ ...request, kind: 'steps' }, allowance(10))
    const row = { label: '这次运行', cost, unpriced: true }
    const question = { title: `Agent 想运行「图${node}」`, message, details: [{ type: 'costs', rows: [row], total: cost }] }
    expect({ asked: asked.map(({ title, message, details }) => ({ title, message, details })), at: weighed.get(node) }).toEqual({
      asked: message === undefined ? [] : [question],
      at: { cost, unpriced },
    })
  })

  it('asks the person with a budget about a price nobody knows, however much of it is left', async () => {
    const { session, unpriced, queued } = project()
    unpriced['steps:b'] = [FAL]
    const { spend, asked } = gate(session, 100, 'decline')
    await expect(spend.run(user(['b'], { kind: 'steps' }))).rejects.toMatchObject({ code: 'refused' })
    const click = { ...outside('user', 0, []), unpriced: () => [FAL] }
    await expect(spend.run(click)).rejects.toMatchObject({ code: 'refused' })
    const message = '会用到 fal，价格未知。本项目的花费可能超出预算 ¥100.00。'
    expect([asked.map((a) => a.message), queued]).toEqual([[message, message], []])
  })

  it.each<[string, Cost, ReturnType<Spending['openCosts']>, number]>([
    ['is not asked about while something of their budget is left', yuan(0.5), [], 0],
    ['is asked about once it is used up', yuan(1), [], 1],
    ['is asked about once what is under way uses it up', yuan(0.5), [{ cost: yuan(0.5) }], 1],
    ['is asked about while something under way has no price either', yuan(0.5), [{}], 1],
  ])('a price nobody knows, at a place the person chose for the task, %s', async (_, spent, open, asks) => {
    const { session, entries, open: sent } = project()
    entries.push({ cost: [spent] } as LedgerEntry)
    sent.push(...open)
    const { spend, asked } = gate(session, 1, 'accept', [FAL])
    await spend.run({ ...outside('user', 0, []), unpriced: () => [FAL] })
    expect(asked).toHaveLength(asks)
  })

  it.each<[string, SpendRequest[], number]>([
    ['nothing about one picture', [user(['a'])], 0],
    ['once about all of one press', [user([], { planned: Array.from({ length: 20 }, () => ({ on: 'a', recipe: recipe(1) })) })], 1],
    ['about a picture while another is under way', [user(['a']), user(['b'])], 1],
  ])('at a price nobody knows, where the person chose that, asks %s', async (_, presses, asks) => {
    const { session, unpriced } = project()
    unpriced['planned'] = unpriced['generate:a'] = unpriced['generate:b'] = [FAL]
    const { spend, asked } = gate(session, 100, 'accept', [FAL])
    for (const press of presses) await spend.run(press)
    expect(asked).toHaveLength(asks)
  })

  it('asks about a click at a price nobody knows while another is out, and not once that has ended', async () => {
    const { session } = project()
    const { spend, asked } = gate(session, 100, 'accept', [FAL])
    const both = Promise.withResolvers<undefined>()
    let out = 0
    const click = { ...outside('user', 0, []), unpriced: () => [FAL], spend: () => (++out > 1 && both.resolve(undefined), both.promise) }
    await Promise.all([spend.run(click), spend.run(click)])
    await spend.run(click)
    expect(asked.map((a) => a.details)).toMatchObject([[{ rows: [{ label: '进行中', cost: [], unpriced: true }, { unpriced: true }] }]])
  })

  it.each([
    ['with a budget waits until what it asks for can be priced', 100, ['told', 'weighed']],
    ['without one waits for nothing and is not weighed', null, []],
  ])('the person %s', async (_, budget, order) => {
    for (const kind of ['generate', 'spend']) {
      const did: string[] = []
      const priceable = async () => void did.push('told')
      const { session } = project()
      const estimate = async () => {
        did.push('weighed')
        return NOTHING
      }
      const { spend } = gate({ ...session, priceable, estimate }, budget)
      const click = { ...outside('user', 0, []), priceable, estimate: async () => (await estimate()).cost }
      await spend.run(kind === 'spend' ? click : user(['a']))
      expect(did).toEqual(order)
    }
  })

  it('waits for no platform for a picture that waits for a lost job, nor orders it when that job comes meanwhile', async () => {
    let lost: string | undefined = 'r1'
    const ordered: string[] = []
    const priceable = vi.fn(async () => void (lost = undefined))
    const session: Spending = {
      ...project().session,
      priceable,
      lostJob: (node) => (node === 'b' ? lost : undefined),
      generate: (nodes, _origin, { waiting }) => void ordered.push(...nodes.filter((node) => !waiting.has(node))),
    }
    await gate(session, 100).spend.run(user(['a', 'b']))
    expect([priceable.mock.calls.length, ordered]).toEqual([1, ['a']])
  })

  it.each([
    ['was being made as it was asked for', ['a'], []],
    ['another request starts while it waits', [], ['a']],
  ])('a picture that %s for the platform of others, and is made by then, is not ordered again', async (_, before, meanwhile) => {
    const { session, queued } = project(before)
    const told = Promise.withResolvers<void>()
    const ordered: string[][] = []
    const spend = gate(
      {
        ...session,
        priceable: () => told.promise,
        generate: (nodes, ...rest) => {
          ordered.push(nodes)
          session.generate(nodes, ...rest)
        },
      },
      null,
    ).spend
    const run = spend.run(agent(['a', 'b']), allowance(10))
    if (meanwhile.length) await spend.run(user(meanwhile))
    queued.splice(0)
    told.resolve()
    await run
    expect(ordered).toEqual([...(meanwhile.length ? [meanwhile] : []), ['b']])
  })

  it.each<[string, SpendRequest | OutsideSpend, SpendRequest | OutsideSpend]>([
    ['a run weighed whole does not count its agent’s other request', agent(['b']), whole(0.3)],
    ['another request counts a run weighed whole once', whole(1), user(['b'])],
  ])('while the person is asked, %s', async (_, first, second) => {
    const { session, queued } = project(['a'])
    const ask = vi.fn(() => new Promise<AskAnswer>(() => undefined))
    const spend = new SpendGate({ session: () => session, budget: () => yuan(2), ask, warn: (message) => expect.fail(message) })
    void spend.run(first, allowance(0.5))
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
    await spend.run(second, allowance(0.5))
    expect([ask.mock.calls.length, queued]).toEqual([1, second.kind === 'spend' ? ['a'] : ['a', 'b']])
  })

  it('while the person is asked about a call that its run under way did not plan, another request counts both', async () => {
    const { session, queued } = project(['a'])
    const ask = vi.fn(() => new Promise<AskAnswer>(() => undefined))
    const spend = new SpendGate({ session: () => session, budget: () => yuan(2), ask, warn: (message) => expect.fail(message) })
    const weighed = { cost: [yuan(1)], unpriced: [] }
    void spend.run({ ...outside('agent:a', 0.5, []), more: { node: 'a', weighed, unplanned: true } })
    void spend.run(user(['b']))
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2))
    expect(queued).toEqual(['a'])
  })

  it.each<[string, Partial<RunState>, Cost[] | null | undefined, number | null, number]>([
    ['with one of its agent’s being made', { state: 'running' }, null, null, 1],
    ['without one of its agent’s that is asked about itself', { state: 'running', asking: true }, null, 1.2, 0],
    ['without one of its agent’s that waits to be weighed so', {}, null, 1.2, 0],
    ['against the budget with one that waits and the person agreed to', {}, [yuan(1)], 1.2, 1],
    ['against what its agent may spend without that one', {}, [yuan(1)], null, 0],
    ['against the budget with one kept from before a restart, which is not weighed again', {}, undefined, 1.2, 1],
  ])('weighs a run whole %s', async (_, how, agreed, budget, asks) => {
    const { session } = project()
    const { spend, asked } = gate(session, null)
    await spend.run(agent(['b']), allowance(5))
    const states = () => session.runs.states().map((run) => ({ ...run, ...how }) as RunState)
    const sent = gate({ ...session, runs: { ...session.runs, states, agreed: () => agreed } }, budget)
    await sent.spend.run(whole(0.3), allowance(1.2))
    expect([asked.length, sent.asked.length]).toEqual([0, asks])
  })

  it('weighs an agent’s run only once what it costs can be told, holding up nobody’s meanwhile', async () => {
    const { session, queued } = project()
    const told = Promise.withResolvers<void>()
    const { spend, asked } = gate({ ...session, priceable: () => told.promise }, null)
    const run = spend.run(agent(['a']))
    await spend.run(user(['b']))
    const before = [asked.length, ...queued]
    told.resolve()
    await run
    expect([before, asked.length, queued]).toEqual([[0, 'b'], 1, ['b', 'a']])
  })

  it.each([
    ['a run', agent(['a'])],
    ['pictures about to be added', { ...agent([]), planned: [{ on: 'a', recipe: recipe(1) }] }],
  ])('refuses an agent %s, and what it would cost, while its platform does not start', async (_, request) => {
    const { session, queued } = project()
    const starting = new KernelError('unavailable', 'fal 启动中，请稍后再试')
    const { spend, asked } = gate({ ...session, priceable: () => Promise.reject(starting) }, null)
    await expect(spend.run(request, allowance(10))).rejects.toBe(starting)
    await expect(spend.estimate(request)).rejects.toBe(starting)
    expect([asked, queued]).toEqual([[], []])
  })

  it('refuses an agent a platform at a price nobody knows while nobody is there to ask', async () => {
    const { session, queued, unpriced } = project()
    unpriced['generate:a'] = [FAL]
    const { spend } = gate(session, null, 'unavailable')
    await expect(spend.run(agent(['a']), allowance(10))).rejects.toMatchObject({
      code: 'refused',
      message: '未生成：需要确认花费，打开 PiCreation 后重试',
    })
    expect(queued).toEqual([])
  })

  it('a yes to planned pictures at a price nobody knows starts them once added, and no others', async () => {
    const { session, queued, unpriced } = project()
    unpriced['planned'] = unpriced['generate:a'] = [FAL]
    unpriced['generate:b'] = [{ ...FAL, model: 'other' }]
    const { spend, asked } = gate(session, null)
    const plan = { ...agent([]), planned: [{ on: 'a', recipe: recipe(1) }] }
    const [first, second] = [await spend.run(plan), await spend.run(plan)]
    await spend.run({ ...agent(['a']), ...first })
    const granted = asked.length
    await spend.run({ ...agent(['b']), ...second })
    expect({ granted, asked: asked.length, queued }).toEqual({ granted: 2, asked: 3, queued: ['a', 'b'] })
  })

  it('starts a free run of edit steps past the budget without asking, handing it on as free', async () => {
    const { session, queued } = project()
    const free = vi.spyOn(session, 'runSteps')
    const { spend, asked } = gate(session, 0.1)
    await spend.run(user(['a'], { kind: 'steps', until: 's', free: true }))
    expect({ asked, queued, free: free.mock.calls.map(([, , terms]) => terms.how.free) }).toEqual({
      asked: [],
      queued: ['steps:a'],
      free: [true],
    })
  })

  it('starts nothing when another project opened while the person was asked', async () => {
    const first = project()
    let open = first.session
    const spend = new SpendGate({
      session: () => open,
      budget: () => yuan(0.1),
      warn: (message) => expect.fail(message),
      ask: async () => {
        open = project().session
        return { action: 'accept', values: {} }
      },
    })
    await expect(spend.run(user(['a']))).rejects.toMatchObject({ code: 'refused' })
    expect(first.queued).toEqual([])
  })

  it.each([
    ['generation', 'generate', ['a']],
    ['run of edit steps', 'steps', ['steps:a']],
  ] as const)(
    'starts no %s of a picture left out of the weighing, whose run ended while the person was asked',
    async (_, kind, started) => {
      const { session, queued } = project(['b'])
      const spend = new SpendGate({
        session: () => session,
        budget: () => yuan(0.1),
        warn: (message) => expect.fail(message),
        ask: async () => {
          queued.splice(0)
          return { action: 'accept', values: {} }
        },
      })
      await spend.run(user(['a', 'b'], { kind }))
      expect(queued).toEqual(started)
    },
  )

  it.each([
    ['costs nothing', agent(['s']), undefined, 0.1],
    ['fits what it was allowed and the budget', agent(['a']), allowance(2, 1), 5],
  ])('starts an agent’s run that %s without asking', async (_, request, allowed, budget) => {
    const { session, queued } = project()
    const { spend, asked } = gate(session, budget)
    await spend.run(request, allowed)
    expect(asked).toEqual([])
    expect(queued).toEqual(request.nodes)
  })

  it.each([
    ['was allowed nothing', undefined, null, '预计花费 ¥1.00。'],
    ['goes past what it was allowed', allowance(1, 0.5), null, '预计花费 ¥1.00，超出了允许它花的额度。'],
    ['fits what it was allowed but goes past the budget', allowance(5), 0.5, '生成后，本项目的花费预计达到 ¥1.00，超出预算 ¥0.50。'],
  ])('asks before an agent’s run that %s', async (_, allowed, budget, message) => {
    const { session } = project()
    const { spend, asked } = gate(session, budget)
    await spend.run(agent(['a']), allowed)
    expect(asked).toEqual([expect.objectContaining({ message, accept: '允许生成', origin: { kind: 'agent', label: 'Agent', node: 'a' } })])
  })

  it.each([
    ['its own run under way', agent, 'rejected'],
    ["not the person's run under way", user, 'fulfilled'],
  ])('weighs what an agent was allowed with %s', async (_, by, status) => {
    const { session } = project()
    const { spend } = gate(session, null, 'decline')
    await spend.run(by(['b']), allowance(5))
    const [second] = await Promise.allSettled([spend.run(agent(['a']), allowance(1.5))])
    expect(second.status).toBe(status)
  })

  it('adds to what an agent has spent only the part of its run under way that the ledger does not have yet', async () => {
    const { session } = project([], 0, [], { b: [yuan(0.6)] })
    const { spend } = gate(session, null, 'decline')
    await spend.run(agent(['b']), allowance(5))
    await expect(spend.run(agent(['a']), allowance(2, 0.6))).resolves.toEqual({})
  })

  it('adds to what the project spent only the part of a run under way that the ledger does not have yet', async () => {
    const { session, queued } = project([], 0, [], { a: [yuan(0.6)] })
    const { spend, asked } = gate(session, 2.3)
    await spend.run(user(['a']))
    await session.ledger.add({ at: 0, actor: 'user', kind: 'run', title: '生成', cost: [yuan(0.6)], estimated: false })
    await spend.run(user(['b']))
    expect([queued, asked]).toEqual([['a', 'b'], []])
  })

  it('counts what an open request may cost against the budget and against what the agent that sent it was allowed', async () => {
    const { session, open } = project([], 0.5)
    open.push({ cost: yuan(0.6), origin: { actor: agent([]).actor } })
    const { spend, asked } = gate(session, 2, 'decline')
    await expect(spend.run(user(['a']))).rejects.toMatchObject({ code: 'refused' })
    expect(asked[0]?.details).toEqual([
      {
        type: 'costs',
        rows: [
          { label: '已花费', cost: [yuan(0.5)] },
          { label: '待确认', cost: [yuan(0.6)] },
          { label: '这次生成', cost: [yuan(1)] },
        ],
        total: [yuan(2.1)],
      },
    ])
    const unbudgeted = gate(session, null, 'decline').spend
    await expect(unbudgeted.run(agent(['a']), allowance(1.5))).rejects.toMatchObject({ code: 'refused' })
    await expect(unbudgeted.run({ ...agent(['a']), actor: 'agent:other' as Actor }, allowance(1.5))).resolves.toEqual({})
  })

  it.each<[string, SpendRequest, number | null, Partial<AskRequest>]>([
    [
      'the budget',
      user(['a']),
      100,
      { title: '生成后可能超出预算', message: '队列中有 1 个待确认的任务价格未知，本项目的花费可能超出预算 ¥100.00。' },
    ],
    [
      'what the agent that sent it was allowed',
      agent(['a']),
      null,
      { message: '预计花费 ¥1.00。它还有待确认的任务价格未知，可能超出允许它花的额度。' },
    ],
  ])('asks about a run that fits %s while nobody knows the price of an open request', async (_, request, budget, words) => {
    const { session, open } = project()
    open.push({ origin: { actor: request.actor } })
    const { spend, asked } = gate(session, budget, 'decline')
    await expect(spend.run(request, allowance(100))).rejects.toMatchObject({ code: 'refused' })
    const rows = [
      { label: '待确认', cost: [], unpriced: true },
      { label: '这次生成', cost: [yuan(1)] },
    ]
    expect(asked).toEqual([expect.objectContaining({ ...words, details: [{ type: 'costs', rows, total: [yuan(1)] }] })])
  })

  it("counts nothing for a task under way on Google Colab, whatever its picture's own recipe costs", async () => {
    const { session, queued } = project([], 9)
    vi.spyOn(session.runs, 'states').mockReturnValue([{ node: 'b', state: 'queued', kind: 'generate', lane: COLAB_LANE }])
    const { spend, asked } = gate(session, 10)
    await spend.run(user(['a']))
    expect([queued, asked]).toEqual([['a'], []])
  })

  it.each([
    ['deleted', ({ s: _, ...rest }: ProjectDocument['nodes']) => rest],
    ['pasted', (nodes: ProjectDocument['nodes']) => ({ ...nodes, copy: picture('copy', 1) })],
  ])('keeps what the project spent as its ledger has it when a priced picture is %s', (_, change) => {
    const { session, edit } = project([], 1)
    edit(change)
    expect(gate(session, 10).spend.spent(OWNER)).toEqual([yuan(1)])
  })

  it('asks about a run that fits the budget only once a priced picture is deleted', async () => {
    const { session, queued, edit } = project([], 1)
    edit(({ s: _, ...rest }) => rest)
    const { spend, asked } = gate(session, 1.5, 'decline')
    await expect(spend.run(user(['a']))).rejects.toMatchObject({ code: 'refused' })
    expect([queued, asked]).toEqual([[], [expect.objectContaining({ title: '生成后会超出预算' })]])
  })

  it('counts what calls to language models cost as spent against the budget', async () => {
    const { session } = project([], 0.5, [yuan(0.6)])
    const { spend, asked } = gate(session, 2)
    await spend.run(user(['a']))
    expect(asked).toEqual([expect.objectContaining({ message: '生成后，本项目的花费预计达到 ¥2.10，超出预算 ¥2.00。' })])
  })

  it('starts the planned pictures of an approved run once added with its grant, without asking again, and only once', async () => {
    const { session, queued } = project()
    const { spend, asked } = gate(session, 0.5)
    const { grant } = await spend.run(user(['a'], { planned: [{ on: 'a', recipe: recipe(1) }] }))
    expect(asked).toHaveLength(1)
    await spend.run(user(['b'], { grant }))
    expect(asked).toHaveLength(1)
    queued.splice(0)
    await spend.run(user(['b'], { grant }))
    expect(asked).toHaveLength(2)
  })

  it.each([
    ['the budget', user, 1.5, (): Allowance | undefined => undefined],
    ['what an agent was allowed', agent, null, (): Allowance | undefined => allowance(1.5)],
  ])('asks about the second of two runs weighed at once when only one fits in %s', async (_, by, budget, allowed) => {
    const { session, queued } = project()
    let release = () => {}
    const checked = new Promise<void>((resolve) => (release = resolve))
    const slow: Spending = { ...session, estimate: async (...args) => checked.then(() => session.estimate(...args)) }
    const { spend, asked } = gate(slow, budget, 'decline')
    const runs = Promise.allSettled([spend.run(by(['a']), allowed()), spend.run(by(['b']), allowed())])
    release()
    expect((await runs).map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(asked).toHaveLength(1)
    expect(queued).toEqual(['a'])
  })

  it('counts what a run waiting on the person would spend against a run weighed meanwhile', async () => {
    const { session, queued } = project()
    const asked: AskRequest[] = []
    let answer = (_: AskAnswer) => {}
    let opened = () => {}
    const open = new Promise<void>((resolve) => (opened = resolve))
    const spend = new SpendGate({
      session: () => session,
      budget: () => yuan(1.5),
      warn: (message) => expect.fail(message),
      ask: (request) => {
        asked.push(request)
        if (asked.length > 1) return Promise.resolve({ action: 'decline' })
        opened()
        return new Promise((resolve) => (answer = resolve))
      },
    })
    const first = spend.run(agent(['a']))
    await open
    await expect(spend.run(user(['b']))).rejects.toMatchObject({ code: 'refused' })
    answer({ action: 'accept', values: {} })
    await first
    expect(asked[1]).toMatchObject({ title: '生成后会超出预算' })
    expect(queued).toEqual(['a'])
  })

  it('does not reorder a picture that another request started and finished while a batch waited for a person', async () => {
    const { session, queued } = project()
    const waiting = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<AskAnswer>()
    const spend = new SpendGate({
      session: () => session,
      budget: () => null,
      warn: (message) => expect.fail(message),
      ask: () => {
        waiting.resolve()
        return answer.promise
      },
    })
    const batch = spend.run(agent(['a', 'b']))
    await waiting.promise
    await spend.run(user(['a']))
    expect(queued.splice(0)).toEqual(['a'])
    answer.resolve({ action: 'accept', values: {} })
    await batch
    expect(queued).toEqual(['b'])
  })

  it.each<[string, object]>([
    ['shows a picture', { results: [{ asset: `${'0'.repeat(64)}.png`, width: 96, height: 64 }] }],
    ['is being made', {}],
  ])('leaves out, with its price, a picture for a shot of which another card %s by the time it would start', async (what, other) => {
    const { session, queued, edit } = project()
    const card = (id: string, shotId: string, more = {}) => ({ ...picture(id), params: { ...picture(id).params, shotId, ...more } })
    edit((nodes) => ({ ...nodes, a: card('a', 's1'), b: card('b', 's2') }))
    const meanwhile = () => {
      edit((nodes) => ({ ...nodes, other: card('other', 's1', other) }))
      if (what === 'is being made') queued.push('other')
    }
    const answer = Promise.withResolvers<AskAnswer>()
    const reached = Promise.withResolvers<void>()
    const asked: AskRequest[] = []
    const spend = new SpendGate({
      session: () => session,
      budget: () => yuan(1.5),
      warn: (message) => expect.fail(message),
      ask: (request) => {
        asked.push(request)
        reached.resolve()
        return answer.promise
      },
    })
    const press = spend.run(user(['a', 'b'], { missing: true }))
    await reached.promise
    meanwhile()
    answer.resolve({ action: 'accept', values: {} })
    await press
    expect(queued.filter((id) => id !== 'other')).toEqual(['b'])
    queued.splice(0, queued.length, ...queued.filter((id) => id === 'other'))
    // Pressed once more there is only the other to weigh, which fits.
    await spend.run(user(['a', 'b'], { missing: true }))
    expect([queued.filter((id) => id !== 'other'), asked.length]).toEqual([['b'], 1])
  })

  it.each([
    ['the same tariff', 'worker', 6, true],
    ['a higher tariff', 'worker', 7, false],
    ['another backend', 'other', 6, false],
  ] as const)('checks a batch within its task cap against %s before submitting it', async (_, on, rate, allowed) => {
    const { session, queued } = project()
    const listed = (on: string, rate: number) => ({ on, model: 'cloud', prices: [{ tier: '', per: 'hour' as const, ...yuan(rate) }] })
    const making = { at: listed(on, rate), cost: [yuan(0.2)], unpriced: [] }
    session.estimate = async () => ({ cost: making.cost, unpriced: [], generation: { making, steps: NOTHING } })
    const { spend } = gate(session, 2)
    const run = spend.run(
      {
        ...agent(['a', 'b']),
        consent: {
          mode: 'auto',
          sends: () => true,
          ask: async () => {
            throw new Error('not approved')
          },
        },
      },
      { ...allowance(1), rates: [listed('worker', 6)] },
    )
    const decision = await run.then(
      () => 'started',
      (error: Error) => error.message,
    )
    expect(decision).toBe(allowed ? 'started' : 'not approved')
    expect(queued).toEqual(allowed ? ['a', 'b'] : [])
  })

  it('counts a run that ends while another is weighed once', async () => {
    const charged: Record<string, Cost[]> = {}
    const { session, queued, entries } = project(['b'], 0, [], charged)
    const ending: Spending = {
      ...session,
      estimate: async (node, ...rest) => {
        const cost = await session.estimate(node, ...rest)
        if (node === 'b') {
          queued.splice(0)
          entries.push({ kind: 'run', cost: cost.cost } as LedgerEntry)
        }
        return cost
      },
    }
    const { spend, asked } = gate(ending, 1.5, 'decline')
    await expect(spend.run(user(['a']))).rejects.toMatchObject({ code: 'refused' })
    expect(asked[0]?.details).toMatchObject([{ total: [yuan(2)] }])
  })

  it('counts a run approved while a run weighed meanwhile is checking what is under way', async () => {
    const { session, queued } = project(['b'])
    let answer = (_: AskAnswer) => {}
    let opened = () => {}
    const open = new Promise<void>((resolve) => (opened = resolve))
    let reached = () => {}
    const checking = new Promise<void>((resolve) => (reached = resolve))
    let release = () => {}
    const checked = new Promise<void>((resolve) => (release = resolve))
    let held = false
    const slow: Spending = {
      ...session,
      estimate: async (node, kind, account) => {
        if (held && node === 'b') {
          reached()
          await checked
        }
        return session.estimate(node, kind, account)
      },
    }
    const asked: AskRequest[] = []
    const spend = new SpendGate({
      session: () => slow,
      budget: () => yuan(2),
      warn: (message) => expect.fail(message),
      ask: (request) => {
        asked.push(request)
        if (asked.length > 1) return Promise.resolve({ action: 'decline' })
        opened()
        return new Promise((resolve) => (answer = resolve))
      },
    })
    const first = spend.run(agent(['a']))
    await open
    held = true
    const second = spend.run(user(['a'], { kind: 'steps' }))
    await checking
    answer({ action: 'accept', values: {} })
    await first
    release()
    await expect(second).rejects.toMatchObject({ code: 'refused' })
    expect(queued).toEqual(['b', 'a'])
  })

  it.each([
    ['for the person within the budget without asking', 'user', 2, undefined, [yuan(0.4)], 0, false],
    ['for an agent with nothing allowed once the person agrees', 'agent:built-in', null, undefined, [yuan(0.4)], 1, false],
    ['at its estimate when what it cost is not known', 'user', 2, undefined, undefined, 0, true],
    ['at what it cost within what the agent is allowed', 'agent:built-in', 2, allowance(1), [yuan(0.6)], 0, false],
  ] as const)('does a spend outside runs %s, and puts it in the ledger', async (_, actor, budget, allowed, actual, asks, estimated) => {
    const { session, entries } = project()
    const { spend, asked } = gate(session, budget)
    const done = { count: 0 }
    await spend.run(outside(actor, 0.5, actual && [...actual], done), allowed)
    expect([done.count, asked.length]).toEqual([1, asks])
    expect(entries).toEqual([expect.objectContaining({ actor, kind: 'tool', title: '生成配音', cost: actual ?? [yuan(0.5)], estimated })])
  })

  it.each([
    ['the person past the budget', 'user', 0.4],
    ['an agent with nothing allowed', 'agent:built-in', null],
  ] as const)('does and records nothing of a spend outside runs by %s that the person declines', async (_, actor, budget) => {
    const { session, entries } = project()
    const { spend, asked } = gate(session, budget, 'decline')
    const done = { count: 0 }
    await expect(spend.run(outside(actor, 0.5, [yuan(0.5)], done))).rejects.toMatchObject({
      code: 'refused',
      message: '未生成配音：没有同意这笔花费',
    })
    expect([done.count, asked.length, entries]).toEqual([0, 1, []])
  })

  it('counts a spend outside runs still under way at its estimate against a run weighed meanwhile', async () => {
    const { session, queued } = project()
    const { spend, asked } = gate(session, 1.2, 'decline')
    let finish = () => {}
    const finished = new Promise<undefined>((resolve) => (finish = () => resolve(undefined)))
    const voice = spend.run({ ...outside('user', 0.5, undefined), spend: () => finished })
    await expect(spend.run(user(['a']))).rejects.toMatchObject({ code: 'refused' })
    finish()
    await voice
    expect(asked).toEqual([expect.objectContaining({ title: '生成后会超出预算' })])
    expect(queued).toEqual([])
  })

  it("starts a run by someone else at a page within the budget without asking, as it does the owner's", async () => {
    const { session, queued } = project()
    const { spend, asked } = gate(session, 2)
    await spend.run(user(['a'], { actor: 'user:tok' }))
    expect([queued, asked]).toEqual([['a'], []])
  })

  it('does not use up a grant while quoting the pictures it was for', async () => {
    const { session, queued } = project()
    const { spend, asked } = gate(session, 0.5)
    const { grant } = await spend.run({ ...agent([]), planned: [{ on: 'a', recipe: recipe(1) }] })
    const run = { ...agent(['a']), grant }
    await spend.quote(run)
    await spend.run(run)
    expect([asked.length, queued]).toEqual([1, ['a']])
  })

  it('asks again for a run with a grant when it would cost more than was approved', async () => {
    const { session } = project()
    const { spend, asked } = gate(session, 0.5)
    const { grant } = await spend.run(user(['a'], { planned: [{ on: 'a', recipe: recipe(1) }] }))
    await spend.run(user(['b'], { grant, planned: [{ on: 'a', recipe: recipe(3) }] }))
    expect(asked).toHaveLength(2)
  })

  it('starts planned pictures with their grant though one on their server is expected to cost more by now', async () => {
    const { session } = project()
    let cost = 1
    const estimate = async () => {
      const each = yuan(cost++)
      return {
        cost: [each],
        unpriced: [],
        hourly: [{ on: 'far', model: 'm', prices: [{ tier: '', per: 'hour' as const, ...yuan(6) }], requests: 1, each }],
      }
    }
    const { spend, asked } = gate({ ...session, estimate }, 0.5)
    const { grant } = await spend.run(user([], { planned: [{ on: 'a', recipe: recipe(1) }] }))
    await spend.run(user(['b'], { grant }))
    expect(asked).toHaveLength(1)
  })
})

describe('SpendGate on a server', () => {
  /** A server's gate over `session`, with each person's budget in yuan, whose questions get `answer`. */
  function serverGate(session: Spending, budgets: Record<string, number>, answer: AskAnswer['action'] = 'accept') {
    const asked: AskRequest[] = []
    const spend = new SpendGate({
      session: () => session,
      budget: (account) => (account in budgets ? yuan(budgets[account] ?? 0) : null),
      accountNeeded: true,
      warn: (message) => expect.fail(message),
      ask: async (request) => {
        asked.push(request)
        return answer === 'accept' ? { action: 'accept', values: {} } : { action: answer }
      },
    })
    return { spend, asked }
  }
  const person = (account: string, nodes: string[]): SpendRequest => ({ actor: `user:${account}`, account, kind: 'generate', nodes })
  /** A project with a run held after a restart on a, that 小李 started, and one on b that `b` did; `going` are those let go. */
  function heldRuns() {
    const going: [string, Estimate][] = []
    const people: Record<string, RunOrigin> = {
      a: { actor: 'user:li', account: 'li', accountName: '小李' },
      b: { actor: 'user:b', account: 'b' },
    }
    const session: Spending = {
      ...project().session,
      runs: {
        states: () => Object.keys(people).map((node) => ({ node, state: 'queued', kind: 'generate', paused: true })),
        origin: (node) => people[node],
        agreed: () => undefined,
      },
      estimate: async () => ({ cost: [yuan(1)], unpriced: [] }),
      continueRuns: (_nodes, _account, weighed) => void going.push(...weighed),
    }
    return { session, going }
  }

  it.each([
    ['继续', 'held'],
    ['生成', 'generate'],
    ['运行', 'steps'],
  ] as const)('refuses %s on a run held after a restart to anyone but who started it, whom it names', async (verb, kind) => {
    const { session, going } = heldRuns()
    const asked = serverGate(session, { b: 10 }).spend.run({ ...person('b', ['a']), kind })
    await expect(asked).rejects.toMatchObject({ code: 'forbidden', message: `未${verb}：小李 提交的任务已暂停，只有本人能继续` })
    expect(going).toEqual([])
  })

  it.each([
    ['生成', 'generate'],
    ['运行', 'steps'],
  ] as const)('says whose a held run is and what to do with one’s own as %s would start neither', async (verb, kind) => {
    const { spend } = serverGate(heldRuns().session, { b: 10 })
    const message = `未${verb}：小李 提交的任务已暂停，只有本人能继续。你自己的任务也已暂停，请点「继续」`
    await expect(spend.run({ ...person('b', ['a', 'b']), kind })).rejects.toMatchObject({ code: 'forbidden', message })
  })

  it('starts the pictures of a request that can start, though a run of another of them is held', async () => {
    const { session } = heldRuns()
    const started = vi.fn<Spending['generate']>()
    await serverGate({ ...session, generate: started }, { b: 10 }).spend.run(person('b', ['a', 'b', 'c']))
    expect(started.mock.calls.map(([nodes]) => nodes)).toEqual([['c']])
  })

  it('lets only the held runs of the person go that asks for them with those of others, and weighs no other', async () => {
    const { session, going } = heldRuns()
    const { spend, asked } = serverGate(session, { b: 1.5 })
    await spend.run({ ...person('b', ['a', 'b']), kind: 'held' })
    expect({ going, asked }).toEqual({ going: [['b', { cost: [yuan(1)], unpriced: [] }]], asked: [] })
  })
  const spentBy = (account: string, amount: number): LedgerEntry => ({
    at: 0,
    actor: `user:${account}`,
    account,
    kind: 'run',
    title: '生成',
    cost: [yuan(amount)],
    estimated: false,
  })

  it("weighs a person's run against their own budget and spend, not what others spent or have under way", async () => {
    const { session, queued } = project()
    await session.ledger.add(spentBy('bob', 5))
    const { spend, asked } = serverGate(session, { ann: 1.5, bob: 100 })
    await spend.run(person('bob', ['b']))
    await spend.run(person('ann', ['a']))
    expect([queued, asked]).toEqual([['b', 'a'], []])
  })

  it.each<[string, number | null, SpendRequest, string]>([
    ['with no budget', null, user(['a']), '小红 重新连接就能取回，不会再次计费。现在生成会再付一次费。'],
    [
      'past the budget, which it says too',
      0.5,
      user(['a']),
      '小红 重新连接就能取回，不会再次计费。现在生成会再付一次费。生成后，本项目的花费预计达到 ¥1.00，超出预算 ¥0.50。',
    ],
    [
      'for an agent, whose price it says too',
      null,
      agent(['a']),
      '小红 重新连接就能取回，不会再次计费。现在生成会再付一次费。预计花费 ¥1.00。',
    ],
  ])('asks before a picture is paid for again that another person can still fetch, %s', async (_, budget, request, message) => {
    const { session, queued } = project()
    const { spend, asked } = gate({ ...session, othersJobs: () => ['小红'] }, budget, 'decline')
    await expect(spend.run(request)).rejects.toThrow('没有同意这笔花费')
    expect(asked).toMatchObject([{ title: '小红 提交的任务还没有取回结果', message, danger: true }])
    expect(queued).toEqual([])
  })

  it('asks the person whose own spend a run would take past their budget', async () => {
    const { session, queued } = project()
    await session.ledger.add(spentBy('ann', 1))
    const { spend, asked } = serverGate(session, { ann: 1.5 }, 'decline')
    await expect(spend.run(person('ann', ['a']))).rejects.toMatchObject({ code: 'refused' })
    expect(queued).toEqual([])
    expect(asked).toEqual([expect.objectContaining({ title: '生成后会超出预算', account: 'ann' })])
  })

  it("counts what a person's run under way has already spent once, as spent and not again as under way", async () => {
    const { session, queued } = project([], 0, [], { a: [yuan(0.6)] })
    const { spend, asked } = serverGate(session, { ann: 2.1 })
    await spend.run(person('ann', ['a']))
    await session.ledger.add(spentBy('ann', 0.6))
    await spend.run(person('ann', ['b']))
    expect([queued, asked]).toEqual([['a', 'b'], []])
  })

  it("weighs a person's run gone on to its edit steps at the steps still to run, its picture being spent already", async () => {
    const { session, kinds } = project([], 0, [], { a: [yuan(1)] })
    const { spend, asked } = serverGate(session, { ann: 2.2 })
    await spend.run(person('ann', ['a']))
    await session.ledger.add(spentBy('ann', 1))
    kinds.set('a', 'steps')
    await spend.run(person('ann', ['b']))
    expect(asked).toEqual([expect.objectContaining({ title: '生成后会超出预算' })])
  })

  it('refuses a run that names no account, as it would be put down to nobody', async () => {
    const { session, queued } = project()
    const { spend, asked } = serverGate(session, { owner: 10 })
    await expect(spend.run(user(['a']))).rejects.toMatchObject({ code: 'unavailable' })
    expect([queued, asked]).toEqual([[], []])
  })
})
