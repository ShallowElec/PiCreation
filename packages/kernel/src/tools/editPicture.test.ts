import type { Actor } from '@picreation/core'
import { editStepContributionSchema, type Cost } from '@picreation/plugin-api'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { Session, type SessionBackends } from '../session'
import type { Contribution } from '../shared/api'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { IMAGE, readImage, type Recipe } from '../shared/image'
import { SpendGate } from '../spend'
import { Dispatcher, Plans } from './dispatcher'
import { editPicture } from './editPicture'
import { ToolRegistry } from './registry'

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
  priced: () => true,
  steps: {
    check: async (job) =>
      job.steps.map((s) =>
        s.kind === 'acme.steps:cutout' ? { id: s.id, blocker: NO_CUTOUT, costs: [] } : { id: s.id, costs: [yuan(0.25)] },
      ),
    run: (_job, hooks) => new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new Error('cancelled')))),
    contribution: () => null,
  },
  newRecipe: unused,
  provenance: () => undefined,
  embed: unused,
  pipeline: unused,
}

/** An upscale by a factor of 2 or 4 with a strength of 0 to 0.7, a redraw of a painted area, and a cutout. */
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

/** edit_picture over one made picture, p1, which the agent has looked at; the person answers questions with `answers`. */
async function setup(answers: AskAnswer['action'][] = []) {
  session = new Session(
    await Project.open(dir, 'p', '0.1.0'),
    backends,
    { update: () => undefined, runs: () => undefined, llmSpent: () => undefined, error: (e) => expect.fail(String(e)) },
    () => 'id',
    await KeptRuns.open(join(dir, 'runs.json'), (e) => expect.fail(String(e))),
    new Grants(),
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
  )
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }]
  const params = { name: '灯塔', recipe, results, current: 0, size: 200, steps: [], outputs: {} }
  const outcome = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  const node = (outcome.result as { id: string }).id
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
    description: 'Shows the picture.',
    effect: 'read',
    input: z.object({}),
    source: 'builtin',
    async run(_args, ctx) {
      ctx.handles.saw([node], ctx.session.bus.rev)
      return { text: ctx.handles.of('p', node) }
    },
  })
  let ids = 0
  editPicture({ registry, steps: () => steps, newId: () => `step-${++ids}` }).sync()
  const spend = new SpendGate({ session: () => session, budget: () => null, ask })
  const dispatcher = new Dispatcher({
    registry,
    session: () => session,
    grants: new Grants(),
    plans: new Plans(),
    spend,
    ask,
    error: (message) => expect.fail(message),
    newId: unused,
  })
  const caller = { actor: 'agent:a' as Actor, turn: 't1', client: 'tab', signal: new AbortController().signal, progress: () => undefined }
  const call = (args: unknown) => dispatcher.call('edit_picture', args, caller, { audience: 'builtin', tier: 'run' })
  await dispatcher.call('look', {}, caller, { audience: 'builtin', tier: 'run' })
  const picture = () => readImage(session.bus.document.nodes[node])
  const queued = () => session.runs.states().map((r) => r.node)
  return { call, asked, picture, queued }
}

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

  it.each([
    ['a setting outside its field’s range', { step: 'acme.steps:upscale', settings: { strength: 0.9 } }, /strength/],
    ['a painted area', { step: 'acme.steps:inpaint', settings: { mask: `${'b'.repeat(64)}.png` } }, /the person paints mask/],
  ])('refuses %s with the reason, changing nothing', async (_, add, reason) => {
    const { call, picture } = await setup()
    const result = await call({ picture: 'p1', add: [add] })
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(reason) })
    expect(picture()?.steps).toEqual([])
  })

  it.each([
    ['declines', 'decline', 'Not run: 没有运行：没有同意这笔花费', 0],
    ['agrees', 'accept', 'r1 for p1: running', 1],
  ] as const)('running asks for permission through the run effect, and when the person %s', async (_, answer, said, ran) => {
    const { call, asked, queued } = await setup([answer])
    const result = await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }], run: true })
    expect(asked.map((a) => a.origin.kind)).toEqual(['agent'])
    expect(result.text).toContain(said)
    expect(queued()).toHaveLength(ran)
  })

  it('reports a step that cannot run with its reason, and runs nothing', async () => {
    const { call, asked, queued } = await setup()
    const result = await call({ picture: 'p1', add: [{ step: 'acme.steps:upscale' }, { step: 'acme.steps:cutout' }], run: true })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining(`Not run: s2 cannot run: ${NO_CUTOUT}`) })
    expect(asked).toEqual([])
    expect(queued()).toEqual([])
  })

  it('is offered with the kinds of step the plugins turned on offer, and not while they offer none', () => {
    const registry = new ToolRegistry()
    let offered = steps
    const tool = editPicture({ registry, steps: () => offered, newId: unused })
    tool.sync()
    expect(registry.get('edit_picture')?.description).toContain('- acme.steps:upscale (放大): Enlarges the picture by factor.')
    offered = []
    tool.sync()
    expect(registry.get('edit_picture')).toBeUndefined()
  })
})
