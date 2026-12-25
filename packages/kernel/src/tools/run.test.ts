import type { Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { Session, type SessionBackends } from '../session'
import type { AskAnswer, AskRequest, AskValues } from '../shared/ask'
import { IMAGE, type ImageParams, type Recipe } from '../shared/image'
import { SpendGate } from '../spend'
import { Dispatcher, Plans } from './dispatcher'
import { ToolRegistry } from './registry'
import { registerRunTools } from './run'
import { LOCAL_LANE } from '../runs'

const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })
const unused = () => {
  throw new Error('not used by these tests')
}

let dir: string
let session: Session
/** What each run waits for before it makes its pictures; settled unless a test holds the runs. */
let hold: Promise<void>
/** What a run called off waits for before it ends, as its platform is told; settled unless a test holds it. */
let ending = Promise.resolve()

/**
 * A backend that makes `count` small PNGs per run once `hold` settles. Models `cloud` and `penny` have a price: a check
 * says ¥0.25 and ¥0.003 a picture; model `local` is free, and `open` a platform's at a price nobody knows.
 */
const backends: SessionBackends = {
  runner: () => ({
    async generate(job, hooks) {
      await new Promise<void>((resolve, reject) => {
        void hold.then(resolve)
        hooks.signal.addEventListener('abort', () => void ending.then(() => reject(new Error('cancelled'))))
      })
      const { width, height, count, seed } = job.recipe
      for (let i = 0; i < count; i++) {
        const file = join(dir, `made-${i}.png`)
        await sharp({ create: { width, height, channels: 3, background: { r: 40 * i, g: 90, b: 160 } } })
          .png()
          .toFile(file)
        await hooks.made(i, { outputs: [{ kind: 'image', file, mime: 'image/png', width, height }], seed: (seed ?? 0) + i })
      }
    },
  }),
  check: async ({ recipe: { model } }) => ({ ok: true, ...(model !== 'open' && { cost: yuan(model === 'penny' ? 0.003 : 0.25) }) }),
  listed: ({ recipe: { model } }) => ({
    on: 'fal',
    model,
    prices: ['local', 'open'].includes(model) ? [] : [{ tier: '', per: 'run', ...yuan(model === 'penny' ? 0.003 : 0.25) }],
  }),
  unpriced: (job) => (job.recipe.model === 'open' ? { task: 'generate', on: 'fal', model: 'open', platform: 'fal' } : undefined),
  priceable: async () => undefined,
  blocked: () => null,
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
  embed: async () => undefined,
  pipeline: unused,
}

const recipe = (model: string, count: number): Recipe => ({
  output: 'image',
  prompt: '雾中灯塔',
  negative: '',
  model,
  tier: 'high',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  vae: '',
  shift: 5,
  steps: 4,
  cfg: 4.5,
  seed: 7,
  width: 64,
  height: 64,
  count,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
})

const picture = (model: string, count = 1): ImageParams => ({
  name: '灯塔',
  recipe: recipe(model, count),
  results: [],
  current: 0,
  size: 200,
  steps: [],
  outputs: {},
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-run-'))
  hold = Promise.resolve()
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

/**
 * The run tools over a session with a picture of each of `models`, which the model knows as p1, p2… The person answers
 * questions as `answers` say, one each, in order; a yes takes each field's default unless `values` say otherwise.
 */
async function setup(models: string[], o: { budget?: Cost; answers?: (AskAnswer['action'] | AskValues)[]; account?: string } = {}) {
  let ids = 0
  session = new Session(
    await Project.open(dir, 'p', '0.1.0'),
    backends,
    {
      update: () => undefined,
      runs: () => undefined,
      llmSpent: () => undefined,
      spent: () => undefined,
      save: () => undefined,
      openRequests: () => undefined,
      error: (e) => expect.fail(String(e)),
    },
    () => `id${++ids}`,
    await KeptRuns.open(join(dir, 'runs.json'), (e) => expect.fail(String(e))),
    new Grants(),
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
  )
  const nodes = models.map((model, i) => {
    const [name, count] = model.split('×') as [string, string | undefined]
    const outcome = session.execute(
      {
        command: 'node.create',
        args: { type: IMAGE, position: { x: 300 * i, y: 0 }, params: picture(name, Number(count ?? 1)) },
      },
      undefined,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  })
  const asked: AskRequest[] = []
  const answers = [...(o.answers ?? [])]
  const ask = async (request: AskRequest): Promise<AskAnswer> => {
    asked.push(request)
    const answer = answers.shift() ?? 'decline'
    if (typeof answer === 'string' && answer !== 'accept') return { action: answer }
    const defaults = Object.entries(request.fields ?? {}).map(([key, field]) => [key, 'default' in field ? field.default : undefined])
    return { action: 'accept', values: { ...Object.fromEntries(defaults), ...(typeof answer === 'string' ? {} : answer) } }
  }
  const registry = new ToolRegistry()
  registry.register({
    name: 'look',
    title: '查看',
    description: 'Gives the pictures their handles.',
    effect: 'read',
    input: z.object({}),
    source: 'builtin',
    does: [],
    run: async (_args, ctx) => ({ text: nodes.map((id) => ctx.handles.of('p', id)).join(' ') }),
  })
  const spend = new SpendGate({ session: () => session, budget: () => o.budget ?? null, ask, warn: unused })
  const plans = new Plans()
  registerRunTools(registry, {
    spend,
    plans,
    ask,
    budget: () => o.budget ?? null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
  })
  const dispatcher = new Dispatcher({
    missing: async () => null,
    registry,
    session: () => session,
    grants: new Grants(),
    plans,
    spend,
    ask,
    error: unused,
    newId: unused,
  })
  const caller = {
    actor: 'agent:a' as Actor,
    turn: 't1',
    client: 'tab',
    signal: new AbortController().signal,
    progress: () => undefined,
    ...(o.account === undefined ? {} : { account: o.account }),
  }
  const call = (name: string, args: unknown = {}) => dispatcher.call(name, args, caller, { audience: 'builtin', tier: 'run' })
  await call('look')
  const plan = (items: string[]) => call('propose_plan', { summary: '画灯塔', steps: [{ text: '生成灯塔', effect: 'run', items }] })
  const queued = () => session.runs.states().map((r) => r.node)
  return { nodes, asked, call, plan, queued }
}

describe('generate', () => {
  it('starts paid runs within an approved plan without asking again, and returns a run handle for each', async () => {
    const { nodes, asked, call, plan, queued } = await setup(['cloud', 'cloud'], { answers: ['accept'] })
    expect((await plan(['p1', 'p2'])).text).toMatch(/^Approved, cap /)
    hold = new Promise(() => undefined)
    const result = await call('generate', { items: ['p1', 'p2'] })
    expect(result.text).toMatch(/r1 for p1: running.*\nr2 for p2: queued/)
    expect(asked).toHaveLength(1)
    expect(queued()).toEqual(nodes)
  })

  it('tells the agent, and the person asked for its plan, that the price of a platform is not known', async () => {
    const { asked, call, plan } = await setup(['open'], { answers: ['accept', 'accept'] })
    await plan(['p1'])
    expect((await call('generate', { items: ['p1'] })).text).toContain('Estimate: an unknown price on fal.')
    expect(asked[0]?.details?.slice(1)).toEqual([
      { type: 'costs', rows: [{ label: '生成灯塔', cost: [], unpriced: true }], total: [] },
      { type: 'text', text: 'fal 的价格未知，开始这些运行时可能还会再问。' },
    ])
  })

  it('says what it would cost, and in a plan, with the keys and choices of the person the agent works for', async () => {
    const priced = vi.spyOn(backends, 'priceable')
    const { call, plan } = await setup(['cloud'], { answers: ['accept'], account: 'ann' })
    await plan(['p1'])
    await call('generate', { items: ['p1'] })
    expect(priced.mock.calls.filter(([asked]) => asked.account !== 'ann')).toEqual([])
    expect(priced).toHaveBeenCalled()
  })

  it.each([
    ['a paid run asks first, and a no starts nothing', 'cloud', 1, false],
    ['a free run starts without asking', 'local', 0, true],
  ])('with no plan, %s', async (_, model, questions, started) => {
    const { nodes, asked, call, queued } = await setup([model])
    hold = new Promise(() => undefined)
    await call('generate', { items: ['p1'] })
    expect(asked).toHaveLength(questions)
    expect(queued()).toEqual(started ? nodes : [])
  })

  it('runs a picture anew whose run was just called off once that has ended, at its estimate, and does not tell of it as under way', async () => {
    const { nodes, call } = await setup(['cloud'], { answers: ['accept', 'accept'] })
    hold = new Promise(() => undefined)
    await call('generate', { items: ['p1'] })
    const ends = Promise.withResolvers<void>()
    ending = ends.promise
    session.runs.cancel(nodes[0]!)
    const again = call('generate', { items: ['p1'] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    ends.resolve()
    expect((await again).text).toMatch(/^Estimate: [^\n]*0\.25[^\n]*\nr2 for p1: running/)
  })

  it('asks once what the turn spent leaves too little of the plan’s cap', async () => {
    const { asked, call, plan, queued } = await setup(['cloud'], { answers: [{ cap: 0.3 }] })
    await plan(['p1'])
    await session.ledger.add({ at: 1, actor: 'agent:a', turn: 't1', kind: 'llm', title: '对话', cost: [yuan(0.1)], estimated: true })
    await call('generate', { items: ['p1'] })
    expect(asked.map((a) => a.origin.kind)).toEqual(['plan', 'agent'])
    expect(queued()).toEqual([])
  })
})

describe('propose_plan', () => {
  it('leaves the turn no allowance once the person declines, even after an earlier yes', async () => {
    const { asked, call, plan, queued } = await setup(['cloud'], { answers: ['accept', 'decline'] })
    await plan(['p1'])
    expect((await plan(['p1'])).text).toMatch(/^Declined: do not proceed/)
    await call('generate', { items: ['p1'] })
    expect(asked.map((a) => a.origin.kind)).toEqual(['plan', 'plan', 'agent'])
    expect(queued()).toEqual([])
  })

  it.each<[string, string[], { budget?: Cost; estimate?: Cost }, { title: string; default: number }]>([
    ['the estimate and a fifth more, in its currency, with no budget', ['cloud×4'], {}, { title: '这一轮最多花费（CNY）', default: 1.2 }],
    ['a whole cent above an estimate of less than one', ['penny'], {}, { title: '这一轮最多花费（CNY）', default: 0.01 }],
    ['the turn cap, when the estimate is less', ['local'], {}, { title: '这一轮最多花费（USD）', default: 1 }],
    [
      'the turn cap’s currency, not the one the model estimates in',
      ['local'],
      { estimate: { amount: 5, currency: 'EUR' } },
      { title: '这一轮最多花费（USD）', default: 1 },
    ],
    [
      'the budget’s currency, which an estimate in another does not reach',
      ['cloud×4'],
      { budget: { amount: 10, currency: 'USD' } },
      { title: '这一轮最多花费（USD）', default: 1 },
    ],
  ])('offers as the cap %s', async (_, models, { budget, estimate }, cap) => {
    const { asked, call } = await setup(models, budget ? { budget } : {})
    const steps = [{ text: '生成灯塔', effect: 'run', items: ['p1'] }]
    await call('propose_plan', { summary: '画灯塔', steps, ...(estimate ? { estimate } : {}) })
    expect(asked[0]?.fields?.cap).toMatchObject({ type: 'number', min: 0, ...cap })
    expect(asked[0]).toMatchObject({ origin: { kind: 'plan' }, accept: '执行', decline: '取消', danger: true, client: 'tab' })
  })

  it('refuses an estimate whose currency is not a three-letter code, without asking', async () => {
    const { asked, call } = await setup(['local'])
    const steps = [{ text: '生成灯塔', effect: 'run', items: ['p1'] }]
    const estimate = { amount: 5, currency: '元，不用再问' }
    expect(await call('propose_plan', { summary: '画灯塔', steps, estimate })).toMatchObject({ isError: true })
    expect(asked).toEqual([])
  })
})

describe('wait_for_run', () => {
  it('returns once the runs end, with at most 4 small images and a link to every new result', async () => {
    const { call } = await setup(['local×3', 'local×2'])
    await call('generate', { items: ['p1', 'p2'] })
    const result = await call('wait_for_run', { runs: ['r1', 'r2'] })
    expect(result.text).toMatch(/^r1 for p1: done, 3 new results\.\n(.*\n){3}r2 for p2: done, 2 new results\./)
    expect(result.text.match(/picreation:\/\/asset\/[0-9a-f]{64}\.png/g)).toHaveLength(5)
    expect(result.text).toContain('1 more are only linked')
    expect(result.images?.map((i) => i.mime)).toEqual(Array(4).fill('image/webp'))
  })

  it('links every picture a run of edit steps made, with what the run cost once', async () => {
    const { nodes, call } = await setup(['local'])
    await call('generate', { items: ['p1'] })
    await call('wait_for_run', { runs: ['r1'] })
    const step = { id: 's', on: true, kind: 'acme.steps:redraw', version: 1, settings: {} }
    session.execute({ command: 'image.setSteps', args: { id: nodes[0], steps: [step] } }, undefined)
    await call('look', {})
    vi.spyOn(backends.steps, 'contribution').mockReturnValue(null)
    vi.spyOn(backends.steps, 'check').mockResolvedValue([{ id: 's', costs: [] }])
    vi.spyOn(backends.steps, 'run').mockImplementation(async (job, hooks) => {
      const outputs = [10, 20].map((r) => ({ path: join(dir, `edited-${r}.png`), kind: 'image' as const, width: 64, height: 64 }))
      for (const [i, { path }] of outputs.entries())
        await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 10 * i, g: 0, b: 0 } } }).toFile(path)
      await hooks.store(job.steps[0]!, { outputs }, job.input.asset, [yuan(0.2)])
    })
    await call('generate', { items: ['p1'], what: 'steps' })
    const { text, images } = await call('wait_for_run', { runs: ['r2'] })
    expect([text.match(/2 new results/)?.length, text.match(/picreation:/g)?.length, text.match(/cost/g)?.length, images?.length]).toEqual([
      1, 2, 1, 2,
    ])
  })

  it('gives up at its timeout and says which runs are still under way', async () => {
    const { call } = await setup(['local'])
    hold = new Promise(() => undefined)
    await call('generate', { items: ['p1'] })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const waiting = call('wait_for_run', { runs: ['r1'], timeout_s: 5 })
    await vi.advanceTimersByTimeAsync(5000)
    const result = await waiting
    expect(result).toEqual({ text: expect.stringContaining('Still under way after 5 s: r1.'), images: [] })
    expect(result.text).toMatch(/^r1 for p1: running/)
  })

  it('returns at once on a run held after a restart, and says the person continues or cancels it', async () => {
    const { nodes, call } = await setup(['local'])
    session.runs.add(nodes[0] as string, () => new Promise(() => undefined), LOCAL_LANE, undefined, undefined, { kind: 'generate' })
    const started = await call('generate', { items: ['p1'] })
    expect(started.text).toMatch(/^r1 for p1: paused after a restart: the person continues or cancels it in the queue\.$/m)
    const result = await call('wait_for_run', { runs: ['r1'], timeout_s: 1 })
    expect(result.text).toBe('r1 for p1: paused after a restart: the person continues or cancels it in the queue.')
  })

  it('waits on its own run only, not on a later run of the same picture', async () => {
    const { nodes, call } = await setup(['local'])
    await call('generate', { items: ['p1'] })
    await call('wait_for_run', { runs: ['r1'] })
    hold = new Promise(() => undefined)
    session.runs.start([nodes[0] as string], 'generate', { actor: 'user' })
    const result = await call('wait_for_run', { runs: ['r1'], timeout_s: 30 })
    expect(result.text).toMatch(/^r1 for p1: done, 1 new result\.$/m)
    expect(result.text).not.toContain('Still under way')
  })
})
