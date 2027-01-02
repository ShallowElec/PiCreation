import type { Actor } from '@picreation/core'
import { editStepContributionSchema, type Cost } from '@picreation/plugin-api'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Activity } from '../activity'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { decided, questionsIn, replying } from '../fixtures/decided'
import { Grants } from '../permissions'
import { Project } from '../project'
import { Session, type SessionBackends } from '../session'
import type { Contribution } from '../shared/api'
import type { AgentQuestion } from '../shared/question'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { IMAGE, readImage, type Recipe } from '../shared/image'
import { SpendGate } from '../spend'
import { Dispatcher } from './dispatcher'
import { editTools } from './edit'
import { editPicture } from './editPicture'
import { ToolRegistry } from './registry'
import { registerRunTools } from './run'
import { LOCAL_LANE } from '../runs'

const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })
const unused = () => {
  throw new Error('not used by these tests')
}
/** What no backend offers, so checking a cutout step says it cannot run. */
const NO_CUTOUT = '没有能去除背景的模型'

/** Each step checks at ¥0.25 except a cutout, which cannot run; a run waits until it is cancelled. */
const backends: SessionBackends = {
  runner: () => ({ generate: unused }),
  check: unused,
  listed: ({ recipe: { model } }) => ({ on: 'fal', model, prices: [{ tier: '', per: 'run', amount: 0.25, currency: 'CNY' }] }),
  unpriced: () => undefined,
  priceable: async () => undefined,
  blocked: () => null,
  keepPlace: () => undefined,
  offering: () => ({ models: [], backends: [] }),
  laneOf: () => LOCAL_LANE,
  platforms: { platformOf: () => null, holds: () => false, query: async () => 'unknown' },
  running: () => true,
  steps: {
    check: async (job) =>
      job.steps.map((s) =>
        s.kind === 'acme.steps:cutout' ? { id: s.id, blocker: NO_CUTOUT, costs: [] } : { id: s.id, costs: [yuan(0.25)] },
      ),
    run: (_job, hooks) => new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new Error('cancelled')))),
    contribution: () => null,
    settingsProblem: () => null,
  },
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

/** An upscale by a factor of 2 or 4 with a strength of 0 to 0.7, a redraw or tint of a painted area, and a cutout. */
const steps: Contribution<'editSteps'>[] = [
  {
    id: 'upscale',
    name: '放大',
    settings: {
      factor: { type: 'choice', title: '倍数', options: [2, 4].map((value) => ({ value, title: `${value}×` })) },
      strength: { type: 'number', title: '细节增强', min: 0, max: 0.7 },
    },
    defaults: { factor: 2, strength: 0.3 },
    agent: { description: 'Enlarges the picture by factor.' },
  },
  {
    id: 'inpaint',
    name: '局部重绘',
    settings: { mask: { type: 'mask', title: '区域', required: '尚未涂抹' }, prompt: { type: 'text', title: '内容' } },
    defaults: { mask: null, prompt: '' },
  },
  {
    id: 'tint',
    name: '染色',
    settings: { area: { type: 'mask', title: '区域', required: '尚未涂抹' }, ink: { type: 'color', title: '颜色' } },
    defaults: { area: null, ink: '#ffffff' },
  },
  { id: 'cutout', name: '去背景', needs: ['remove-background'], settings: {}, defaults: {} },
].map(({ id, ...data }) => ({
  plugin: 'acme.steps',
  version: '1.0.0',
  enabled: true,
  builtIn: false,
  kind: 'editSteps',
  id,
  data: editStepContributionSchema.parse({ id, hue: 0, version: 1, media: ['image'], ...data }),
}))

const recipe: Recipe = {
  output: 'image',
  prompt: '雾中灯塔',
  negative: '',
  model: 'cloud',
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
  count: 1,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
}

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-edit-picture-'))
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

/**
 * edit_picture and edit_steps over two made pictures, p1 and p2, which the agent has looked at; the person answers
 * questions with `answers`.
 */
async function setup(answers: AskAnswer['action'][] = [], engines = backends) {
  let records = 0
  session = new Session(
    await Project.open(dir, 'p', '0.1.0'),
    engines,
    {
      update: () => undefined,
      runs: () => undefined,
      llmSpent: () => undefined,
      spent: () => undefined,
      save: () => undefined,
      openRequests: () => undefined,
      error: (e) => expect.fail(String(e)),
    },
    () => `id${++records}`,
    await KeptRuns.open(join(dir, 'runs.json'), (e) => expect.fail(String(e))),
    new Grants(),
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
    false,
    await Activity.open(join(dir, 'agent', 'activity.jsonl'), { cut: (text) => text, warn: (e) => expect.fail(e) }),
    undefined,
    undefined,
    await questionsIn(dir),
  )
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }]
  const params = { name: '灯塔', recipe, results, current: 0, size: 200, steps: [], outputs: {} }
  const nodes = [0, 300].map((x) => {
    const outcome = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x, y: 0 }, params } }, undefined)
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  })
  const asked: AskRequest[] = []
  const ask = async (request: AskRequest): Promise<AskAnswer> => {
    asked.push(request)
    const action = answers.shift() ?? 'decline'
    return action === 'accept' ? { action, values: {} } : { action }
  }
  const registry = new ToolRegistry()
  registry.register({
    name: 'look',
    title: '查看',
    description: 'Shows the pictures.',
    effect: 'read',
    input: z.object({}),
    source: 'builtin',
    does: [],
    async run(_args, ctx) {
      ctx.handles.saw(nodes, ctx.session.bus)
      return { text: nodes.map((id) => ctx.handles.of('p', id)).join(', ') }
    },
  })
  let ids = 0
  const newId = () => `step-${++ids}`
  editPicture({ registry, steps: () => steps, newId }).sync()
  const views = { of: unused, active: unused, command: unused }
  for (const tool of editTools({
    views,
    prepared: { add: unused },
    mediaInfo: unused,
    catalog: unused,
    newRecipe: unused,
    runOn: unused,
    pluginOf: unused,
    keptSource: unused,
    billed: unused,
    newId,
    steps: () => steps,
    currentSettings: unused,
  }))
    registry.register(tool)
  const spend = new SpendGate({ session: () => session, budget: () => null, ask, warn: unused })
  registerRunTools(registry, { spend })
  const dispatcher = new Dispatcher({
    missing: async () => null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
    registry,
    session: () => session,
    grants: new Grants(),
    spend,
    error: (message) => expect.fail(message),
    newId: unused,
  })
  const caller = (turn: string) => ({
    actor: 'agent:a' as Actor,
    turn,
    client: 'tab',
    signal: new AbortController().signal,
    progress: () => undefined,
  })
  const callTool = (tool: string, args: unknown, turn = 't1') =>
    dispatcher.call(tool, args, caller(turn), { audience: 'builtin', tier: 'run' })
  const call = (args: unknown, turn = 't1') => callTool('edit_picture', args, turn)
  await callTool('look', {})
  const picture = (index = 0) => readImage(session.bus.document.nodes[nodes[index]!])
  const queued = () => session.runs.states().map((r) => r.node)
  return { call, callTool, asked, picture, queued }
}

it.each(['unchanged', 'higher rate', 'new backend'] as const)('checks a mixed hourly and per-run plan: %s', async (change) => {
  let on = 'fal'
  let rate = 0.25
  const { callTool, queued } = await setup([], {
    ...backends,
    listed: ({ node, recipe: { model } }) =>
      node === 'id1'
        ? { on: 'worker', model, prices: [{ tier: '', per: 'hour', ...yuan(6) }] }
        : { on, model, prices: [{ tier: '', per: 'run', ...yuan(rate) }] },
    check: async () => ({ ok: true, cost: yuan(0.25) }),
    runner: () => ({
      generate: (_job, hooks) => new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new Error('cancelled')))),
    }),
  })
  const args = { items: ['p1', 'p2'] }
  await callTool('propose_plan', { summary: '生成两张图', lines: [{ tool: 'generate', args }] })
  const [plan] = session.questions!.pending()
  expect(plan?.lines).toMatchObject([{ timeBilled: true, cost: [yuan(0.5)] }])
  await session.questions!.answer(plan!.id, replying(plan!.lines, true), { account: plan!.account, admin: true })

  // Keep the estimate fixed so a change cannot be caught by comparing totals alone.
  if (change === 'higher rate') rate = 0.5
  if (change === 'new backend') on = 'other'
  const result = await callTool('generate', args)
  expect(result.isError, result.text).toBeUndefined()
  const unchanged = change === 'unchanged'
  expect(queued()).toEqual(unchanged ? ['id1', 'id2'] : [])
  expect(session.questions!.pending()).toMatchObject(unchanged ? [] : [{ lines: [{ cost: [yuan(0.5)] }] }])
})

describe('edit_picture', () => {
  it('adds a step with its defaults under the settings given, as part of the agent’s turn', async () => {
    const { call, picture } = await setup()
    const result = await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale', settings: { factor: 4 } }] })
    expect(result.text).toBe('p1 edit steps, in order:\ns1 acme.steps:upscale (放大) · not run since changed · costs ¥0.25')
    expect(picture()?.steps).toEqual([
      { id: 'step-1', on: true, kind: 'acme.steps:upscale', version: 1, settings: { factor: 4, strength: 0.3 } },
    ])
    expect(session.bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: true })
    expect(picture()?.steps).toEqual([])
  })

  it('names no edit a person has set and not run, and leaves it on the step they work on', async () => {
    const { call, callTool, picture } = await setup()
    const draft = { id: 'd', on: false, kind: 'acme.steps:inpaint', version: 1, settings: { mask: null, prompt: '海鸥' } }
    await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }] })
    session.execute({ command: 'image.putStep', args: { id: 'id1', after: 'step-1', step: draft } }, undefined)
    await callTool('look', {})
    const listed = await call({ picture: 'p1', add: [{ step: 'acme.steps:cutout' }] })
    const changed = await callTool('edit_steps', { item: 'p1', ops: [{ remove: 2 }] })
    expect([listed.text.match(/acme\.steps:\w+/g), changed.text]).toEqual([
      ['acme.steps:upscale', 'acme.steps:cutout'],
      'p1 steps: 1 acme.steps:upscale.',
    ])
    expect(picture()?.steps.map((s) => s.id)).toEqual(['step-1', 'd'])
  })

  it('refuses a setting outside its field’s range with the reason, changing nothing', async () => {
    const { call, picture } = await setup()
    const result = await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale', settings: { strength: 0.9 } }] })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('strength') })
    expect(picture()?.steps).toEqual([])
  })

  it('sets a colour without the painted area and keeps it when a later change is invalid', async () => {
    const { call, callTool, picture } = await setup()
    await call({ picture: 'p1', add: [{ step: 'acme.steps:tint', settings: { ink: '#AabB30' } }] })
    const result = await callTool('edit_steps', { item: 'p1', ops: [{ change: 1, settings: { ink: '#abc' } }] })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('#RRGGBB') })
    expect(picture()?.steps[0]?.settings).toEqual({ area: null, ink: '#AabB30' })
  })

  const mask = { mask: `${'b'.repeat(64)}.png` }
  it.each([
    ['edit_picture adding a step', 'edit_picture', { picture: 'p1', add: [{ step: 'acme.steps:inpaint', settings: mask }] }],
    ['edit_steps adding a step', 'edit_steps', { item: 'p1', ops: [{ add: 'inpaint', settings: mask }] }],
    ['edit_steps changing a step', 'edit_steps', { item: 'p1', ops: [{ change: 1, settings: mask }] }],
  ])('refuses a painted area from %s with the reason, changing nothing', async (_, tool, args) => {
    const { call, callTool, picture } = await setup()
    await call({ picture: 'p1', add: [{ step: 'acme.steps:inpaint' }] })
    const before = picture()?.steps
    const result = await callTool(tool, args)
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('the person paints mask on the picture') })
    expect(picture()?.steps).toEqual(before)
  })

  it('takes out the steps named by their handles, and undoing the turn puts them back', async () => {
    const { call, picture } = await setup()
    await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }, { step: 'acme.steps:inpaint' }] })
    const both = picture()?.steps
    const result = await call({ picture: 'p1', remove: ['s1'] }, 't2')
    expect(result.text).toMatch(/^p1 edit steps, in order:\ns2 acme.steps:inpaint /)
    expect(picture()?.steps.map((s) => s.id)).toEqual(['step-2'])
    expect(session.bus.undoTurn('t2', { actor: 'user' })).toMatchObject({ ok: true })
    expect(picture()?.steps).toEqual(both)
  })

  it('refuses to take out a step of another picture, changing nothing', async () => {
    const { call, picture } = await setup()
    await call({ picture: 'p2', add: [{ step: 'acme.steps:upscale' }] })
    await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }] })
    const [first, second] = [picture(0)?.steps, picture(1)?.steps]
    const result = await call({ picture: 'p1', remove: ['s1'] })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('s1 is no step of p1') })
    expect([picture(0)?.steps, picture(1)?.steps]).toEqual([first, second])
  })

  it.each([
    ['declines', false, 'The person said no to q1', 0],
    ['agrees', true, 'r1 for p1: running', 1],
  ] as const)('keeps the step while its paid run waits, and adds it once: when the person %s', async (_, yes, said, ran) => {
    const { call, picture, queued } = await setup()
    const waits = await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }], run: true })
    expect(waits.text).toMatch(/^p1 edit steps, in order:\ns1 [^\n]*\nNot done yet: it waits for the person to say yes \(q1: 运行/)
    expect(waits.text).toContain('After a yes, start that run alone, with generate and what: steps')
    expect(waits).not.toHaveProperty('isError')
    const [{ id, account, lines }] = session.questions!.pending() as [AgentQuestion]
    await session.questions!.answer(id, replying(lines, yes), { account, admin: true })
    expect((await call({ picture: 'p1', run: true })).text).toContain(said)
    expect([picture()?.steps.length, queued().length]).toEqual([1, ran])
  })

  it('runs the steps anew right after their run was called off, and does not tell of that one as under way', async () => {
    const { call, picture } = await setup()
    await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }] })
    await decided(session, () => call({ picture: 'p1', run: true }), true)
    const { node } = session.runs.states()[0]!
    session.runs.cancel(node)
    expect(picture()?.steps).toHaveLength(1)
    expect((await call({ picture: 'p1', run: true })).text).toMatch(/\nr2 for p1: running/)
  })

  it.each([
    { does: 'only runs a picture’s steps', add: [], cost: [yuan(0.25)] },
    { does: 'adds one first, which nobody can price yet', add: [{ step: 'acme.steps:upscale' }], cost: undefined },
  ])('has a plan name the price of what it $does', async ({ add, cost }) => {
    const { call, callTool } = await setup()
    await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }] })
    await callTool('propose_plan', { summary: '放大', lines: [{ tool: 'edit_picture', args: { picture: 'p1', add, run: true } }] })
    const [line] = session.questions!.pending()[0]!.lines
    expect([line?.cost, line?.facts.some((fact) => fact.includes('还不知道花费'))]).toEqual([cost, cost === undefined])
  })

  it('reports a step that cannot run with its reason, and runs nothing', async () => {
    const { call, asked, queued } = await setup()
    const result = await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }, { step: 'acme.steps:cutout' }], run: true })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining(`Not run: s2 cannot run: ${NO_CUTOUT}`) })
    expect(asked).toEqual([])
    expect(queued()).toEqual([])
  })

  it('is offered with the kinds of step the plugins turned on offer a new one, and not while they offer none', () => {
    const registry = new ToolRegistry()
    const retired = (c: Contribution<'editSteps'>) => ({ ...c, data: { ...c.data, retired: true as const } })
    let offered = steps.map((c) => (c.id === 'cutout' ? retired(c) : c))
    const tool = editPicture({ registry, steps: () => offered, newId: unused })
    tool.sync()
    const { description, input } = registry.get('edit_picture')!
    expect(description).toContain('- acme.steps:upscale (放大): Enlarges the picture by factor.')
    expect(description).toContain('Settings: ink (#RRGGBB). The person paints area on the picture')
    expect(description).not.toContain('acme.steps:cutout')
    expect(input.safeParse({ picture: 'p1', add: [{ step: 'acme.steps:cutout' }] }).success).toBe(false)
    offered = steps.map(retired)
    tool.sync()
    expect(registry.get('edit_picture')).toBeUndefined()
  })
})
