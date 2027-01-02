import type { Actor, Change, ProjectDocument } from '@picreation/core'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editStepContributionSchema } from '@picreation/plugin-api'
import { z } from 'zod'
import { changesOf } from '../activityChanges'
import { APP_NODE_TYPES } from '../appManifest'
import { FORMAT } from '../formats'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { Session, type SessionBackends } from '../session'
import type { BackendInfo, Contribution } from '../shared/api'
import type { AskAnswer } from '../shared/ask'
import type { AgentQuestion } from '../shared/question'
import { computeCatalog } from '../fixtures/computeCatalog'
import { decided, questionsIn } from '../fixtures/decided'
import type { AgentMode } from '../shared/agentMode'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type Film } from '../shared/film'
import { FRAME } from '../shared/frame'
import {
  cardRects,
  defaultRecipe,
  IMAGE,
  initialSampling,
  nodeRect,
  OUT,
  PROMPT,
  readImage,
  runRecipe,
  type Offering,
} from '../shared/image'
import { CARD_CHROME, cardRect, CONTROL_ROW, intersects, pictureFootprint } from '../shared/layout'
import { NOTE, readText, TEXT, textBox, TEXT_OUT } from '../shared/text'
import { tidyMoves, type TidyTarget } from '../shared/tidy'
import type { ClientView, ViewCommand } from '../shared/view'
import { undoAsking, undoTask } from '../undo'
import { Views } from '../views'
import { Dispatcher, MAX_TEXT, startTask } from './dispatcher'
import { editTools, handleOf } from './edit'
import { Handles } from './handles'
import { registerReadTools } from './read'
import { ToolRegistry, type CallerContext, type ToolContext } from './registry'
import { LOCAL_LANE } from '../runs'
import { sceneOf } from './picture'
import { registerReadApp } from './readApp'

const unused = () => {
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
  steps: { check: unused, run: unused, contribution: () => null, settingsProblem: () => null },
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
const offers = {
  vaes: [],
  loras: [],
  samplers: ['euler'],
  schedulers: ['moss'],
  controls: [
    { id: 'depth', name: '深度', kinds: ['depth'] },
    { id: 'tile', name: '放大', family: 'sketch', kinds: ['tile'] },
    { id: 'other', name: '其它', family: 'other', kinds: ['pose', 'scribble', 'lineart'] },
    { id: 'ink', name: '画笔', family: 'sketch', kinds: ['scribble', 'lineart'], matchSize: true as const },
    { id: 'joints', name: '骨架', family: 'sketch', kinds: ['pose'] },
  ],
}
const catalog: Offering = {
  capabilities: ['text-to-image', 'image-to-image', 'references', 'control'],
  ...offers,
  models: [
    { id: 'm1', name: 'M1', tiers: ['high'], backend: 'local' },
    { id: 'm1', name: 'M1', tiers: ['high'], backend: 'fake@m-aaaaaaaaaa' },
    { id: 'plain', name: 'Plain', tiers: ['high'], capabilities: ['text-to-image'] },
    { id: 'layout', name: 'Layout', tiers: ['high'], capabilities: ['text-to-image'], creative: { layout: { modes: ['generate'] } } },
    {
      id: 'poster',
      name: 'Poster',
      tiers: ['high'],
      capabilities: ['text-to-image', 'references'],
      creative: {
        layout: { modes: ['generate'], style: true, palette: { global: 2, region: 1 } },
        transparent: true,
        background: { matchFirst: true },
      },
    },
    {
      id: 'sketch',
      name: 'Sketch',
      family: 'sketch',
      tiers: ['high'],
      capabilities: ['text-to-image', 'control'],
      creative: { drawing: { kinds: ['pose', 'scribble', 'lineart'], fullRange: true } },
    },
    {
      id: 'clip',
      name: 'Clip',
      tiers: ['high'],
      capabilities: ['text-to-video', 'image-to-video', 'last-frame'],
      creative: { motion: { mode: 'prompt' } },
    },
    ...[
      { backend: 'local', durations: [2, 4] },
      { backend: 'cloud', durations: [6, 8] },
    ].map(({ backend, durations }) => ({
      id: 'fake-video',
      name: 'Video',
      tiers: ['high'],
      capabilities: ['text-to-video', 'image-to-video'],
      backend,
      limits: { durations },
      ...(backend === 'cloud' && { creative: { motion: { mode: 'prompt' as const } } }),
    })),
    { id: 'fixed', name: 'Fixed', tiers: ['high'], capabilities: ['text-to-video'], takes: ['prompt'] },
    { id: 'wordless', name: 'Wordless', tiers: ['high'], takes: ['size'] },
    // A workflow of plugin acme.flow, whose author marked its length as an input.
    {
      id: 'flow',
      name: 'Flow',
      tiers: ['high'],
      backend: 'local',
      fields: [{ id: '7.length', title: '时长', field: { type: 'number', title: '时长', min: 1, max: 10, integer: true } }],
    },
  ],
}
/** The backends as the read tools see them: the catalog's models, each with its backend. */
const info: BackendInfo = {
  models: catalog.models.map((m) => ({ ...m, backend: m.backend ?? 'local', capabilities: m.capabilities ?? catalog.capabilities! })),
  runsOn: {},
  backends: [{ id: 'local', plugin: 'test', name: 'Local', offers, ready: true }],
}
const settings = { model: 'm1', tier: 'high', width: 1024, height: 1024, count: 1 }
/** The file the workflow `flow` was brought in by, which a recipe set to it carries. */
const FLOW_FILE = { model: 'flow', plugin: 'acme.flow', asset: `${'f'.repeat(64)}.json` }
/** The edit steps a plugin offers: an upscale by a factor of 1 to 4, and a tone change. */
const steps: Contribution<'editSteps'>[] = [
  { id: 'upscale', name: '放大', settings: { factor: { type: 'number', title: '倍数', min: 1, max: 4 } }, defaults: { factor: 2 } },
  { id: 'adjust', name: '调色', settings: { brightness: { type: 'number', title: '亮度', min: -1, max: 1 } }, defaults: { brightness: 0 } },
  { id: 'old', name: '旧调色', settings: { brightness: { type: 'number', title: '亮度' } }, defaults: { brightness: 0 }, retired: true },
].map(({ id, ...data }) => ({
  plugin: 'acme.steps',
  version: '1.0.0',
  enabled: true,
  builtIn: false,
  kind: 'editSteps',
  id,
  data: editStepContributionSchema.parse({ id, hue: 0, version: 1, media: ['image'], ...data }),
}))
const view = (x: number, y: number): ClientView => ({ viewport: { x, y, width: 1600, height: 900, zoom: 1 }, selection: [], focused: true })

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-edit-tools-'))
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

/** `server` makes it a server's kernel, which keeps each step under the person it was for. */
async function setup(answer: AskAnswer['action'] = 'accept', server = false, document?: ProjectDocument, offering: Offering = catalog) {
  if (document) await writeFile(join(dir, 'project.json'), JSON.stringify({ version: FORMAT, name: 'p', document }))
  const grants = new Grants()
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
    grants,
    new NodeTypes(APP_NODE_TYPES),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
    server,
    undefined,
    undefined,
    undefined,
    await questionsIn(dir),
  )
  const shown: ViewCommand[] = []
  const views = new Views({ present: () => true, emit: (command) => shown.push(command) })
  const asked: AgentQuestion[] = []
  const registry = new ToolRegistry()
  let made = 0
  const newId = () => `id-${++made}`
  const placed: [string, string][] = []
  const runOn = vi.fn(async (model: string, backend: string) => void placed.push([model, backend]))
  const tools = editTools({
    views,
    prepared: { add: unused },
    mediaInfo: unused,
    catalog: () => offering,
    newRecipe: (prompt) => initialSampling(defaultRecipe(settings, offering, prompt), offering),
    runOn,
    pluginOf: (backend) => (backend === 'local' ? 'acme.flow' : undefined),
    // The person brought the workflow in a file, of which they keep a copy.
    keptSource: async (model) => (model === 'flow' ? FLOW_FILE : undefined),
    // The remote machine 机房 is rented by the hour.
    billed: (backend) => (backend === 'fake@m-aaaaaaaaaa' ? '演示后端（机房）' : undefined),
    newId,
    steps: () => steps,
    currentSettings: unused,
  })
  for (const tool of [...tools, startTask]) registry.register(tool)
  // What a tool other than these does in a task, such as one that starts runs: it writes under the label it is given.
  registry.register({
    name: 'note',
    title: '记一笔',
    description: 'Adds a note.',
    effect: 'edit',
    input: z.object({}),
    source: 'builtin',
    does: [],
    async run(_args, ctx) {
      const outcome = ctx.session.bus.execute({
        command: 'node.create',
        args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '便签 1', text: '' } },
        actor: ctx.actor,
        ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
        ...(ctx.turnLabel === undefined ? {} : { turnLabel: ctx.turnLabel }),
      })
      return { text: outcome.ok ? 'noted' : outcome.message, ...(outcome.ok ? {} : { isError: true }) }
    },
  })
  registerReadTools(registry, {
    views,
    backends: () => info,
    library: { list: unused, hashing: unused, state: () => ({ models: [] }) },
    budget: () => null,
    spend: { spent: () => [] },
    thumbnailAt: unused,
  })
  const dispatcher = new Dispatcher({
    missing: async () => null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
    registry,
    session: () => session,
    grants,
    spend: { run: unused, quote: unused },
    error: (message) => expect.fail(message),
    newId,
  })
  const agent: CallerContext = {
    actor: 'agent:a' as Actor,
    turn: 'turn1',
    turnLabel: 'Agent：画一座灯塔',
    client: 'tab',
    signal: new AbortController().signal,
    progress: () => undefined,
  }
  const call = (name: string, args: unknown, caller: Partial<CallerContext> = {}, mode: AgentMode = 'auto') => {
    const once = () =>
      dispatcher.call(
        name,
        args,
        { ...agent, ...caller },
        { audience: caller.actor?.startsWith('external:') ? 'mcp' : 'builtin', tier: 'edit', mode },
      )
    return decided(session, once, answer === 'accept', asked)
  }
  const user = (command: string, args: unknown) => {
    const outcome = session.execute({ command, args }, undefined)
    if (!outcome.ok) throw new Error(outcome.message)
    return outcome.result as { id: string }
  }
  return { call, user, views, shown, asked, placed, runOn, tools, registry }
}

const doc = () => session.bus.document

/**
 * A canvas to tidy, made by the person: `a` feeds `b`, `c` lies loose, and frame `f` holds `d` and `e`. Looked at with
 * canvas_view on `page(2000)`, which shows all but the frame's pictures, they are p1 = `c`, p2 = `a` and p3 = `b`, top
 * to bottom, and f1, while `d` and `e` stay unread.
 */
function untidy(user: (command: string, args: unknown) => { id: string }): Record<string, string> {
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 8, height: 8 }]
  const at = (x: number, y: number) =>
    user('node.create', { type: IMAGE, position: { x, y }, params: { name: '图', recipe: null, results, current: 0, size: 260 } }).id
  const id = { a: at(0, 600), b: at(900, 1400), c: at(400, 300), d: at(2500, 400), e: at(2100, 100) }
  const f = user('node.create', { type: FRAME, position: { x: 2000, y: 0 }, params: { name: '组', w: 1400, h: 900, collapsed: false } })
  user('edge.connect', { from: { node: id.a, port: OUT }, to: { node: id.b, port: 'reference' } })
  return { ...id, f: f.id }
}
/** A page showing the canvas from its origin, `width` across. */
const page = (width: number): ClientView => ({ viewport: { x: 0, y: 0, width, height: 1800, zoom: 1 }, selection: [], focused: true })
const picture = (id: string) => readImage(doc().nodes[id])
const pictureIds = () => Object.values(doc().nodes).flatMap((n) => (n.type === IMAGE ? [n.id] : []))

describe('edit tools', () => {
  it.each([
    ['an explicit limit', { alternatives: ['雨中', '夜色'] }, 2],
    ['the same prompt', { alternatives: ['  LIGHT  HOUSE '] }, 3],
    ['a fixed seed', { alternatives: ['雨中'], seed: 0 }, 3],
    ['a multiplying count', { alternatives: ['雨中'], count: 2 }, 4],
    ['a video', { alternatives: ['雨中'], output: 'video' }, 3],
  ] as const)(
    'rejects alternatives with %s before asking to move the model or adding anything',
    async (_, { alternatives, ...fields }, remaining) => {
      const { call, placed, asked } = await setup()
      const result = await call(
        'create_pictures',
        { pictures: [{ prompt: 'light house', runsOn: 'fake@m-aaaaaaaaaa', ...fields }], alternatives },
        { limits: { pictures: { remaining, ordered: 0 } } },
      )
      expect(result.isError).toBe(true)
      expect([pictureIds(), placed, asked]).toEqual([[], [], []])
    },
  )

  it('uses a single location confirmation for all the prompts, without multiplying the person’s default count', async () => {
    const { call, asked, placed } = await setup()
    const result = await call('create_pictures', {
      pictures: [{ name: '海岸', prompt: '逆光', runsOn: 'fake@m-aaaaaaaaaa' }],
      alternatives: ['剪影', '俯瞰'],
    })
    expect(result.text).toContain('["p1","p2","p3"]')
    expect(asked).toHaveLength(1)
    expect(placed).toEqual([['m1', 'fake@m-aaaaaaaaaa']])
    const recipes = pictureIds().map((id) => picture(id)!.recipe!)
    expect(recipes.map((r) => [r.prompt, r.count])).toEqual([
      ['逆光', 1],
      ['剪影', 1],
      ['俯瞰', 1],
    ])
    expect(new Set(recipes.map((r) => r.seed)).size).toBe(3)
    expect(recipes.every((r) => Number.isInteger(r.seed))).toBe(true)
  })

  it('uses the permitted location when adding, varying and editing a picture with a platform default', async () => {
    const { call } = await setup('accept', false, undefined, computeCatalog())
    await call('create_pictures', { pictures: [{ prompt: '港口' }] })
    await call('create_pictures', { pictures: [{ prompt: '车站' }, { variantOf: 'p1' }] }, { compute: 'remote' })
    expect(pictureIds().map((id) => picture(id)?.recipe?.model)).toEqual(['cloud', 'remote', 'remote'])
    await call('edit_recipes', { items: ['p1'], prompt: { append: '，夜景' } }, { compute: 'owned' })
    expect(picture(pictureIds()[0]!)?.recipe).toMatchObject({ model: 'local', prompt: '港口，夜景' })
  })

  it('keeps local image defaults off new cloud videos, including variants of imported pictures', async () => {
    const available = computeCatalog()
    const local = available.models.find((m) => m.id === 'local')!
    const cloud = available.models.find((m) => m.id === 'cloud')!
    available.models = [
      { ...local, samplingDefaults: { cfg: 7, negative: 'blurry', pixels: 512 ** 2 } },
      { ...cloud, capabilities: ['text-to-video'] },
    ]
    const { call, user } = await setup('accept', false, undefined, available)
    const results = [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }]
    const params = { name: 'coast', recipe: null, results, current: 0, size: 260 }
    user('node.create', { type: IMAGE, position: { x: 0, y: 0 }, params })
    await call('find_items', { text: 'coast' })
    const video = { prompt: 'waves at dusk', output: 'video' }
    const pictures = [video, { ...video, runsOn: cloud.backend, negative: 'blurry' }, { ...video, variantOf: 'p1' }]
    await call('create_pictures', { pictures }, { compute: 'cloud' })
    expect(pictureIds().map((id) => picture(id)?.recipe)).toMatchObject([
      null,
      { model: cloud.id, negative: '', width: 1024, height: 1024 },
      { model: cloud.id, negative: 'blurry' },
      { model: cloud.id, negative: '' },
    ])
  })

  it('skips wordless workflows for a prompt but keeps a deliberate wordless choice', async () => {
    const available = computeCatalog()
    const worker = available.models.find((m) => m.id === 'remote')!
    available.models.unshift({ ...worker, id: 'grade', takes: [] })
    const { call } = await setup('accept', false, undefined, available)
    const remote = { compute: 'remote' as const }
    await call('create_pictures', { pictures: [{ prompt: '水彩灯塔' }] }, remote)
    const [id] = pictureIds()
    expect(picture(id!)?.recipe?.model).toBe('remote')
    const refused = await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'grade' }] }, remote)
    expect(refused.isError).toBe(true)
    expect(pictureIds()).toEqual([id])
    await call('edit_recipes', { items: ['p1'], model: 'grade', prompt: { set: '' } }, remote)
    expect(picture(id!)?.recipe).toMatchObject({ model: 'grade', prompt: '' })
    await call('edit_recipes', { items: ['p1'], prompt: { set: '黄昏灯塔' } }, remote)
    expect(picture(id!)?.recipe).toMatchObject({ model: 'remote', prompt: '黄昏灯塔' })
  })

  it('does not put a prompted card on a wordless workflow when no compute location was specified', async () => {
    const available = computeCatalog()
    available.models = [{ ...available.models[0]!, id: 'grade', takes: [] }]
    const { call } = await setup('accept', false, undefined, available)
    const result = await call('create_pictures', { pictures: [{ prompt: '海上的灯塔' }] })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('text-to-image') })
    expect(pictureIds()).toEqual([])
  })

  it('keeps the canvas intact when the only ready model is on a platform', async () => {
    const available = computeCatalog()
    available.models = available.models.filter((m) => m.backend === 'provider' || m.unfit)
    const { call } = await setup('accept', false, undefined, available)
    await call('create_pictures', { pictures: [{ prompt: '山路' }] })
    const before = doc()
    for (const [name, args] of [
      ['create_pictures', { pictures: [{ prompt: '车站' }] }],
      ['edit_recipes', { items: ['p1'], prompt: { set: '溪流' } }],
    ] as const) {
      expect(await call(name, args, { compute: 'owned' })).toMatchObject({
        isError: true,
        text: expect.stringContaining('prepare_compute'),
      })
      expect(doc()).toBe(before)
    }
  })

  it('requires an explicit allowed runsOn when the same model currently runs on a platform', async () => {
    const { call, placed } = await setup('accept', false, undefined, computeCatalog())
    const add = (runsOn?: string) =>
      call('create_pictures', { pictures: [{ prompt: '河谷', model: 'shared', runsOn }] }, { compute: 'local' })
    expect((await add()).isError).toBe(true)
    expect((await add('provider')).isError).toBe(true)
    expect(pictureIds()).toEqual([])
    expect((await add('desk')).text).toContain('shared runs on desk')
    const edit = await call('edit_recipes', { items: ['p1'], runsOn: 'provider' }, { compute: 'remote' })
    expect(edit.isError).toBe(true)
    expect(placed).toEqual([['shared', 'desk']])
  })

  it('undoes a turn of adding, changing, connecting and arranging pictures as one step named after the turn', async () => {
    const { call } = await setup()
    const results = [
      await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪', model: 'm1', width: 768 }] }),
      await call('edit_recipes', { items: ['p1'], prompt: { append: '，夜景' }, count: 2 }),
      await call('connect', { links: [{ from: 'p1', to: 'p2', role: 'init', strength: 0.4 }] }),
      await call('arrange', { items: ['p1', 'p2'], align: 'top', frame: '海边' }),
    ]
    expect(results.filter((r) => r.isError)).toEqual([])
    const [first, second] = pictureIds()
    expect(picture(first!)?.recipe).toMatchObject({ prompt: '灯塔，夜景', count: 2 })
    expect(picture(second!)?.recipe).toMatchObject({ width: 768, strength: 0.4 })
    expect(Object.values(doc().edges)).toEqual([expect.objectContaining({ to: { node: second, port: 'init' } })])
    expect(session.bus.undoTurn('turn1', { actor: 'user' })).toMatchObject({ ok: true, result: { label: 'Agent：画一座灯塔' } })
    expect(doc()).toEqual({ nodes: {}, edges: {} })
  })

  it("brings back on a server the agent's turn a person took back with that person's undo, and not with another's", async () => {
    const { call } = await setup('accept', true)
    expect(await call('create_pictures', { pictures: [{ prompt: '灯塔' }] }, { actor: 'agent:ann', account: 'ann' })).not.toMatchObject({
      isError: true,
    })
    const undo = (account: string) =>
      undoAsking({ bus: () => session.bus, ask: unused, ...session.stepAccount(account) }, `user:${account}`, undefined)
    undoTask(session, { actor: 'user:ann', account: 'ann', only: true }, { task: 'turn1' })
    expect([await undo('bob'), pictureIds()]).toMatchObject([{ ok: false }, []])
    expect(await undo('ann')).toMatchObject({ ok: true, result: { label: 'Agent：画一座灯塔', restored: true } })
    expect(pictureIds()).toHaveLength(1)
  })

  it('keeps where the model of a picture runs when told, and refuses a backend that does not offer it', async () => {
    const { call, placed } = await setup()
    const made = await call('create_pictures', { pictures: [{ prompt: '灯塔', runsOn: 'local' }] })
    expect(made.text).toContain('m1 runs on local from now on.')
    const refused = await call('edit_recipes', { items: ['p1'], runsOn: 'cloud' })
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Backend cloud does not offer m1') })
    expect(placed).toEqual([['m1', 'local']])
  })

  it.each([
    ['create_pictures', { pictures: [{ prompt: '灯塔', runsOn: 'fake@m-aaaaaaaaaa' }] }],
    ['edit_recipes', { items: ['p1'], runsOn: 'fake@m-aaaaaaaaaa' }],
  ])('asks the person before %s sends a model to a machine billed by the time', async (tool, args) => {
    const { call, asked, placed } = await setup('decline')
    await call('create_pictures', { pictures: [{ prompt: '海浪' }] })
    const refused = await call(tool, args)
    expect(refused.isError).toBe(true)
    expect(asked).toEqual([
      expect.objectContaining({
        lines: [
          expect.objectContaining({
            title: '将 M1 的运行位置设为 演示后端（机房）',
            facts: ['「演示后端（机房）」按时计费'],
            timeBilled: true,
          }),
        ],
      }),
    ])
    expect(placed).toEqual([])
  })

  it('places new pictures in the view of the page the agent acts for, clear of the pictures there', async () => {
    const { call, views } = await setup()
    views.report('tab', view(5000, 3000))
    views.report('other', view(0, 0))
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('create_pictures', { pictures: [{ prompt: '海浪' }] })
    const [a, b] = pictureIds().map((id) => doc().nodes[id]!.position)
    for (const p of [a!, b!]) expect(p.x >= 5000 && p.x + 260 <= 6600 && p.y >= 3000 && p.y + 260 <= 3900).toBe(true)
    expect(Math.abs(a!.x - b!.x) >= 260 || Math.abs(a!.y - b!.y) >= 260).toBe(true)
  })

  it('places a new picture, its card and control row and all, inside the part of the view nothing floats over', async () => {
    const { call, views } = await setup()
    // Right of it the inspector, below it the zoom pill and the Agent's line.
    const free = { x: 64, y: 56, width: 600, height: 700 }
    views.report('tab', { ...view(0, 0), free })
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const made = doc().nodes[pictureIds()[0]!]!
    const card = pictureFootprint(nodeRect(made, readImage(made)!))
    const inside = card.x >= free.x && card.y >= free.y && card.x + card.w <= free.x + free.width && card.y + card.h <= free.y + free.height
    expect(inside).toBe(true)
  })

  it('places a new picture clear of a text in the middle of the view, as the page places one', async () => {
    const { call, user, views } = await setup()
    views.report('tab', view(0, 0))
    const text = { x: 640, y: 370, w: 320, h: 160 }
    user('node.create', { type: TEXT, position: { x: text.x, y: text.y }, params: { name: '文本 1', text: '灯塔' } })
    await call('create_pictures', { pictures: [{ prompt: '海浪' }] })
    const [made] = pictureIds()
    const at = doc().nodes[made!]!.position
    expect(at.x + 320 <= text.x || at.x >= text.x + text.w || at.y + 240 <= text.y || at.y >= text.y + text.h).toBe(true)
  })

  const storm = { prompt: { set: '暴风雨' } }

  it('refuses to write over a prompt the person changed since the agent read it, and lets it go on by the words it gives', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [id] = pictureIds()
    user('image.setRecipe', { id, recipe: { prompt: '人改的灯塔' } })
    const refused = await call('edit_recipes', { items: ['p1'], ...storm })
    expect(refused).toMatchObject({ isError: true })
    expect(refused.text).toContain('用户刚改了这里：提示词')
    expect(refused.text).toContain('the person changed prompt of p1')
    expect(refused.text).toContain('prompt is now "人改的灯塔"')
    expect(picture(id!)?.recipe?.prompt).toBe('人改的灯塔')
    expect(await call('edit_recipes', { items: ['p1'], ...storm })).not.toHaveProperty('isError')
    expect(picture(id!)?.recipe?.prompt).toBe('暴风雨')
  })

  it('keeps a conflicting picture untouched even when selected again after a successful edit', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '港口' }] })
    const [first, second] = pictureIds()
    user('image.setRecipe', { id: first, recipe: { prompt: '人工改稿' } })
    const result = await call('edit_recipes', { items: ['p1', 'p2', 'p1'], ...storm })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('the person changed prompt of p1') })
    expect(result.text.match(/^p\d+:/gm)).toEqual(['p2:'])
    expect(picture(first!)?.recipe?.prompt).toBe('人工改稿')
    expect(picture(second!)?.recipe?.prompt).toBe('暴风雨')
  })

  it.each([
    ['append', { append: '，暖光' }, '灯塔，暖光', '港口，暖光'],
    ['replace', { replace: { find: '清晨', with: '雾中清晨' } }, '雾中清晨灯塔', '雾中清晨港口'],
  ] as const)('previews and applies %s once per picture in first selection order', async (operation, prompt, firstWords, secondWords) => {
    const { call, asked } = await setup()
    const prefix = operation === 'replace' ? '清晨' : ''
    await call('create_pictures', { pictures: [{ prompt: `${prefix}灯塔` }, { prompt: `${prefix}港口` }] })
    const [first, second] = pictureIds()
    const result = await call('edit_recipes', { items: ['p2', 'p2', 'p1', 'p2'], prompt }, {}, 'review')
    expect(asked[0]!.lines[0]!.changes).toMatchObject([
      { node: second, after: { text: secondWords } },
      { node: first, after: { text: firstWords } },
    ])
    expect(result.text.match(/^p\d+:/gm)).toEqual(['p2:', 'p1:'])
    expect(result.text).toContain(`prompt via ${operation}`)
    expect(pictureIds().map((id) => picture(id)?.recipe?.prompt)).toEqual([firstWords, secondWords])
  })

  it('writes a field nobody touched of a picture the person changed, without taking their change as read', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [id] = pictureIds()
    user('image.setRecipe', { id, recipe: { prompt: '人改的灯塔' } })
    expect(await call('edit_recipes', { items: ['p1'], seed: 7 })).not.toHaveProperty('isError')
    expect(picture(id!)?.recipe).toMatchObject({ prompt: '人改的灯塔', seed: 7 })
    expect((await call('edit_recipes', { items: ['p1'], ...storm })).text).toContain('用户刚改了这里：提示词')
  })

  it('still refuses to write over a prompt the person changed before the agent tidied the pictures', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const [id] = pictureIds()
    user('node.move', { moves: pictureIds().map((each) => ({ id: each, position: { x: 0, y: 0 } })) })
    for (const item of ['p1', 'p2']) await call('inspect_item', { item })
    user('image.setRecipe', { id, recipe: { prompt: '人改的灯塔' } })
    expect((await call('arrange', { items: ['p1', 'p2'], tidy: true })).text).toContain('tidied')
    expect((await call('edit_recipes', { items: ['p1'], ...storm })).text).toContain('用户刚改了这里：提示词')
    expect(picture(id!)?.recipe?.prompt).toBe('人改的灯塔')
  })

  it.each([
    ['where the person put them', 'arrange', { move: { x: 0, y: 0 } }, 'position'],
    ['what they wrote on them', 'edit_recipes', storm, 'prompt'],
  ] as const)('names every picture whose change stands in the way at once: %s', async (_, tool, change, field) => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    pictureIds().forEach((id, i) => {
      user('node.move', { moves: [{ id, position: { x: 3000 + i * 900, y: 70 } }] })
      user('image.setRecipe', { id, recipe: { prompt: `人改的${i}` } })
    })
    const refused = await call(tool, { items: ['p1', 'p2'], ...change })
    for (const p of ['p1', 'p2']) expect(refused.text).toContain(`the person changed ${field} of ${p}`)
    expect(await call(tool, { items: ['p1', 'p2'], ...change })).not.toHaveProperty('isError')
  })

  it.each([false, true])('keeps drafts left out of a long conflict reply protected (partial success: %s)', async (partial) => {
    const { call, user } = await setup()
    const drafts = Array.from({ length: 20 }, (_, i) => `${'雾'.repeat(1800)}结尾${i}`)
    await call('create_pictures', { pictures: [...drafts.map(() => ({ prompt: '清晨' })), { prompt: '港口' }] })
    const ids = pictureIds()
    drafts.forEach((prompt, i) => user('image.setRecipe', { id: ids[i], recipe: { prompt } }))
    const items = drafts.map((_, i) => `p${i + 1}`)
    if (partial) items.push('p21')
    const reply = await call('edit_recipes', { items, prompt: { append: '，暖光' } })
    expect(reply.isError).toBe(true)
    expect(picture(ids[20]!)?.recipe?.prompt).toBe(partial ? '港口，暖光' : '港口')
    expect(reply.text.includes('p21:')).toBe(partial)
    expect(reply.text.length).toBeLessThanOrEqual(MAX_TEXT)
    expect(reply.text).toContain('p20')
    expect(reply.text).toContain('inspect_item')
    expect(reply.text).not.toContain('结尾19')
    const retry = await call('edit_recipes', { items: ['p20'], ...storm })
    expect(picture(ids[19]!)?.recipe?.prompt).toBe(drafts[19])
    expect(retry.text).toContain('结尾19')
    expect((await call('edit_recipes', { items: ['p20'], ...storm })).isError).toBeUndefined()
  })

  it('keeps a newer inspection when a partial edit reports an earlier conflict late', async () => {
    const { call, user, runOn } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '海' }, { prompt: '山' }] })
    const [id, other] = pictureIds()
    user('image.setRecipe', { id, recipe: { prompt: '初稿' } })
    let inspected = ''
    runOn.mockImplementationOnce(async () => {
      user('image.setRecipe', { id, recipe: { prompt: '终稿' } })
      inspected = (await call('inspect_item', { item: 'p1' })).text
    })
    const late = await call('edit_recipes', { items: ['p1', 'p2'], prompt: { append: '，雨' }, runsOn: 'local' })
    expect(late.text).toContain('初稿')
    expect(picture(other!)?.recipe?.prompt).toBe('山，雨')
    expect(inspected).toContain('终稿')
    await call('edit_recipes', { items: ['p1'], prompt: { append: '，雪' } })
    expect(picture(id!)?.recipe?.prompt).toBe('终稿，雪')
  })

  it('asks for a fresh read instead of acknowledging a shortened address in a conflict', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '港口' }] })
    const [id] = pictureIds()
    const prompt = '调色参考 https://example.invalid/p?color=violet'
    user('image.setRecipe', { id, recipe: { prompt } })
    const edit = () => call('edit_recipes', { items: ['p1'], ...storm })
    const reply = await edit()
    expect(reply.text).not.toContain('violet')
    expect(reply.text).toContain('inspect_item')
    expect((await edit()).isError).toBe(true)
    expect(picture(id!)?.recipe?.prompt).toBe(prompt)
    await call('inspect_item', { item: 'p1' })
    expect((await edit()).isError).toBeUndefined()
  })

  it('aligns pictures though the person wrote on one that already is in its place', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const [first, second] = pictureIds()
    user('node.move', {
      moves: [
        { id: first, position: { x: 0, y: 0 } },
        { id: second, position: { x: 50, y: 900 } },
      ],
    })
    for (const item of ['p1', 'p2']) await call('inspect_item', { item })
    user('image.setRecipe', { id: first, recipe: { prompt: '人改的灯塔' } })
    expect(await call('arrange', { items: ['p1', 'p2'], align: 'left' })).not.toHaveProperty('isError')
    expect(doc().nodes[second!]!.position.x).toBe(0)
  })

  it('tidies a frame after the agent itself moved a picture in it', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    await call('arrange', { items: ['p1', 'p2'], frame: '海边' })
    const at = doc().nodes[pictureIds()[0]!]!.position
    await call('arrange', { items: ['p1'], move: { x: at.x + 5, y: at.y + 5 } })
    expect(await call('arrange', { items: ['f1'], tidy: true })).not.toHaveProperty('isError')
  })

  it('likes a result a run stored since the agent read the picture, unless the person has said what they think of it', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [id] = pictureIds()
    const asset = `${'a'.repeat(64)}.png`
    const results = [{ asset, width: 64, height: 64 }]
    session.bus.execute({ command: 'node.setParams', args: { id, params: { results, current: 0 } }, actor: 'system' })
    expect(await call('set_liked', { items: ['p1'], liked: true })).not.toHaveProperty('isError')
    user('image.like', { items: [{ id, index: 0 }], liked: false })
    expect((await call('set_liked', { items: ['p1'], liked: true })).text).toContain('用户刚改了这里：喜欢')
  })

  it('does not say what a prompt too long to give holds, which the agent then has to read', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    user('image.setRecipe', { id: pictureIds()[0], recipe: { prompt: '雾'.repeat(3000) } })
    for (let i = 0; i < 2; i++)
      expect((await call('edit_recipes', { items: ['p1'], ...storm })).text).toContain('read it with inspect_item')
    await call('inspect_item', { item: 'p1' })
    expect(await call('edit_recipes', { items: ['p1'], ...storm })).not.toHaveProperty('isError')
  })

  it.each([
    ['canvas_view', {}],
    ['find_items', { text: '旁白' }],
    ['inspect_item', { item: 'x1' }],
    ['inspect_item', { item: 'x1', textOffset: 0 }],
  ] as const)('does not mistake a partial %s read for seeing a new ending: %j', async (tool, args) => {
    const { call, user } = await setup()
    const before = '船进港。'.repeat(10000)
    await call('edit_texts', { texts: [{ create: before, name: '旁白' }] })
    const [id] = Object.keys(doc().nodes)
    const text = before + '钟声响了。'
    user('node.setParams', { id, params: { text } })
    const partial = await call(tool, args)
    expect(partial.text).not.toContain('钟声响了')
    expect(await call('edit_texts', { texts: [{ item: 'x1', name: '夜航' }] })).not.toHaveProperty('isError')
    const stale = await call('edit_texts', { texts: [{ item: 'x1', text: before + '旧结尾' }] })
    expect(stale).toMatchObject({ isError: true, text: expect.stringContaining('textOffset') })
    expect(doc().nodes[id!]!.params).toMatchObject({ name: '夜航', text })
  })

  it('keeps a changed prompt protected until inspection covers it without gaps', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [id] = pictureIds()
    const prompt = '海边'.repeat(19000) + '听见钟声'
    user('image.setRecipe', { id, recipe: { prompt, seed: 78 } })
    await call('find_items', { text: '海边' })
    expect((await call('edit_recipes', { items: ['p1'], seed: 1 })).text).toContain('seed is now 78')
    expect(picture(id!)?.recipe?.seed).toBe(78)
    const page = (textOffset: number, rev?: number) => call('inspect_item', { item: 'p1', textOffset, rev })
    const edit = () => call('edit_recipes', { items: ['p1'], ...storm })
    expect((await edit()).isError).toBe(true)
    const first = JSON.parse((await page(0)).text)
    expect((await page(first.nextOffset + 1, first.rev)).text).toContain('听见钟声')
    expect((await edit()).isError).toBe(true)
    expect(picture(id!)?.recipe?.prompt).toBe(prompt)
    await page(first.nextOffset, first.rev)
    expect(await edit()).not.toHaveProperty('isError')
    expect(picture(id!)?.recipe?.prompt).toBe('暴风雨')
  })

  it('does not acknowledge a changed prompt snippet through a picture that only shows its beginning', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '水彩', feeds: ['p1'] }] })
    const source = Object.values(doc().nodes).find((node) => node.type === TEXT)!
    const text = '海水'.repeat(1800) + '落日'
    user('node.setParams', { id: source.id, params: { text } })
    const list = await call('find_items', { text: '灯塔' })
    expect(list.text).not.toContain('落日')
    expect((await call('edit_texts', { texts: [{ item: 'x1', text: '夜' }] })).isError).toBe(true)
    expect(doc().nodes[source.id]?.params.text).toBe(text)
  })

  it('protects both drafts when words moved between them and only the combined prompt fits', async () => {
    const { call, user } = await setup()
    const subject = '桥'.repeat(130)
    await call('create_pictures', { pictures: [{ prompt: `${subject}，红伞` }] })
    await call('edit_texts', { texts: [{ create: '雨天', feeds: ['p1'] }] })
    const [id] = pictureIds()
    const source = Object.values(doc().nodes).find((node) => node.type === TEXT)!
    user('image.setRecipe', { id, recipe: { prompt: subject } })
    user('node.setParams', { id: source.id, params: { text: '红伞，雨天' } })
    const list = await call('find_items', { text: '桥' })
    expect(list.text).toContain(`${subject}，红伞，雨天`)
    expect(list.text).not.toContain('Own prompt')
    expect((await call('edit_texts', { texts: [{ item: 'x1', text: '夜' }] })).isError).toBe(true)
    expect((await call('edit_recipes', { items: ['p1'], ...storm })).isError).toBe(true)
    expect(doc().nodes[source.id]?.params.text).toBe('红伞，雨天')
    expect(picture(id!)?.recipe?.prompt).toBe(subject)
  })

  it('protects words moved from a template into the picture when the joined prompt stays the same', async () => {
    const { call, user } = await setup()
    const subject = '桥'.repeat(110)
    await call('create_pictures', { pictures: [{ prompt: subject }] })
    await call('edit_texts', { texts: [{ create: '红伞，{prompt}', feeds: ['p1'] }] })
    const source = Object.values(doc().nodes).find((node) => node.type === TEXT)!
    const [id] = pictureIds()
    const prompt = `红伞，${subject}`
    user('image.setRecipe', { id, recipe: { prompt } })
    user('node.setParams', { id: source.id, params: { text: '{prompt}' } })
    const list = await call('find_items', { model: 'm1' })
    expect(list.text).toContain(prompt)
    expect(list.text).not.toContain('Own prompt')
    expect((await call('edit_recipes', { items: ['p1'], ...storm })).isError).toBe(true)
    expect(picture(id!)?.recipe?.prompt).toBe(prompt)
  })

  it('shows that a snippet was emptied when its words were moved into the picture', async () => {
    const { call, user } = await setup()
    const subject = '桥'.repeat(130)
    await call('create_pictures', { pictures: [{ prompt: subject }] })
    await call('edit_texts', { texts: [{ create: '红伞，雨天', feeds: ['p1'] }] })
    const source = Object.values(doc().nodes).find((node) => node.type === TEXT)!
    user('image.setRecipe', { id: pictureIds()[0], recipe: { prompt: `${subject}，红伞，雨天` } })
    user('node.setParams', { id: source.id, params: { text: '' } })
    const list = await call('find_items', { text: '桥' })
    expect(list.text).toContain(`${subject}，红伞，雨天`)
    expect(list.text).toContain('empty snippet')
    expect(await call('edit_texts', { texts: [{ item: 'x1', text: '夜' }] })).not.toHaveProperty('isError')
  })

  it.each(['油画', ''])('allows editing a fully displayed snippet after the person sets it to "%s"', async (text) => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '水彩', feeds: ['p1'] }] })
    const source = Object.values(doc().nodes).find((node) => node.type === TEXT)!
    user('node.setParams', { id: source.id, params: { text } })
    await call('find_items', { text: '灯塔' })
    expect(await call('edit_texts', { texts: [{ item: 'x1', text: '夜' }] })).not.toHaveProperty('isError')
    expect(doc().nodes[source.id]?.params.text).toBe('夜')
  })

  it('keeps the LoRAs of a recipe whose description alone changes, though the backend no longer offers them', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [first] = pictureIds()
    user('image.setRecipe', { id: first, recipe: { loras: [{ id: 'ink', strength: 1 }] } })
    await call('inspect_item', { item: 'p1' })
    await call('edit_recipes', { items: ['p1'], prompt: { set: '夜里的灯塔' } })
    expect(picture(first!)?.recipe).toMatchObject({ prompt: '夜里的灯塔', loras: [{ id: 'ink', strength: 1 }] })
  })

  it('uses the selected backend’s sampling defaults only for new pictures, keeping overrides on edits and variants', async () => {
    const available = computeCatalog()
    const desk = available.backends.find((b) => b.id === 'desk')!
    desk.offers = { ...offers, samplers: ['euler', 'heun'], schedulers: ['normal', 'karras'] }
    const model = available.models.find((m) => m.id === 'shared' && m.backend === desk.id)!
    model.samplingDefaults = { steps: 14, cfg: 6.5 }
    const { call } = await setup('accept', false, undefined, available)
    const target = { model: 'shared', runsOn: desk.id }
    const custom = { steps: 23, cfg: 0, sampler: 'heun', scheduler: 'karras' }
    const added = await call('create_pictures', {
      pictures: [
        { prompt: '港口', model: 'shared' },
        { prompt: '山路', ...target, ...custom },
      ],
    })
    expect(added.text).toContain('steps 14, cfg 6.5')
    const [first, second] = pictureIds()
    expect(picture(first!)?.recipe).toMatchObject(model.samplingDefaults)
    expect(picture(second!)?.recipe).toMatchObject(custom)
    const edit = await call('edit_recipes', { items: ['p1'], ...target, ...custom })
    expect(edit.text).toContain('steps 23, cfg 0')
    await call('edit_recipes', { items: ['p1'], runsOn: desk.id, prompt: { set: '雪山' } })
    await call('create_pictures', { pictures: [{ variantOf: 'p1', runsOn: desk.id, cfg: 4.5 }] })
    expect(picture(first!)?.recipe).toMatchObject({ prompt: '雪山', ...custom })
    expect(picture(pictureIds()[2]!)?.recipe).toMatchObject({ ...custom, cfg: 4.5 })
  })

  it.each([{ steps: 1 }, { steps: 10 }, { cfg: 6 }, { sampler: 'euler' }, { scheduler: 'moss' }])(
    'refuses an unsupported workflow setting %j on create and edit without changing the picture',
    async (patch) => {
      const workflow: Offering = {
        ...offers,
        capabilities: ['text-to-image'],
        models: [{ id: 'flow', name: 'Flow', tiers: [], takes: ['prompt', 'steps'], limits: { steps: { min: 2, max: 8 } } }],
      }
      const { call } = await setup('accept', false, undefined, workflow)
      await call('create_pictures', { pictures: [{ prompt: '天空', steps: 5 }] })
      const [id] = pictureIds()
      expect(picture(id!)?.recipe?.steps).toBe(5)
      const before = doc()
      const refused = { isError: true, text: expect.stringContaining(Object.keys(patch)[0]!) }
      expect(await call('create_pictures', { pictures: [{ prompt: '灯塔', ...patch }] })).toMatchObject(refused)
      expect(await call('edit_recipes', { items: ['p1'], ...patch })).toMatchObject(refused)
      expect(doc()).toBe(before)
    },
  )

  it.each([{ sampler: 'not-listed' }, { scheduler: 'not-listed' }, { steps: 1.5 }, { cfg: 31 }])(
    'does not substitute another value for an invalid sampling choice %j',
    async (patch) => {
      const { call } = await setup()
      expect(await call('create_pictures', { pictures: [{ prompt: '天空', ...patch }] })).toMatchObject({ isError: true })
      expect(pictureIds()).toEqual([])
    },
  )

  it('fits only the video length and reports it even when the nearest length is already set', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'fake-video', output: 'video', duration: 2 }] })
    const [id] = pictureIds()
    user('image.setRecipe', { id, recipe: { loras: [{ id: 'ink', strength: 1 }] } })
    await call('inspect_item', { item: 'p1' })
    const before = picture(id!)!.recipe!
    expect(before.duration).toBe(2)
    const change = { items: ['p1'], duration: 6 }
    expect((await call('edit_recipes', change)).text).toContain('4 s')
    expect(picture(id!)?.recipe).toEqual({ ...before, duration: 4 })
    expect((await call('edit_recipes', change)).text).toContain('already at 4 s')
  })

  it('previews and sets the length offered by the backend chosen in the same edit', async () => {
    const { call, asked, placed } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'fake-video', output: 'video', duration: 2 }] })
    const set = await call('edit_recipes', { items: ['p1'], runsOn: 'cloud', duration: 6 }, {}, 'review')
    expect(asked[0]!.lines[0]!.changes).toMatchObject([{ field: 'recipe.duration', before: { value: 2 }, after: { value: 6 } }])
    expect(picture(pictureIds()[0]!)?.recipe?.duration).toBe(6)
    expect(set.text).toContain('6 s')
    expect(placed).toEqual([['fake-video', 'cloud']])
  })

  it('uses one backend per model for the whole batch, even for earlier cards that left it out', async () => {
    const { call, placed } = await setup()
    const clip = { prompt: '灯塔', model: 'fake-video', output: 'video', duration: 2 }
    const cloud = { ...clip, runsOn: 'cloud', duration: 8 }
    const conflict = await call('create_pictures', { pictures: [{ ...clip, runsOn: 'local' }, cloud] })
    expect(conflict).toMatchObject({ isError: true, text: expect.stringContaining('choose one runsOn for fake-video') })
    expect(pictureIds()).toEqual([])
    expect(placed).toEqual([])
    const made = await call('create_pictures', { pictures: [clip, cloud] })
    expect(pictureIds().map((id) => picture(id)?.recipe?.duration)).toEqual([6, 8])
    expect(made.text).toContain('6 s')
    expect(placed).toEqual([['fake-video', 'cloud']])
  })

  it('does not promise or change a length the video model does not take', async () => {
    const { call } = await setup()
    const fixed = { prompt: '灯塔', model: 'fixed', output: 'video' }
    const made = await call('create_pictures', { pictures: [fixed] })
    expect(made.text).toContain('fixed, 1024×1024, 1 per run')
    const before = doc()
    const refused = { isError: true, text: expect.stringContaining('does not take a duration') }
    expect(await call('create_pictures', { pictures: [{ ...fixed, duration: 2 }] })).toMatchObject(refused)
    expect(await call('edit_recipes', { items: ['p1'], duration: 2 })).toMatchObject(refused)
    expect(doc()).toBe(before)
  })

  it('protects a prompt the person changed while the inspection only showed a replacement text', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [id] = pictureIds()
    await call('edit_texts', { texts: [{ create: '晴天', feeds: ['p1'] }] })
    const join = (mode: string) => call('connect', { links: [{ from: 'x1', to: 'p1', role: 'prompt', join: mode }] })
    await join('replace')
    const prompt = '人工改稿'.repeat(700)
    user('image.setRecipe', { id, recipe: { prompt } })
    expect((await call('inspect_item', { item: 'p1' })).text).not.toContain(prompt)
    expect(await join('after')).not.toHaveProperty('isError')
    expect((await call('edit_recipes', { items: ['p1'], ...storm })).isError).toBe(true)
    expect(picture(id!)?.recipe?.prompt).toBe(prompt)
    expect((await call('inspect_item', { item: 'p1' })).text).toContain(prompt)
    expect(await call('edit_recipes', { items: ['p1'], ...storm })).not.toHaveProperty('isError')
  })

  it('refuses to change the prompt of a picture whose text replaces it, as the picture is drawn from the text', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [first] = pictureIds()
    const text = user('node.create', { type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雪中灯塔' } }).id
    user('edge.connect', { from: { node: text, port: TEXT_OUT }, to: { node: first, port: PROMPT } })
    await call('inspect_item', { item: 'p1' })
    const result = await call('edit_recipes', { items: ['p1'], prompt: { set: '夜里的灯塔' } })
    expect([result.isError, result.text.includes('文本 1'), picture(first!)?.recipe?.prompt]).toEqual([true, true, '灯塔'])
    expect(result.text).toContain('edit_texts {"texts":[{"item":"x1","text":"…"}]}')
    // The call the refusal suggests goes through: reading the picture read the text its prompt comes from.
    expect(await call('edit_texts', { texts: [{ item: 'x1', text: '夜里的灯塔' }] })).toEqual({
      text: 'x1: set text.\nPrompt links now: x1 → p1.',
    })
    expect(runRecipe(doc(), first!, picture(first!)!.recipe!).prompt).toBe('夜里的灯塔')
  })

  it('adds a text whose words go after pictures’ own prompts by lines into their prompt ports, undone with the turn', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const added = await call('edit_texts', { texts: [{ create: '雪中', feeds: ['p1', 'p2'] }] })
    expect(added.text).toBe('Added x1 "提示词片段 1", after the prompt of p1, p2.')
    const [text] = Object.values(doc().nodes).filter((n) => n.type === TEXT)
    expect(Object.values(doc().edges).map((e) => [e.from, e.to.port])).toEqual([
      [{ node: text!.id, port: TEXT_OUT }, PROMPT],
      [{ node: text!.id, port: TEXT_OUT }, PROMPT],
    ])
    expect(pictureIds().map((id) => runRecipe(doc(), id, picture(id)!.recipe!).prompt)).toEqual(['灯塔，雪中', '海浪，雪中'])
    expect(session.bus.undoTurn('turn1', { actor: 'user' })).toMatchObject({ ok: true })
    expect(doc()).toEqual({ nodes: {}, edges: {} })
  })

  it.each<[string, object]>([
    ['a picture list on a shared edit', { texts: [{ item: 'x1', text: '暖色调', feeds: ['p1'] }] }],
    ['a picture list outside the edit', { texts: [{ item: 'x1', text: '暖色调' }], feeds: ['p1'] }],
    ['a creation naming an existing text', { texts: [{ item: 'x1', create: '暖色调', feeds: ['p1'] }] }],
    [
      'a scoped edit after a rename',
      {
        texts: [
          { item: 'x1', name: '夜景' },
          { item: 'x1', text: '暖色调', feeds: ['p1'] },
        ],
      },
    ],
  ])('rejects %s before asking or changing the shared style', async (_, args) => {
    const { call, asked } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '港口' }] })
    await call('edit_texts', { texts: [{ create: '冷色调', feeds: ['p1', 'p2'] }] })
    const before = doc()
    expect(await call('edit_texts', args, {}, 'review')).toMatchObject({ isError: true, text: expect.stringContaining('{create, feeds}') })
    expect(asked).toEqual([])
    expect(doc()).toEqual(before)
  })

  it('does not create a text or replace a line when the new text also has an update body', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '冷色调', feeds: ['p1'] }] })
    const before = doc()
    const result = await call('edit_texts', { texts: [{ create: '暖色调', text: '雪天', feeds: ['p1'] }] })
    expect(result.isError).toBe(true)
    expect(doc()).toEqual(before)
  })

  it('changes the own words of a picture a text adds to, which the text’s words still join', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '水彩', feeds: ['p1'] }] })
    await call('edit_recipes', { items: ['p1'], prompt: { set: '雪中灯塔' } })
    const [first] = pictureIds()
    expect(runRecipe(doc(), first!, picture(first!)!.recipe!).prompt).toBe('雪中灯塔，水彩')
  })

  it.each<[string, object, RegExp]>([
    ['set and append', { set: '夜景', append: '，暖光' }, /exactly one/],
    ['clearing and replacing', { set: '', replace: { find: '清晨', with: '黄昏' } }, /exactly one/],
    ['replacing and appending', { replace: { find: '清晨', with: '黄昏' }, append: '，暖光' }, /exactly one/],
    ['an extra option on replace', { replace: { find: '清晨', with: '黄昏' }, only: 1 }, /only/],
    ['a limit on replacements', { replace: { find: '清晨', with: '黄昏', limit: 1 } }, /every literal match/],
  ])('rejects %s before asking or changing any selected recipe', async (_, prompt, reason) => {
    const { call, asked } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '清晨的灯塔，清晨的薄雾' }, { prompt: '清晨的港口' }] })
    const before = doc()
    const result = await call('edit_recipes', { items: ['p1', 'p2'], prompt, seed: 123 }, {}, 'review')
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(reason) })
    expect(asked).toEqual([])
    expect(doc()).toBe(before)
  })

  it('reports which prompt edit ran while keeping each selected subject distinct', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '清晨的灯塔' }, { prompt: '清晨的港口' }] })
    const items = ['p1', 'p2']
    const replaced = await call('edit_recipes', { items, prompt: { replace: { find: '清晨', with: '黄昏' } } })
    const appended = await call('edit_recipes', { items, prompt: { append: '，暖光' } })
    expect(replaced.text).toContain('prompt via replace')
    expect(appended.text).toContain('prompt via append')
    expect(pictureIds().map((id) => picture(id)?.recipe?.prompt)).toEqual(['黄昏的灯塔，暖光', '黄昏的港口，暖光'])
  })

  it.each([
    ['plain words', '油画', '雪中灯塔，油画，油画'],
    ['words with $$ and $&', '$$ $&', '雪中灯塔，$$ $&，$$ $&'],
  ])('replaces a phrase everywhere in a picture’s own prompt with %s, as written', async (_, words, prompt) => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '雪中灯塔，水彩，水彩' }] })
    await call('edit_recipes', { items: ['p1'], prompt: { replace: { find: '水彩', with: words } } })
    expect(picture(pictureIds()[0]!)?.recipe?.prompt).toBe(prompt)
  })

  it('refuses to replace a phrase in the words a text joins to a picture’s prompt, naming the text to change instead', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '水彩，柔和的光', feeds: ['p1'] }] })
    const result = await call('edit_recipes', { items: ['p1'], prompt: { replace: { find: '水彩', with: '油画' } } })
    expect([result.isError, result.text]).toEqual([
      true,
      '"水彩" is not in the own prompt of p1 but in the words the text x1 「提示词片段 1」 joins to it, which edit_recipes cannot change. ' +
        'To change them in every picture x1 feeds, call edit_texts {"texts":[{"item":"x1","text":"…"}]}.',
    ])
  })

  it('replaces a phrase in a picture’s own prompt that the words a text joins to it hold too, naming the text to change them in', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔，水彩' }] })
    await call('edit_texts', { texts: [{ create: '水彩，柔和的光', feeds: ['p1'] }] })
    const result = await call('edit_recipes', { items: ['p1'], prompt: { replace: { find: '水彩', with: '油画' } } })
    expect(picture(pictureIds()[0]!)?.recipe?.prompt).toBe('灯塔，油画')
    expect(result.text).toContain(
      ' "水彩" is in the words the text x1 「提示词片段 1」 joins to it too, which edit_recipes left as they are: ' +
        'to change them in every picture x1 feeds, call edit_texts {"texts":[{"item":"x1","text":"…"}]}.',
    )
  })

  it('puts the words of a text before a picture’s own by connect’s join', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '水彩', feeds: ['p1'] }] })
    const joined = await call('connect', { links: [{ from: 'x1', to: 'p1', role: 'prompt', join: 'before' }] })
    const [first] = pictureIds()
    expect([joined.text, runRecipe(doc(), first!, picture(first!)!.recipe!).prompt]).toEqual([
      'x1 feeds p1 as prompt, before its own.',
      '水彩，灯塔',
    ])
  })

  it.each(['before', 'after', 'replace'])('reports template placement separately from the saved %s join', async (join) => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const added = await call('edit_texts', { texts: [{ create: '胶片，{prompt}，冷色调', feeds: ['p1'] }] })
    expect(added.text).toContain('the prompt of p1 at each {prompt} (ignoring saved join: after)')
    const joined = await call('connect', { links: [{ from: 'x1', to: 'p1', role: 'prompt', join }] })
    const placement = `at each {prompt} (ignoring saved join: ${join})`
    expect(joined.text).toContain(placement)
    const found = await call('find_items', { text: '胶片，灯塔，冷色调' })
    expect(found.text).toContain(`${placement}: 胶片，灯塔，冷色调`)
    const inspected = await call('inspect_item', { item: 'p1' })
    expect(inspected.text).toContain(placement)
    expect(inspected.text).toContain('Own prompt (edit_recipes): "灯塔"')
    expect(inspected.text).toContain('Inputs: prompt from x1.')
  })

  it('puts a text it adds left of the picture it feeds, its middle level with the picture’s by its own height', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const words = '雪中灯塔\n'.repeat(20)
    await call('edit_texts', { texts: [{ create: words, feeds: ['p1'] }] })
    const [first] = pictureIds()
    const [text] = Object.values(doc().nodes).filter((n) => n.type === TEXT)
    const [p, t] = [nodeRect(doc().nodes[first!]!, picture(first!)!), cardRect(text!)]
    expect([t.x + t.w + 120, t.y + t.h / 2, t.h]).toEqual([p.x, p.y + p.h / 2, textBox(words).h])
  })

  it('leaves room for successive texts feeding one picture to grow clear of a note and each other', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const id = pictureIds()[0]!
    const p = nodeRect(doc().nodes[id]!, picture(id)!)
    const position = { x: p.x - 440, y: p.y + p.h / 2 }
    const note = user('node.create', { type: NOTE, position, params: { name: '机位', text: '潮位：3米' } }).id
    await call('edit_texts', {
      texts: [
        { create: '铅笔素描', feeds: ['p1'] },
        { create: '透明水彩', feeds: ['p1'] },
      ],
    })
    expect(doc().nodes[note]?.position).toEqual(position)
    expect(runRecipe(doc(), id, picture(id)!.recipe!).prompt).toBe('灯塔，透明水彩')
    const rooms = cardRects(doc()).map(pictureFootprint)
    expect(rooms).toHaveLength(4)
    expect(rooms.some((a, i) => rooms.some((b, j) => j > i && intersects(a, b)))).toBe(false)
  })

  it('changes the words and name of a text, which the pictures it feeds are then drawn from', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '雪中灯塔', feeds: ['p1'] }] })
    const changed = await call('edit_texts', { texts: [{ item: 'x1', text: '雾中灯塔', name: '天气' }] })
    expect(changed.text).toBe('x1: set text, name.\nPrompt links now: x1 → p1.')
    const [text] = Object.values(doc().nodes).filter((n) => n.type === TEXT)
    const [first] = pictureIds()
    expect([readText(text), runRecipe(doc(), first!, picture(first!)!.recipe!).prompt]).toEqual([
      { name: '天气', text: '雾中灯塔' },
      '灯塔，雾中灯塔',
    ])
  })

  it('names a known text handle when its fields cannot be read', async () => {
    const document: ProjectDocument = {
      nodes: { broken: { id: 'broken', type: TEXT, position: { x: 0, y: 0 }, params: { name: '损坏的片段', text: 3 } } },
      edges: {},
    }
    const { tools } = await setup('accept', false, document)
    const editTexts = tools.find((tool) => tool.name === 'edit_texts')!
    const handles = new Handles()
    handles.of('x', 'broken')
    handles.saw(['broken'], session.bus)
    const context: ToolContext = {
      actor: 'agent:a',
      signal: new AbortController().signal,
      progress: () => undefined,
      session,
      handles,
      mode: 'auto',
      stands: unused,
      grant: unused,
      missing: unused,
      spend: unused,
      plan: unused,
      outside: unused,
      startTask: unused,
      finishTask: unused,
    }
    await expect(editTexts.run({ texts: [{ item: 'broken', text: '雾中灯塔' }] }, context)).rejects.toMatchObject({
      message: 'x1 is a text card whose fields cannot be read.',
    })
  })

  it.each([
    ['feeds a text into a picture as its description', [{ from: 'x1', to: 'p1', role: 'prompt' }], false, [PROMPT]],
    ['takes a text away from a picture', [{ from: 'x1', to: 'p2', disconnect: true }], false, []],
    ['refuses a text in a role for pictures', [{ from: 'x1', to: 'p1', role: 'reference' }], true, []],
  ])('connect %s', async (_, links, refused, ports) => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    await call('edit_texts', { texts: [{ create: '雪中灯塔', feeds: ['p2'] }] })
    const result = await call('connect', { links })
    expect(result.isError === true).toBe(refused)
    const [first] = pictureIds()
    expect(Object.values(doc().edges).flatMap((e) => (e.to.node === first ? [e.to.port] : []))).toEqual(ports)
    expect(Object.values(doc().edges).some((e) => e.to.node !== first)).toBe(!('disconnect' in links[0]!))
  })

  it.each<[string, object, RegExp]>([
    [
      'a role on a late disconnect',
      {
        links: [
          { from: 'x1', to: 'p2', disconnect: true },
          { from: 'x1', to: 'p1', role: 'prompt', disconnect: true },
        ],
      },
      /disconnect:true.*links\[1\]/s,
    ],
    ['a join on a disconnect', { links: [{ from: 'x2', to: 'p1', disconnect: true, join: 'before' }] }, /join/],
    ['a misplaced disconnect', { links: [{ from: 'x1', to: 'p1', role: 'prompt' }], disconnect: true }, /disconnect/],
  ])('rejects %s before asking or changing any lines', async (_, args, reason) => {
    const { call, asked } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '港口' }] })
    await call('edit_texts', {
      texts: [
        { create: '冷色调', feeds: ['p1', 'p2'] },
        { create: '暖色调', feeds: ['p1'] },
      ],
    })
    const before = doc()
    expect(await call('connect', args, {}, 'review')).toMatchObject({ isError: true, text: expect.stringMatching(reason) })
    expect(asked).toEqual([])
    expect(doc()).toEqual(before)
  })

  it('lets the agent place and revise lettering without baking coordinates into the picture description', async () => {
    const { call } = await setup()
    const title = { label: 'text', caption: '白色标题', text: '海上', bbox: [0.1, 0.2, 0.9, 0.4] }
    await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'layout', regions: [title] }] })
    const [first] = pictureIds()
    const region = () => picture(first!)?.recipe?.creation?.regions
    expect(region()).toEqual([title])
    const moved = { ...title, bbox: [0.1, 0.6, 0.9, 0.9] }
    await call('edit_recipes', { items: ['p1'], regions: [moved] })
    const refused = await call('edit_recipes', { items: ['p1'], model: 'plain', regions: [title] })
    expect([refused.isError, picture(first!)?.recipe?.prompt, region()]).toEqual([true, '灯塔', [moved]])
    await call('edit_recipes', { items: ['p1'], regions: [] })
    expect(region()).toBeUndefined()
  })

  it('keeps a palette on the lettering it belongs to and rejects it on a plain layout model', async () => {
    const { call } = await setup()
    const title = { label: 'text', caption: '粗体', text: '海上', bbox: [0.1, 0.2, 0.9, 0.4], palette: ['#AB1052'] }
    await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'poster', regions: [title] }] })
    const [id] = pictureIds()
    const refused = await call('edit_recipes', { items: ['p1'], model: 'layout', regions: [title] })
    expect(refused.isError).toBe(true)
    expect(picture(id!)?.recipe).toMatchObject({ model: 'poster', creation: { regions: [title] } })
  })

  it('keeps inactive designs across model changes, revises one field at a time and clears even unsupported intent', async () => {
    const { call, asked } = await setup()
    const style = { medium: '水彩', palette: ['#FFEEDD'] }
    const box = { label: 'object', caption: '船', bbox: [0, 0.5, 0.7, 0.9] }
    const design = { style, transparent: true, regions: [box, { ...box, caption: '备用', hidden: true }] }
    await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'poster', ...design }] })
    const [id] = pictureIds()
    expect(picture(id!)?.recipe?.creation).toEqual(design)
    const active = (await call('inspect_item', { item: 'p1' })).text.split('\n').find((l) => l.startsWith('Active creative'))
    expect(active).toContain('水彩')
    expect(active).not.toContain('备用')
    await call('create_pictures', { pictures: [{ variantOf: 'p1', transparent: false, style: null, regions: [] }] })
    expect(picture(pictureIds()[1]!)?.recipe?.creation).toBeUndefined()
    const changed = await call('edit_recipes', { items: ['p1'], model: 'plain' })
    expect(changed.text).toContain('inactive')
    expect(picture(id!)?.recipe?.creation).toEqual(design)
    const saved = await call('inspect_item', { item: 'p1' })
    expect(saved.text).toContain('Saved but inactive')
    expect(saved.text).not.toContain('Active creative settings')
    const denied = await call('edit_recipes', { items: ['p1'], style: { medium: '油画' } })
    expect(denied.isError).toBe(true)
    expect(picture(id!)?.recipe?.creation?.style).toEqual(style)
    await call('edit_recipes', { items: ['p1'], transparent: false, regions: null })
    expect(picture(id!)?.recipe?.creation).toEqual({ style })
    await call('edit_recipes', { items: ['p1'], model: 'poster', style: { lighting: '逆光' } }, {}, 'review')
    expect(asked[0]?.lines[0]?.gives).toContainEqual({ title: '光照', value: '逆光' })
    expect(picture(id!)?.recipe?.creation).toEqual({ style: { lighting: '逆光' } })
    await call('edit_recipes', { items: ['p1'], style: null })
    expect(picture(id!)?.recipe?.creation).toBeUndefined()
  })

  it('checks background and layout against the actual reference of a new card, its variants and edits', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '海岸' }] })
    const [first] = pictureIds()
    user('node.setParams', { id: first, params: { results: [{ asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }] } })
    await call('inspect_item', { item: 'p1' })
    const ref = { model: 'poster', prompt: '船', inputs: [{ role: 'reference', from: 'p1' }] }
    const before = doc()
    for (const invalid of [{ snapback: 'on' }, { style: { lighting: '晴' } }, { inputs: [], snapback: 'off' }]) {
      expect(await call('create_pictures', { pictures: [{ ...ref, ...invalid }] })).toMatchObject({ isError: true })
      expect(doc()).toBe(before)
    }
    await call('create_pictures', { pictures: [{ ...ref, width: 512, height: 512, snapback: 'on' }] })
    const second = pictureIds()[1]!
    expect(picture(second)?.recipe?.creation).toEqual({ snapback: 'on' })
    expect(await call('create_pictures', { pictures: [{ variantOf: 'p2', style: { medium: '水彩' } }] })).toMatchObject({ isError: true })
    expect(await call('edit_recipes', { items: ['p2'], width: 1024, snapback: 'on' })).toMatchObject({ isError: true })
    await call('edit_recipes', { items: ['p2'], width: 1024, snapback: 'off' })
    expect(picture(second)?.recipe?.creation).toEqual({ snapback: 'off' })
    await call('edit_recipes', { items: ['p2'], snapback: null })
    expect(picture(second)?.recipe?.creation).toBeUndefined()
  })

  it('keeps motion separate from the authored prompt and shows its real timing to the agent and reviewer', async () => {
    const { call, asked } = await setup()
    const points = [
      { x: 0, y: 0, t: 0 },
      { x: 0.3, y: 0.4, t: 0.5 },
      { x: 1, y: 0.4, t: 1 },
    ]
    await call('create_pictures', {
      pictures: [{ prompt: '追逐', model: 'clip', output: 'video', duration: 4, motion: { subject: '船', points } }],
    })
    const [id] = pictureIds()
    const edit = { items: ['p1'], motion: { subject: '海鸥', points } }
    await call('edit_recipes', edit, {}, 'review')
    expect(asked[0]?.lines[0]?.gives).toEqual(
      expect.arrayContaining([
        { title: '运动主体', value: '海鸥' },
        { title: '运动路径', value: '3 个时间点' },
      ]),
    )
    expect(picture(id!)?.recipe).toMatchObject({ prompt: '追逐', creation: { motion: edit.motion } })
    const shown = (await call('inspect_item', { item: 'p1' })).text
    expect(shown).toContain('not exact tracking')
    expect(shown).toContain('海鸥')
    expect(shown).toContain('2–4 秒')
    await call('edit_recipes', { items: ['p1'], motion: null })
    expect((await call('inspect_item', { item: 'p1' })).text).not.toContain('运动提示：')
  })

  it('checks creative options against the backend selected for the whole batch, not the first model with that id', async () => {
    const { call, placed } = await setup()
    const motion = {
      subject: '海鸥',
      points: [
        { x: 0, y: 0, t: 0 },
        { x: 1, y: 1, t: 1 },
      ],
    }
    const clip = { prompt: '海', model: 'fake-video', output: 'video' }
    await call('create_pictures', {
      pictures: [
        { ...clip, motion },
        { ...clip, runsOn: 'cloud' },
      ],
    })
    expect(picture(pictureIds()[0]!)?.recipe?.creation?.motion).toEqual(motion)
    const before = doc()
    expect(await call('edit_recipes', { items: ['p1'], runsOn: 'local', motion })).toMatchObject({ isError: true })
    expect(doc()).toBe(before)
    expect(placed).toEqual([['fake-video', 'cloud']])
  })

  it('rejects malformed, over-limit and inactive explicit directions before changing a picture', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '船', model: 'poster' }] })
    const before = doc()
    const points = [
      { x: 0, y: 0, t: 0 },
      { x: 1, y: 1, t: 1 },
    ]
    for (const change of [
      { regions: [{ label: 'text', caption: '标题', bbox: [0, 0, 1, 1] }] },
      { regions: [{ label: 'object', caption: '船', bbox: [0, 0, 1, 1], palette: ['#FFEEDD', '#ABC123'] }] },
      { style: { palette: ['#FFEEDD', '#ABC123', '#FFFFFF'] } },
      { style: { medium: '   ' } },
      { style: { file: '/tmp/anything' } },
      { style: { palette: ['red'] } },
      { model: 'plain', transparent: true },
      { motion: { subject: '船', points } },
      { model: 'clip', output: 'video', motion: { subject: '船', points: [points[0], points[0], points[1]] } },
      { model: 'clip', output: 'video', motion: { subject: '  ', points } },
    ]) {
      expect(await call('edit_recipes', { items: ['p1'], ...change })).toMatchObject({ isError: true })
      expect(doc()).toBe(before)
    }
  })

  it('the agent can set a model field', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'flow' }] })
    const shown = await call('inspect_item', { item: 'p1' })
    const set = await call('edit_recipes', { items: ['p1'], fields: { '7.length': 6 } })
    const [first] = pictureIds()
    expect({ shown: shown.text, error: set.isError ?? false, recipe: picture(first!)?.recipe }).toMatchObject({
      shown: expect.stringContaining('7.length 「时长」 an integer from 1 up to 10'),
      error: false,
      recipe: {
        plugins: { 'acme.flow': { '7.length': 6 } },
        modelFields: { 'acme.flow': { '7.length': { model: 'flow', title: '时长' } } },
      },
    })
  })

  it('refuses a model field value its field does not take, naming the field', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔', model: 'flow' }] })
    const refused = await call('edit_recipes', { items: ['p1'], fields: { '7.length': 20 } })
    const [first] = pictureIds()
    expect({ error: refused.isError, text: refused.text, plugins: picture(first!)?.recipe?.plugins }).toEqual({
      error: true,
      text: expect.stringMatching(/7\.length/),
      plugins: undefined,
    })
  })

  it('drops the ref to the model a recipe had when the agent picks another', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [first] = pictureIds()
    user('image.setRecipe', { id: first, recipe: { refs: [{ kind: 'model', name: 'Juggernaut XL' }] } })
    await call('inspect_item', { item: 'p1' })
    await call('edit_recipes', { items: ['p1'], model: 'plain' })
    expect(picture(first!)?.recipe).toMatchObject({ model: 'plain', refs: [] })
  })

  it.each([
    ['adds a picture on it', [{ prompt: '灯塔', model: 'flow' }], false],
    ['switches a picture to it', [{ prompt: '灯塔' }], true],
  ])('carries the file of a workflow its person brought when the agent %s', async (_, pictures, switched) => {
    const { call } = await setup()
    await call('create_pictures', { pictures })
    if (switched) {
      await call('inspect_item', { item: 'p1' })
      await call('edit_recipes', { items: ['p1'], model: 'flow' })
    }
    expect(picture(pictureIds()[0]!)?.recipe).toMatchObject({ model: 'flow', source: FLOW_FILE })
  })

  const recipeEdit = { items: ['p1'], prompt: { append: '，夜景' } }
  it.each([
    ['a picture inspect_item shows', 'inspect_item', { item: 'p1' }, 'edit_recipes', recipeEdit],
    ['a picture find_items lists', 'find_items', {}, 'edit_recipes', recipeEdit],
    ['a picture canvas_view lists', 'canvas_view', {}, 'edit_recipes', recipeEdit],
    ['a frame canvas_view lists', 'canvas_view', {}, 'arrange', { items: ['f1'], rename: '海边夜景' }],
    ['a text canvas_view lists', 'canvas_view', {}, 'edit_texts', { texts: [{ item: 'x1', text: '夜里的灯塔' }] }],
    ['a text find_items finds', 'find_items', { text: '文本' }, 'edit_texts', { texts: [{ item: 'x1', text: '夜里的灯塔' }] }],
  ])('changes %s after someone changed it, but not once it changes again unseen', async (_, read, args, edit, change) => {
    const { call, user, views } = await setup()
    views.report('tab', view(0, 0))
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('arrange', { items: ['p1'], frame: '海边' })
    const [first] = pictureIds()
    const frame = Object.keys(doc().nodes).find((id) => id !== first)
    const text = user('node.create', { type: TEXT, position: { x: 600, y: 0 }, params: { name: '文本 1', text: '灯塔' } }).id
    let edits = 0
    const someoneChanges = () => {
      edits++
      user('image.setRecipe', { id: first, recipe: { prompt: `人改的灯塔${edits}` } })
      user('node.setParams', { id: frame, params: { name: `人改的海边${edits}` } })
      user('node.setParams', { id: text, params: { text: `人改的文本${edits}` } })
    }
    someoneChanges()
    await call(read, args)
    expect(await call(edit, change)).not.toHaveProperty('isError')
    someoneChanges()
    expect(await call(edit, change)).toEqual({ isError: true, text: expect.stringContaining('用户刚改了这里') })
  })

  it.each([
    ['too wide a picture', 'create_pictures', { pictures: [{ prompt: '灯塔', width: 9000 }] }, '图片参数无效'],
    ['too many per run', 'edit_recipes', { items: ['p1'], count: 9 }, '图片参数无效'],
    ['a model there is not', 'create_pictures', { pictures: [{ prompt: '灯塔', model: 'nope' }] }, 'There is no model nope'],
    [
      'a new audio card with an image model',
      'create_pictures',
      { pictures: [{ prompt: '海浪', model: 'plain', output: 'audio' }] },
      'Model plain cannot make audio',
    ],
    [
      'a switch to audio with an explicit image model',
      'edit_recipes',
      { items: ['p1'], model: 'plain', output: 'audio' },
      'Model plain cannot make audio',
    ],
    ['a line the model cannot take', 'connect', { links: [{ from: 'p1', to: 'p2', role: 'control' }] }, 'cannot feed p2 as control'],
    [
      'a layout on a line that has none',
      'connect',
      { links: [{ from: 'p2', to: 'p1', role: 'init', layout: 'map' }] },
      'only control lines have a layout',
    ],
    ['a strength on a line that has none', 'connect', { links: [{ from: 'p2', to: 'p1', role: 'reference', strength: 0.5 }] }, 'has none'],
    [
      'a step setting out of range',
      'edit_steps',
      { item: 'p1', ops: [{ add: 'upscale', settings: { factor: 9 } }] },
      'Step 1 (acme.steps:upscale)',
    ],
    ['a kind of step no plugin offers', 'edit_steps', { item: 'p1', ops: [{ add: 'blur' }] }, 'No plugin offers the edit step blur'],
  ])('answers %s with an error result and changes nothing', async (_, tool, args, message) => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪', model: 'plain' }] })
    const before = doc()
    const result = await call(tool, args)
    expect(result).toEqual({ isError: true, text: expect.stringContaining(message) })
    expect(doc()).toBe(before)
  })

  it.each([
    ['deletes at once in 自动, as undo brings them back', 'auto', 0],
    ['asks the person in 全部审核', 'review', 1],
  ] as const)('%s', async (_, mode, asks) => {
    const { call, asked } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    expect(await call('delete_items', { items: ['p1'] }, {}, mode)).toEqual({ text: 'Deleted p1.' })
    expect(asked).toHaveLength(asks)
    expect(pictureIds()).toEqual([])
  })

  it.each<[string, string, unknown, string[], string[]]>([
    [
      'edit_recipes',
      'edit_recipes',
      { items: ['p1'], prompt: { append: '，雾' }, count: 2, runsOn: 'local' },
      ['recipe.prompt', 'recipe.count'],
      ['运行于'],
    ],
    ['a new name', 'arrange', { items: ['p1'], rename: '海边' }, ['name'], []],
    [
      'edit_texts',
      'edit_texts',
      {
        texts: [
          { item: 'x1', text: '雾中' },
          { create: '夜里', feeds: ['p1'] },
        ],
      },
      ['text'],
      ['新的提示词片段', '连到'],
    ],
  ])('has its question show the change of %s as 活动 does afterwards, and the rest as given', async (_, tool, args, fields, rest) => {
    const { call, asked } = await setup('decline')
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: '雪中', feeds: ['p1'] }] })
    const before = doc()
    await call(tool, args, {}, 'review')
    expect(doc()).toBe(before)
    const [line] = asked[0]!.lines
    expect([line!.changes?.map((c) => c.field), line!.gives.map((g) => g.title)]).toEqual([fields, rest])
    const steps: Change[] = []
    session.bus.subscribe(({ changes }) => void steps.push(...changes))
    await call(tool, args)
    const did = changesOf(steps, doc(), (text) => text).changes ?? []
    expect(did.filter((c) => fields.includes(c.field ?? '')).slice(0, fields.length)).toEqual(line!.changes)
  })

  it('asks in 自动 before it deletes a picture someone else made in a shared project, whose own undo cannot bring it back', async () => {
    const { call, user, asked } = await setup('decline')
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const [theirs] = pictureIds()
    user('node.setParams', { id: theirs, params: { ...doc().nodes[theirs!]!.params, startedBy: { account: 'b', name: '小红' } } })
    await call('canvas_view', {})
    vi.spyOn(session, 'stepAccount').mockImplementation((account) => (account === undefined ? {} : { account }))
    expect(await call('delete_items', { items: ['p2'] }, { account: 'ann' })).not.toHaveProperty('isError')
    expect(asked).toEqual([])
    expect(await call('delete_items', { items: ['p1'] }, { account: 'ann' })).toMatchObject({ isError: true })
    expect(asked[0]?.lines[0]?.facts).toEqual([expect.stringMatching(/是 小红 做的，删除后对方不能撤销$/)])
    expect(pictureIds()).toEqual([theirs])
  })

  it('keeps the pictures the person refused to let go', async () => {
    const { call } = await setup('decline')
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    expect(await call('delete_items', { items: ['p1'] }, {}, 'review')).toMatchObject({ isError: true })
    expect(pictureIds()).toHaveLength(1)
  })

  it.each<[string, Partial<CallerContext>, boolean, 'focus' | 'compare', string]>([
    ['the page the agent acts for', {}, false, 'focus', 'tab'],
    ['the page used last, for a caller of no page', { client: undefined }, false, 'focus', 'other'],
    ['a comparison on the page', {}, true, 'compare', 'tab'],
  ])('offers pictures on %s without claiming the person is following', async (_, caller, compare, kind, client) => {
    const { call, views, shown } = await setup()
    views.report('tab', { ...view(0, 0), focused: false })
    views.report('other', view(0, 0))
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const result = await call('show', { items: ['p1', 'p2'], compare }, caller)
    expect(result.text).toContain('follow')
    expect(shown).toMatchObject([{ client, account: 'owner', agent: 'turn1', manual: false, target: { kind, nodes: pictureIds() } }])
  })

  it.each<[string, string, unknown, string, string[]]>([
    [
      'connect drawing a line',
      'connect',
      { links: [{ from: 'p3', to: 'p4', role: 'init' }] },
      'p3 feeds p4 as init, replacing the init line from p1 into p4.',
      ['p2>p4:reference', 'p3>p4:init', 'x1>p4:prompt'],
    ],
    [
      'connect moving a line to another role',
      'connect',
      { links: [{ from: 'p2', to: 'p4', role: 'init' }] },
      'p2 feeds p4 as init, replacing the init line from p1 into p4.',
      ['p2>p4:init', 'x1>p4:prompt'],
    ],
    [
      'connect feeding a text',
      'connect',
      { links: [{ from: 'x2', to: 'p4', role: 'prompt' }] },
      'x2 feeds p4 as prompt, replacing the prompt line from x1 into p4, after its own.\nPrompt links now: x1 → none; x2 → p4.',
      ['p1>p4:init', 'p2>p4:reference', 'x2>p4:prompt'],
    ],
    [
      'edit_texts adding a text',
      'edit_texts',
      { texts: [{ create: '雾中灯塔', feeds: ['p4'] }] },
      'Added x3 "提示词片段 3", after the prompt of p4, replacing the prompt line from x1 into p4.\nPrompt links now: x1 → none; x3 → p4.',
      ['p1>p4:init', 'p2>p4:reference', 'x3>p4:prompt'],
    ],
  ])('%s replaces the line in a socket that takes one, says which, and undoes as one step', async (_, tool, args, answer, after) => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }, { prompt: '雾' }] })
    const inputs = [
      { from: 'p1', role: 'init' },
      { from: 'p2', role: 'reference' },
    ]
    await call('create_pictures', { pictures: [{ prompt: '雪', inputs }] })
    await call('edit_texts', { texts: [{ create: '雪中灯塔', feeds: ['p4'] }, { create: '夜' }] })
    // The handles the agent was given, which follow the order things were added in.
    const counts = { p: 0, x: 0 }
    const handles = new Map(Object.values(doc().nodes).map((n) => [n.id, n.type === TEXT ? `x${++counts.x}` : `p${++counts.p}`]))
    const lines = () =>
      Object.values(doc().edges)
        .map((e) => `${handles.get(e.from.node) ?? 'x3'}>${handles.get(e.to.node)}:${e.to.port}`)
        .sort()
    const before = lines()
    expect(await call(tool, args, { turn: 'turn2' })).toEqual({ text: answer })
    expect(lines()).toEqual(after)
    expect(session.bus.undoTurn('turn2', { actor: 'user' })).toMatchObject({ ok: true })
    expect(lines()).toEqual(before)
  })

  it('shows both sides of a shared style split without reading the other pictures for the caller', async () => {
    const { call, user } = await setup()
    const caller: Partial<CallerContext> = { actor: 'external:token', turn: undefined, turnLabel: undefined }
    await call('create_pictures', { pictures: ['山', '水', '云', '月'].map((prompt) => ({ prompt })) }, caller)
    await call('edit_texts', { texts: [{ create: '水彩', feeds: ['p1', 'p2', 'p3', 'p4'] }, { create: '木刻' }] }, caller)
    user('image.setRecipe', { id: pictureIds()[0], recipe: { prompt: '人写的新稿' } })
    const links = ['p2', 'p4'].map((to) => ({ from: 'x2', to, role: 'prompt' }))
    const split = await call('connect', { links }, caller)
    expect(split.text).toContain('Prompt links now: x1 → p1, p3; x2 → p2, p4.')
    expect(split.text).not.toMatch(/人写的新稿|水彩|木刻/)
    const texts = [
      { item: 'x2', text: '木刻', name: '版画' },
      { item: 'x2', text: '木刻' },
      { item: 'x1', text: '' },
    ]
    const edited = await call('edit_texts', { texts }, caller)
    expect(edited.text).toBe('x2: set name.\nx2: already so.\nx1: set text.\nPrompt links now: x1 → p1, p3.')
    expect((await call('edit_recipes', { items: ['p1'], ...storm }, caller)).isError).toBe(true)
  })

  it('reports the final groups after removing and adding prompt lines without replacing any', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: ['山', '水', '云', '月'].map((prompt) => ({ prompt })) })
    await call('edit_texts', {
      texts: [
        { create: '水彩', feeds: ['p1', 'p2', 'p3'] },
        { create: '木刻', feeds: ['p4'] },
      ],
    })
    const remove = ['p2', 'p3'].map((to) => ({ from: 'x1', to, disconnect: true }))
    const add = ['p3', 'p2'].map((to) => ({ from: 'x2', to, role: 'prompt' }))
    const result = await call('connect', { links: [...remove, ...add] })
    expect(result.text.split('\n').at(-1)).toBe('Prompt links now: x1 → p1; x2 → p4, p3, p2.')
  })

  it('reports only the committed disconnect when another picture has changed', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '山' }, { prompt: '水' }] })
    await call('edit_texts', {
      texts: [
        { create: '水彩', feeds: ['p1'] },
        { create: '木刻', feeds: ['p2'] },
      ],
    })
    user('image.setRecipe', { id: pictureIds()[1], recipe: { prompt: '人写的新稿' } })
    const links = [
      { from: 'x1', to: 'p1', disconnect: true },
      { from: 'x2', to: 'p2', disconnect: true },
    ]
    const result = await call('connect', { links })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Prompt links now: x1 → none.\nThen stopped:')
  })

  it('reports only committed replacements, once per text at the point a batch stopped', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '山' }, { prompt: '水' }] })
    const result = await call('edit_texts', {
      texts: [
        { create: '水彩', feeds: ['p1'] },
        { create: '木刻', feeds: ['p1'] },
        { create: '素描', feeds: ['p1'] },
        { create: '油画', feeds: ['p2'] },
        { create: '水墨', feeds: ['p2', 'p2'] },
      ],
    })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Then stopped: No text added')
    expect(result.text).toContain('Prompt links now: x1 → none; x2 → none; x3 → p1.')
  })

  it('keeps the split and the stopping reason when a long success leaves little room for a conflict', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: ['山', '水', '云', '月'].map((prompt) => ({ prompt })) })
    await call('edit_texts', { texts: [{ create: '水彩', feeds: ['p1', 'p2', 'p3', 'p4'] }] })
    const old = Object.values(doc().nodes).find((node) => node.type === TEXT)!
    user('node.setParams', { id: old.id, params: { text: '改过的水彩' } })
    const result = await call('edit_texts', {
      texts: [
        { create: '木刻', name: '名'.repeat(31_740), feeds: ['p2', 'p4'] },
        { item: 'x1', text: '素描' },
      ],
    })
    expect(result.isError).toBe(true)
    expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT)
    expect(result.text).toContain('Prompt links now: x1 → p1, p3; x2 → p2, p4.')
    expect(result.text).toContain('Then stopped: 用户刚改了这里')
    expect(result.text).toContain('The rest was not done.')
    expect(doc().nodes[old.id]!.params.text).toBe('改过的水彩')
  })

  it('does not let empty intermediate texts crowd the final source out of the summary', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '山' }] })
    const texts = Array.from({ length: 12 }, (_, i) => ({ create: `风格 ${i}`, feeds: ['p1'] }))
    const result = await call('edit_texts', { texts })
    expect(result.text).toContain('x1 → none')
    expect(result.text).toContain('x12 → p1')
    expect(result.text).toContain('2 other texts omitted')
  })

  it('keeps the new group visible when the old group and the receipt are long', async () => {
    const { call } = await setup()
    const feeds = Array.from({ length: 22 }, (_, i) => `p${i + 1}`)
    await call('create_pictures', { pictures: feeds.map((prompt) => ({ prompt })) })
    await call('edit_texts', { texts: [{ create: '水彩', feeds }] })
    const result = await call('edit_texts', { texts: [{ create: '木刻', name: '名'.repeat(MAX_TEXT - 100), feeds: ['p1'] }] })
    expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT)
    expect(result.text).toMatch(/x1 → p2, .* and \d+ more \(inspect_item\); x2 → p1\./)
  })

  it('gives a new picture the later of two inputs in a role that takes one, and says so', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const inputs = [
      { from: 'p1', role: 'init' },
      { from: 'p2', role: 'init' },
    ]
    const made = await call('create_pictures', { pictures: [{ prompt: '雪', inputs }] })
    expect(made.text).toContain('p3 takes one init line: p2 replaced p1 there.')
    const [, second, third] = pictureIds()
    expect(Object.values(doc().edges)).toEqual([
      expect.objectContaining({ from: { node: second, port: OUT }, to: { node: third, port: 'init' } }),
    ])
  })

  describe('draw_control', () => {
    const target = { model: 'sketch', prompt: '人物', width: 256, height: 192 }
    const stroke = {
      points: [
        { x: 0.1, y: 0.2 },
        { x: 0.8, y: 0.3 },
      ],
      diameter: 0.04,
      erase: false,
    }
    const scribble = { kind: 'scribble', strokes: [stroke] }
    const person = Array.from({ length: 18 }, (_, i) => ({ x: 0.5 + i / 100, y: i / 20 }))

    it('refuses to change a control recipe outside the requested compute target even in bypass mode', async () => {
      const { call } = await setup('accept', false, undefined, info)
      await call('create_pictures', { pictures: [target] })
      const before = doc()
      const written = vi.spyOn(session.project, 'putAsset')
      const draw = { item: 'p1', drawing: scribble }
      expect(await call('draw_control', draw, { compute: 'remote' }, 'bypass')).toMatchObject({ isError: true })
      expect(written).not.toHaveBeenCalled()
      expect(doc()).toBe(before)
      await call('draw_control', draw, { compute: 'local' })
      expect(picture(pictureIds()[0]!)?.recipe?.control.adapter).toBe('ink')
    })

    it('creates a real PNG and source in one undo step, selects the requested adapter and does not duplicate a retry', async () => {
      const { call } = await setup()
      await call('create_pictures', { pictures: [target] })
      const draw = { item: 'p1', drawing: scribble, strength: 0.65 }
      const first = await call('draw_control', draw)
      expect(first.text).toContain('p2')
      const [id, map] = pictureIds()
      const file = picture(map!)!.results[0]!
      expect(file.drawing).toEqual(scribble)
      const metadata = await sharp(session.project.assetPath(file.asset)!).metadata()
      expect(metadata).toMatchObject({ format: 'png', width: 256, height: 192 })
      expect(picture(id!)?.recipe?.control).toEqual({ adapter: 'ink', kind: 'scribble', strength: 0.65, start: 0, end: 1 })
      expect(Object.values(doc().edges)).toMatchObject([{ from: { node: map }, to: { node: id, port: 'control' } }])
      const before = doc()
      expect((await call('draw_control', draw)).isError).not.toBe(true)
      expect(doc()).toBe(before)
      const pose = { kind: 'pose', people: [person] }
      const changed = await call('draw_control', { item: 'p1', drawing: pose }, { turn: 'turn2' })
      expect(changed.text).toContain('replacing the control line from p2')
      const newMap = pictureIds()[2]!
      expect(picture(id!)?.recipe?.control).toMatchObject({ adapter: 'joints', kind: 'pose', strength: 0.65 })
      expect(picture(newMap)?.results[0]?.drawing).toEqual(pose)
      const saved = await call('inspect_item', { item: 'p3' })
      expect(saved.text).toContain(JSON.stringify(pose))
      expect((await call('inspect_item', { item: 'p1' })).text).toContain('inspect_item p3')
      expect(session.bus.undoTurn('turn2', { actor: 'user' })).toMatchObject({ ok: true })
      expect(doc()).toEqual(before)
    })

    it('reuses and amends saved strokes at another resolution while leaving the first card and drawing intact', async () => {
      const { call } = await setup()
      await call('create_pictures', { pictures: [target, { ...target, width: 512 }] })
      await call('draw_control', { item: 'p1', drawing: scribble })
      const erase = { ...stroke, erase: true, diameter: 0.01 }
      const result = await call('draw_control', { item: 'p2', reuse: 'p3', drawing: { kind: 'scribble', strokes: [erase] } })
      expect(result.isError).not.toBe(true)
      const [one, two, old, copy] = pictureIds()
      expect(picture(old!)?.results[0]?.drawing).toEqual(scribble)
      expect(picture(copy!)?.results[0]).toMatchObject({ width: 512, height: 192, drawing: { kind: 'scribble', strokes: [stroke, erase] } })
      expect(Object.values(doc().edges)).toMatchObject([
        { from: { node: old }, to: { node: one } },
        { from: { node: copy }, to: { node: two } },
      ])
    })

    it('only reuses the processed base of an inspected source and never exposes its file id', async () => {
      const { call, user } = await setup()
      await call('create_pictures', { pictures: [target] })
      const base = await session.project.putAsset(
        await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } })
          .png()
          .toBuffer(),
      )
      const drawing = { kind: 'lineart', strokes: [], base }
      user('node.create', {
        type: IMAGE,
        position: { x: 400, y: 0 },
        params: { name: '底稿', recipe: null, size: 100, current: 0, results: [{ asset: base, width: 64, height: 64, drawing }] },
      })
      await call('find_items', { text: '底稿' })
      const shown = await call('inspect_item', { item: 'p2' })
      expect(shown.text).toContain('processed base')
      expect(shown.text).not.toContain(base)
      expect(await call('draw_control', { item: 'p1', drawing })).toMatchObject({ isError: true })
      expect((await call('draw_control', { item: 'p1', reuse: 'p2' })).isError).not.toBe(true)
      expect(picture(pictureIds()[2]!)?.results[0]).toMatchObject({ drawing, width: 256, height: 192 })
    })

    it('previews a replacement and its strength without making a map if the person declines', async () => {
      const { call, asked } = await setup('decline')
      await call('create_pictures', { pictures: [target] })
      await call('draw_control', { item: 'p1', drawing: scribble })
      const before = doc()
      const written = vi.spyOn(session.project, 'putAsset')
      const denied = await call('draw_control', { item: 'p1', drawing: { kind: 'pose', people: [person] }, strength: 0.4 }, {}, 'review')
      expect(denied.isError).toBe(true)
      expect(doc()).toBe(before)
      expect(written).not.toHaveBeenCalled()
      const line = asked[0]?.lines[0]
      expect(line?.gives).toEqual(
        expect.arrayContaining([
          { title: '控制类型', value: '姿态' },
          { title: '构图权重', value: '0.4' },
        ]),
      )
      expect(line?.changes).toContainEqual(expect.objectContaining({ field: 'input.control', before: { text: '涂鸦控制图' } }))
    })

    it('refuses untrusted input, unsupported drawings and invalid weights before storage or wiring', async () => {
      const { call } = await setup()
      await call('create_pictures', { pictures: [target, { model: 'plain', prompt: '猫' }] })
      const before = doc()
      const written = vi.spyOn(session.project, 'putAsset')
      for (const args of [
        {},
        { reuse: 'p2' },
        { reuse: '/tmp/a.png' },
        { drawing: { ...scribble, base: `${'a'.repeat(64)}.png` } },
        { drawing: { ...scribble, path: 'https://example.com/a.png' } },
        { drawing: { kind: 'pose', people: [person.slice(1)] } },
        { drawing: { kind: 'pose', people: [person, person, person] } },
        { drawing: { kind: 'scribble', strokes: [{ ...stroke, erase: true }] } },
        { drawing: { kind: 'lineart', strokes: [{ ...stroke, diameter: 0 }] } },
        { drawing: { kind: 'lineart', strokes: [{ ...stroke, points: [{ x: 0, y: 1.1 }] }] } },
        { drawing: scribble, strength: 11 },
        { drawing: scribble, start: 0.4 },
        { drawing: scribble, end: 0.2, start: 0.7 },
        { item: 'p2', drawing: scribble },
      ]) {
        expect(await call('draw_control', { item: 'p1', ...args })).toMatchObject({ isError: true })
        expect(doc()).toBe(before)
      }
      expect(written).not.toHaveBeenCalled()
    })

    it('stops on a failed file write, cancellation or a concurrent resize, before any canvas change', async () => {
      const { call, user } = await setup()
      await call('create_pictures', { pictures: [target] })
      const before = doc()
      const draw = { item: 'p1', drawing: scribble }
      const store = session.project.putAsset.bind(session.project)
      const put = vi.spyOn(session.project, 'putAsset')
      put.mockRejectedValueOnce(new Error('full'))
      expect(await call('draw_control', draw)).toMatchObject({ isError: true, text: expect.stringContaining('store') })
      expect(doc()).toBe(before)
      const stop = new AbortController()
      put.mockImplementationOnce(async (bytes) => {
        const asset = await store(bytes)
        stop.abort()
        return asset
      })
      expect(await call('draw_control', draw, { signal: stop.signal })).toMatchObject({ isError: true })
      expect(doc()).toBe(before)
      put.mockImplementationOnce(async (bytes) => {
        user('image.setRecipe', { id: pictureIds()[0], recipe: { width: 512 } })
        return store(bytes)
      })
      expect(await call('draw_control', draw)).toMatchObject({ isError: true, text: expect.stringContaining('inspect_item') })
      expect(pictureIds()).toHaveLength(1)
      expect(picture(pictureIds()[0]!)?.recipe?.width).toBe(512)
      expect(doc().edges).toEqual({})
    })
  })

  it('has a layout it gives a picture, as it makes that or by a line after, taken for a photo', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('create_pictures', { pictures: [{ prompt: '海浪', inputs: [{ from: 'p1', role: 'control' }] }, { prompt: '雪' }] })
    await call('connect', { links: [{ from: 'p1', to: 'p3', role: 'control' }] })
    expect(Object.values(doc().edges).map((e) => e.to.port)).toEqual(['control', 'control'])
    expect(pictureIds().map((id) => picture(id)?.recipe?.control.from)).toEqual([undefined, 'picture', 'picture'])
  })

  it('takes a layout for the depth map the agent says it is, as it makes the picture or by a line there', async () => {
    const { call } = await setup()
    const map = { from: 'p1', role: 'control', layout: 'map' }
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '雪' }] })
    await call('create_pictures', { pictures: [{ prompt: '海浪', inputs: [map] }] })
    const from = () => pictureIds().map((id) => picture(id)?.recipe?.control.from)
    const made = from()
    await call('connect', { links: [{ from: 'p1', to: 'p2', role: 'control' }] })
    const drawn = from()
    const said = await call('connect', { links: [{ ...map, to: 'p2' }] })
    expect({ made, drawn, said: said.text, after: from() }).toEqual({
      made: [undefined, undefined, undefined],
      drawn: [undefined, 'picture', undefined],
      said: 'p1 feeds p2 as control, as a depth map.',
      after: [undefined, undefined, undefined],
    })
  })

  const clip = { model: 'clip', output: 'video' }
  it.each([
    ['a video that starts on it shows that shot, under its name', clip, ['first'], { name: '镜头 3', shotId: 's3' }],
    ['a video given a name shows that shot under the name', { ...clip, name: '夜航' }, ['first'], { name: '夜航', shotId: 's3' }],
    ['a video that only ends on it is of no shot', clip, ['last'], { name: '夜' }],
    ['a picture with it as reference is of no shot', {}, ['reference'], { name: '夜' }],
    [
      'a video then given 镜头 5 to start on, which its 首帧 keeps, shows that shot',
      clip,
      ['first', 'first'],
      { name: '镜头 5', shotId: 's5' },
    ],
  ])('of what create_pictures feeds a shot’s picture, %s', async (_, fields, given, made) => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    user('node.setParams', { id: pictureIds()[0], params: { name: '镜头 3', shotId: 's3' } })
    user('node.setParams', { id: pictureIds()[1], params: { name: '镜头 5', shotId: 's5' } })
    for (const item of ['p1', 'p2']) await call('inspect_item', { item })
    await call('create_pictures', {
      pictures: [{ prompt: '夜', ...fields, inputs: given.map((role, i) => ({ from: `p${i + 1}`, role })) }],
    })
    const { name, shotId } = picture(pictureIds()[2]!)!
    expect({ name, shotId }).toEqual(made)
  })

  /**
   * The agent's tools on 第 1 集, whose storyboard has shot `s1`, with no number, and shot `s3`, numbered 3, and what
   * canvas_view shows of it: selected, so that it is p1, picture `a`, for shot `shotId`, with LoRA `ink` and with picture `b`
   * as its reference. With `later`, there is 第 2 集 too; with `action`, shot `s3` says that and `a` has no prompt of its own.
   */
  async function storyboarded(shotId = 's3', later = false, action = '') {
    const blank = { action: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
    const story = {
      title: '',
      script: '',
      shots: [
        { ...blank, id: 's1', number: '' },
        { ...blank, id: 's3', number: '3', action },
      ],
    }
    const { film } = readFilm({})
    const episodes = [{ ...film.episodes[0]!, story }, ...(later ? [emptyEpisode('e2', '第 2 集')] : [])]
    const records = filmEdit(film, { ...film, episodes }, {}, 1).put.map(({ id, params }) => {
      return [id, { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }] as const
    })
    const of = defaultRecipe({ ...settings, height: 576 }, catalog, action ? '' : '灯塔')
    const recipe = { ...of, loras: [{ id: 'ink', strength: 1 }], seed: 7 }
    const card = { results: [], current: 0, size: 256, steps: [], outputs: {} }
    const { call, views } = await setup('accept', false, {
      nodes: {
        ...Object.fromEntries(records),
        a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: { ...card, name: '镜头 3', shotId, recipe } },
        b: { id: 'b', type: IMAGE, position: { x: 600, y: 0 }, params: { ...card, name: '参考', recipe: null } },
      },
      edges: { e: { id: 'e', from: { node: 'b', port: OUT }, to: { node: 'a', port: 'reference' } } },
    })
    views.report('tab', { ...view(0, 0), selection: ['a'] })
    return { call, seen: (await call('canvas_view', {})).text }
  }

  it.each([
    ['replace', '桥'.repeat(90), '短发'],
    ['after', '雨。', `${'大'.repeat(81)}雷雨`],
  ])('does not acknowledge a changed %s snippet from words restored by a character setting', async (join, text, notes) => {
    const { call } = await storyboarded()
    const { film } = readFilm(doc().nodes)
    const revision = { id: 'r', created: 1, notes, avoid: '', variant: '', references: [] }
    const entities = [{ id: 'lin', name: '林夏', kind: 'character' as const, current: 'r', revisions: [revision] }]
    const shots = [{ id: 's3', references: [{ entityId: 'lin', revisionId: 'r' }] }]
    const args = filmEdit(film, { ...film, entities, episodes: [{ ...film.episodes[0]!, shots }] }, doc().nodes, 2)
    expect(session.execute({ command: 'film.save', args }, undefined).ok).toBe(true)
    const prompt = `${text}${text.endsWith('。') ? '' : '。'}林夏：${notes}。`
    await call('edit_texts', { texts: [{ create: prompt, feeds: ['p1'] }] })
    await call('connect', { links: [{ from: 'x1', to: 'p1', role: 'prompt', join }] })
    const source = Object.values(doc().nodes).find((node) => node.type === TEXT)!
    expect(session.execute({ command: 'node.setParams', args: { id: source.id, params: { text } } }, undefined).ok).toBe(true)
    expect((await call('find_items', { model: 'm1' })).text).toContain(prompt)
    expect((await call('edit_texts', { texts: [{ item: 'x1', text: '夜' }] })).isError).toBe(true)
    expect(doc().nodes[source.id]?.params.text).toBe(text)
  })

  it('inspect_item tells who goes along with a picture by its shot, and edit_recipes takes one off it and puts them back', async () => {
    const { call } = await storyboarded()
    const { film } = readFilm(doc().nodes)
    const entity = (id: string, name: string, references: { asset: string; kind: 'image'; name: string }[]) => {
      const revisions = [{ id: `${id}1`, created: 1, notes: '短发', avoid: '', variant: '', references }]
      return { id, name, kind: 'character' as const, current: `${id}1`, revisions }
    }
    const [episode] = film.episodes
    const shots = [{ id: 's3', references: ['lin', 'su'].map((id) => ({ entityId: id, revisionId: `${id}1` })) }]
    const entities = [entity('lin', '林夏', [{ asset: `${'a'.repeat(64)}.png`, kind: 'image', name: '定妆' }]), entity('su', '苏晴', [])]
    const args = filmEdit(film, { ...film, entities, episodes: [{ ...episode!, shots }] }, doc().nodes, 2)
    expect(session.execute({ command: 'film.save', args }, undefined).ok).toBe(true)
    const along = async () => /^Goes along .*$/m.exec((await call('inspect_item', { item: 'p1' })).text)?.[0]
    const both =
      'Goes along by the storyboard: 「林夏」 (character): description and 1 picture; 「苏晴」 (character): description only, as it has no picture.'
    expect(await along()).toBe(both)
    expect((await call('edit_recipes', { items: ['p1'], settings: { takeOff: ['林夏'] } })).text).toContain('p1: set settings')
    expect(await along()).toBe('Goes along by the storyboard: 「苏晴」 (character): description only, as it has no picture.')
    expect((await call('edit_recipes', { items: ['p1'], settings: { takeOff: ['林夏'] } })).text).toContain(
      'No 「林夏」 goes along with p1',
    )
    await call('edit_recipes', { items: ['p1'], settings: 'shot' })
    expect(await along()).toBe(both)
  })

  it.each([
    [
      'with its recipe and inputs, when given no others',
      {},
      { name: '镜头 3', recipe: { prompt: '夜里的灯塔', model: 'm1', height: 576, loras: [{ id: 'ink', strength: 1 }], seed: null } },
      [['b', 'reference']],
    ],
    [
      'with the name, model, seed and inputs given',
      { name: '夜航', model: 'plain', seed: 5, inputs: [] },
      { name: '夜航', recipe: { prompt: '夜里的灯塔', model: 'plain', height: 576, loras: [], seed: 5 } },
      [],
    ],
  ])('variantOf adds another version of a shot’s picture, for that shot, %s', async (_, given, made, inputs) => {
    const { call } = await storyboarded()
    await call('create_pictures', { pictures: [{ prompt: '夜里的灯塔', variantOf: 'p1', ...given }] })
    const variant = pictureIds().at(-1)!
    expect(picture(variant)).toMatchObject({ shotId: 's3', from: 'a', ...made })
    const lines = Object.values(doc().edges).filter((e) => e.to.node === variant)
    expect(lines.map((e) => [e.from.node, e.to.port])).toEqual(inputs)
  })

  it('keeps a shared style live when its name only occurs inside a word of the new subject', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: 'a lighthouse' }] })
    await call('edit_texts', { texts: [{ create: 'ink', feeds: ['p1'] }] })
    const made = await call('create_pictures', { pictures: [{ variantOf: 'p1', prompt: 'a pink lighthouse' }] })
    expect(made.text).toContain('p2 takes the words of text x1')
    await call('edit_texts', { texts: [{ item: 'x1', text: 'graphite' }] })
    expect(pictureIds().map((id) => runRecipe(doc(), id, picture(id)!.recipe!).prompt)).toEqual([
      'a lighthouse, graphite',
      'a pink lighthouse, graphite',
    ])
  })

  it.each([
    ['after its own', '水彩，柔和的光', 'after', {}, '夜里的灯塔，水彩，柔和的光', 'p2 takes the words of text x1 「提示词片段 1」 too.'],
    ['before its own', '水彩，柔和的光', 'before', {}, '水彩，柔和的光，夜里的灯塔', 'p2 takes the words of text x1'],
    ['once written, on a text still empty', '', 'after', {}, '夜里的灯塔', 'p2 takes the words of text x1'],
    [
      'with only part of the style',
      'ink wash',
      'before',
      { prompt: 'ink washing' },
      'ink wash, ink washing',
      'p2 takes the words of text x1',
    ],
    ['but not a later whole word', 'ink', 'after', { prompt: 'pink (ink:1.2)' }, 'pink (ink:1.2)', 'its prompt has them already.'],
    ['but not a whole word after a full stop', 'ink', 'after', { prompt: 'pink.ink' }, 'pink.ink', 'its prompt has them already.'],
    [
      'but not a style after a full stop',
      '35mm 胶片',
      'after',
      { prompt: '赛车编号 7.35mm 胶片' },
      '赛车编号 7.35mm 胶片',
      'its prompt has them already.',
    ],
    [
      'but not a style ending in a full stop',
      '赛车编号 7.',
      'before',
      { prompt: '赛车编号 7.35mm 胶片' },
      '赛车编号 7.35mm 胶片',
      'its prompt has them already.',
    ],
    [
      'but not a copied template without spaces',
      '一幅{prompt}的水彩画',
      'after',
      { prompt: '一幅灯塔的水彩画' },
      '一幅灯塔的水彩画',
      'its prompt has them already.',
    ],
    [
      'but not one that replaces them',
      '水彩，柔和的光',
      'replace',
      {},
      '夜里的灯塔',
      'p2 goes without the words of text x1 「提示词片段 1」: they',
    ],
    [
      'but not one whose words the agent wrote too',
      '水彩，{prompt}，柔和的光',
      'after',
      { prompt: '水彩、夜里的灯塔, 柔和的光' },
      '水彩、夜里的灯塔, 柔和的光',
      'its prompt has them already.',
    ],
    ['but not one its model cannot take', '水彩，柔和的光', 'after', { model: 'wordless' }, '夜里的灯塔', '不接收提示词.'],
  ])('a variant takes along a text that adds to the original’s words, %s', async (_, words, join, fields, prompt, said) => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('edit_texts', { texts: [{ create: words, feeds: ['p1'] }] })
    await call('connect', { links: [{ from: 'x1', to: 'p1', role: 'prompt', join }] })
    const { text } = await call('create_pictures', { pictures: [{ prompt: '夜里的灯塔', variantOf: 'p1', ...fields }] })
    const variant = pictureIds().at(-1)!
    expect(runRecipe(doc(), variant, picture(variant)!.recipe!).prompt).toBe(prompt)
    expect(text).toContain(said)
  })

  it.each<[string, Parameters<typeof storyboarded>, string]>([
    ['by its number', ['s3'], 'shot 3'],
    ['by its place where it has no number', ['s1'], 'shot 1'],
    ['with its episode where there are several', ['s3', true], 'shot 3 of 「第 1 集」'],
  ])('names the shot a picture is for %s, where an agent reads it and in the answer to variantOf', async (_, project, shot) => {
    const { call, seen } = await storyboarded(...project)
    const made = await call('create_pictures', { pictures: [{ prompt: '夜里的灯塔', variantOf: 'p1' }] })
    const read = await call('inspect_item', { item: 'p3' })
    expect(seen).toContain(`p1 「灯塔」 · ${shot} · m1`)
    expect(made.text).toContain(`p3 "夜里的灯塔" for ${shot} (m1`)
    expect(read.text).toContain(`p3 「夜里的灯塔」 · ${shot} · at`)
  })

  it('shows the shot words inside a template and lists its text alongside the reference picture', async () => {
    const { call } = await storyboarded('s3', false, '船靠岸')
    await call('edit_texts', { texts: [{ create: '胶片，{prompt}，冷色调', feeds: ['p1'] }] })
    const { text } = await call('inspect_item', { item: 'p1' })
    expect(text).toContain('"prompt":"胶片，船靠岸，冷色调"')
    expect(text).toContain('From shot (override with edit_recipes): "船靠岸"')
    expect(text).toContain('Inputs: reference from p2, prompt from x1.')
  })

  it('tells that a picture follows its shot’s words, until edit_recipes changes them and again once it empties the prompt', async () => {
    const { call, seen } = await storyboarded('s3', false, '船靠岸')
    expect(seen).toContain("prompt (its shot's words): 船靠岸")
    expect((await call('inspect_item', { item: 'p1' })).text).toContain("Its prompt follows its shot's words in the storyboard")
    const changed = await call('edit_recipes', { items: ['p1'], prompt: { append: '，夜里' } })
    expect([picture('a')?.recipe?.prompt, changed.text]).toEqual([
      '船靠岸，夜里',
      expect.stringContaining("no longer follows its shot's words"),
    ])
    expect((await call('inspect_item', { item: 'p1' })).text).toContain('Its prompt is its own')
    const emptied = await call('edit_recipes', { items: ['p1'], prompt: { set: '' } })
    expect([picture('a')?.recipe?.prompt, emptied.text]).toEqual(['', expect.stringContaining("It follows its shot's words")])
  })

  it.each<[string, object, string]>([
    ['a variant of its picture given no prompt', { variantOf: 'p1' }, ''],
    ['a variant given the words the shot says', { variantOf: 'p1', prompt: '船靠岸' }, ''],
    ['a video that starts on its picture', { ...clip, inputs: [{ from: 'p1', role: 'first' }] }, ''],
    ['but not a variant given other words', { variantOf: 'p1', prompt: '夜航' }, '夜航'],
  ])('what create_pictures makes for a shot follows its words: %s', async (_, given, prompt) => {
    const { call } = await storyboarded('s3', false, '船靠岸')
    const { text } = await call('create_pictures', { pictures: [given] })
    expect(picture(pictureIds().at(-1)!)).toMatchObject({ shotId: 's3', recipe: { prompt } })
    expect(text.includes('for shot 3, whose words it follows')).toBe(prompt === '')
  })

  it('has a variant of a card whose shot was taken out say what that said, until the shot is back', async () => {
    const { call } = await storyboarded('s3', false, '船靠岸')
    const { film } = readFilm(doc().nodes)
    const without = { ...film.episodes[0]!, story: { ...film.episodes[0]!.story, shots: [] } }
    const save = (from: Film, to: Film) =>
      session.bus.execute({ command: 'film.save', args: { ...filmEdit(from, to, doc().nodes, 1) }, actor: 'user' })
    save(film, { ...film, episodes: [without] })
    await call('inspect_item', { item: 'p1' })
    await call('create_pictures', { pictures: [{ variantOf: 'p1' }, { variantOf: 'p1', prompt: '夜航' }] })
    const prompts = () => pictureIds().flatMap((id) => (picture(id)?.from === 'a' ? [picture(id)?.recipe?.prompt] : []))
    expect(prompts()).toEqual(['船靠岸', '夜航'])
    save(readFilm(doc().nodes).film, film)
    expect(prompts()).toEqual(['', '夜航'])
  })

  it('has a shot show the video create_pictures makes of its picture, however often it is asked, and no length typed for it', async () => {
    const { call } = await storyboarded('s3', false, '船靠岸')
    const params = { results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }] }
    session.bus.execute({ command: 'node.setParams', args: { id: 'a', params }, actor: 'system' })
    await call('inspect_item', { item: 'p1' })
    for (const item of ['p3', 'p4']) {
      const { text } = await call('create_pictures', { pictures: [{ ...clip, inputs: [{ from: 'p1', role: 'first' }] }] })
      expect(text).toContain(`Added ${item} "船靠岸" for shot 3, whose words it follows, which shows it from now on (clip, 1344×768, 3 s, `)
      const [episode] = readFilm(doc().nodes).film.episodes
      expect(episode!.shots).toEqual([{ id: 's3', references: [], card: pictureIds().at(-1) }])
      expect(episode!.story.shots[1]).toMatchObject({ duration: '' })
      expect(episode!.story.shots[1]).not.toHaveProperty('held')
    }
  })

  it.each([
    ['fake-video', 2, 2],
    ['fake-video', 6, 4],
    ['clip', 2.5, 2.5],
  ])('uses the duration requested for a shot’s video on %s (%s seconds), fitted to the model', async (model, duration, actual) => {
    const { call } = await storyboarded('s3', false, '船靠岸')
    const video = { model, output: 'video', duration, inputs: [{ from: 'p1', role: 'first' }] }
    const { text } = await call('create_pictures', { pictures: [video] })
    expect(text).toContain('for shot 3, whose words it follows')
    expect(text).toContain(`${actual} s, `)
    expect(picture(pictureIds().at(-1)!)?.recipe).toMatchObject({ duration: actual, width: 1344, height: 768 })
  })

  it('fits the length of a new shot video to the backend picked for it', async () => {
    const { call } = await storyboarded('s3', false, '船靠岸')
    const video = { model: 'fake-video', output: 'video', runsOn: 'cloud', duration: 8, inputs: [{ from: 'p1', role: 'first' }] }
    const { text } = await call('create_pictures', { pictures: [video] })
    expect(text).toContain('8 s')
    expect(picture(pictureIds().at(-1)!)?.recipe?.duration).toBe(8)
  })

  it.each([
    ['in the shape of the film', {}, { width: 1344, height: 768 }],
    ['at the size asked for', { width: 720, height: 1280 }, { width: 720, height: 1280 }],
  ])('create_pictures makes a shot’s video %s', async (_, size, made) => {
    const { call } = await storyboarded()
    await call('create_pictures', { pictures: [{ ...clip, ...size, inputs: [{ from: 'p1', role: 'first' }] }] })
    expect(picture(pictureIds().at(-1)!)?.recipe).toMatchObject(made)
  })

  it.each([
    ['one of no shot', {}],
    ['a variant of an imported picture', { variantOf: 'p2' }],
  ])('create_pictures asks for the prompt of %s and adds nothing', async (_, given) => {
    const { call } = await storyboarded()
    expect(await call('create_pictures', { pictures: [{ prompt: '灯塔' }, given] })).toMatchObject({
      isError: true,
      text: expect.stringContaining('picture 2 needs a prompt'),
    })
    expect(pictureIds()).toHaveLength(2)
  })

  it('finds the picture of a shot by the number the shot has now, whatever the card is called', async () => {
    const { call } = await storyboarded('s1')
    expect((await call('find_items', { text: '镜头 1' })).text).toContain('p1 「灯塔」 · shot 1')
    expect((await call('find_items', { text: '镜头 3' })).text).not.toContain('p1')
  })

  it('names no shot for a picture whose shot was deleted', async () => {
    expect((await storyboarded('gone')).seen).toContain('p1 「灯塔」 · m1')
  })

  it('rewires a line to a new role and takes a line away', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('create_pictures', { pictures: [{ prompt: '海浪', inputs: [{ from: 'p1', role: 'reference' }] }], beside: ['p1'] })
    const [edge] = Object.keys(doc().edges)
    await call('connect', { links: [{ from: 'p1', to: 'p2', role: 'init' }] })
    expect(Object.values(doc().edges)).toEqual([expect.objectContaining({ id: edge, to: expect.objectContaining({ port: 'init' }) })])
    await call('connect', { links: [{ from: 'p1', to: 'p2', disconnect: true }] })
    expect(doc().edges).toEqual({})
  })

  it('adds, changes and removes edit steps by their position', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const ops = [{ add: 'upscale' }, { add: 'acme.steps:adjust', at: 1 }, { change: 2, settings: { factor: 3 }, on: false }, { remove: 1 }]
    expect(await call('edit_steps', { item: 'p1', ops })).toEqual({ text: 'p1 steps: 1 acme.steps:upscale (off).' })
    expect(picture(pictureIds()[0]!)?.steps).toEqual([
      expect.objectContaining({ kind: 'acme.steps:upscale', version: 1, settings: { factor: 3 }, on: false }),
    ])
  })

  it('changes a step of a retired kind, and adds none', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    const [id] = pictureIds()
    const old = { id: 's', on: true, kind: 'acme.steps:old', version: 1, settings: { brightness: 0 } }
    user('image.setSteps', { id, steps: [old] })
    await call('find_items', {})
    await call('edit_steps', { item: 'p1', ops: [{ change: 1, settings: { brightness: 0.5 } }] })
    expect(picture(id!)?.steps).toEqual([{ ...old, settings: { brightness: 0.5 } }])
    const added = await call('edit_steps', { item: 'p1', ops: [{ add: 'old' }] })
    expect(added.text).toContain('No plugin offers the edit step old. Offered: acme.steps:upscale (放大), acme.steps:adjust (调色).')
  })

  it('likes what each picture shows now', async () => {
    const { call, user } = await setup()
    const asset = `${'a'.repeat(64)}.png`
    const { id } = user('node.create', {
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: '灯塔', recipe: null, results: [{ asset, width: 8, height: 8 }], current: 0, size: 260 },
    })
    await call('find_items', {})
    expect(await call('set_liked', { items: ['p1'], liked: true })).toEqual({ text: 'Liked p1.' })
    expect(picture(id)?.results[0]?.liked).toBe(true)
  })

  it('names a note by the n handle the read tools give it, not by a picture’s', async () => {
    const { user } = await setup()
    const { id } = user('node.create', { type: NOTE, position: { x: 0, y: 0 }, params: { name: '便签 1', text: '客户要暖色' } })
    // No edit tool takes a note, so its handle is asked for as a tool that came across one would.
    expect(handleOf({ session, handles: new Handles() } as unknown as ToolContext, id)).toBe('n1')
  })

  it.each([
    ['a text', TEXT, 'x1'],
    ['a note', NOTE, 'n1'],
    ['a frame', FRAME, 'f1'],
  ])('names %s whose params fail to parse by the handle of its type, not by a picture’s', (_, type, named) => {
    // Kept as it is in a project from an app that wrote its params otherwise.
    const document = { nodes: { a: { id: 'a', type, position: { x: 0, y: 0 }, params: { name: 5 } } }, edges: {} }
    expect(handleOf({ session: { bus: { document } }, handles: new Handles() } as unknown as ToolContext, 'a')).toBe(named)
  })

  it('gives an external agent a task whose changes, by any tool, undo as one step under its title', async () => {
    const { call } = await setup()
    const external: Partial<CallerContext> = { actor: 'external:token', name: 'Codex', turnLabel: undefined }
    expect(await call('start_task', { title: '换成夜景' }, external)).toEqual({ text: 'Started task t1.' })
    const task = { ...external, turn: 'id-1' }
    expect(await call('note', {}, task)).toEqual({ text: 'noted' })
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] }, task)
    expect(session.bus.undoTurn('id-1', { actor: 'user' })).toMatchObject({ result: { label: 'Codex：换成夜景' } })
    expect(doc().nodes).toEqual({})
  })

  it('refuses to connect to a picture someone changed since, to make another version of it and to change its words', async () => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const ids = pictureIds()
    user('image.setRecipe', { id: ids[1], recipe: { prompt: '人改的海浪' } })
    const results = [
      await call('connect', { links: [{ from: 'p1', to: 'p2', role: 'reference' }] }),
      await call('create_pictures', { pictures: [{ prompt: '暴风雨', variantOf: 'p2' }] }),
      await call('edit_recipes', { items: ['p2'], prompt: { set: '暴风雨' } }),
    ]
    expect(results.map((r) => [r.isError, r.text.includes('Look at it again')])).toEqual([
      [true, true],
      [true, true],
      [true, false],
    ])
    expect([doc().edges, picture(ids[1]!)?.recipe?.prompt]).toEqual([{}, '人改的海浪'])
  })

  it.each<[string, string[], (id: Record<string, string>) => TidyTarget]>([
    ['pictures', ['p1', 'p2', 'p3'], (id) => ({ ids: [id.a!, id.b!, id.c!] })],
    ['what is in a frame given alone', ['f1'], (id) => ({ frame: id.f! })],
    ['pictures and a frame with what is in it', ['p1', 'p2', 'f1'], (id) => ({ ids: [id.a!, id.c!, id.f!] })],
  ])('tidies %s to where the canvas tidies them, though the agent has read only the frame of what is in it', async (_, items, target) => {
    const { call, user, views } = await setup()
    const id = untidy(user)
    views.report('tab', page(2000))
    await call('canvas_view', {})
    const before = doc()
    const moves = tidyMoves(before, target(id))!
    expect(moves.length).toBeGreaterThan(0)
    expect(await call('arrange', { items, tidy: true })).toEqual({ text: `${items.join(', ')}: tidied.` })
    const tidied = Object.fromEntries(moves.map((m) => [m.id, { ...before.nodes[m.id]!, position: m.position }]))
    expect(doc().nodes).toEqual({ ...before.nodes, ...tidied })
  })

  it('refuses to tidy a frame whose pictures, tidied, would not fit in it, and moves nothing', async () => {
    const { call, user, views } = await setup()
    const id = untidy(user)
    // Too narrow for the two side by side, too short for one under the other.
    user('node.move', { moves: [{ id: id.d, position: { x: 2150, y: 150 } }] })
    user('node.setParams', { id: id.f, params: { w: 600, h: 460 } })
    views.report('tab', page(3600))
    await call('canvas_view', {})
    const before = doc()
    expect(await call('arrange', { items: ['f1'], tidy: true })).toEqual({ isError: true, text: expect.stringContaining('Not tidied') })
    expect(doc().nodes).toBe(before.nodes)
  })

  it('refuses to tidy a frame when the person has moved a picture in it since the agent looked', async () => {
    const { call, user, views } = await setup()
    const id = untidy(user)
    views.report('tab', page(2000))
    await call('canvas_view', {})
    user('node.move', { moves: [{ id: id.d, position: { x: 2550, y: 400 } }] })
    const before = doc()
    const result = await call('arrange', { items: ['f1'], tidy: true })
    expect({ isError: result.isError, lookAgain: result.text.includes('Look at it again') }).toEqual({ isError: true, lookAgain: true })
    expect(doc().nodes).toBe(before.nodes)
  })

  it('reports the padded frame bounds and offers a working way to separate the originals and variants without regrouping', async () => {
    const { call } = await setup()
    const originals = ['p1', 'p2', 'p3', 'p4']
    await call('create_pictures', { pictures: ['空桥', '撑伞', '回首', '散场'].map((prompt) => ({ prompt, width: 1024, height: 576 })) })
    await call('create_pictures', { beside: originals, pictures: ['桥下', '背影'].map((prompt) => ({ prompt, variantOf: 'p2' })) })
    const first = await call('arrange', { items: originals, frame: '原四镜' })
    const second = await call('arrange', { items: ['p5', 'p6'], tidy: true, move: { x: -366, y: 462 }, frame: '构图变体' })
    const [top, bottom] = sceneOf(doc()).frames
    expect(top!.box.y + top!.box.h - bottom!.box.y).toBe(40)
    expect(first.text).toContain('at -432,-342 864×776')
    expect(second.text).toContain('at -432,394 848×408')
    const fix = { items: ['f1', 'f2'], tidy: true }
    expect(second.text).toContain(`arrange ${JSON.stringify(fix)}`)
    expect(await call('arrange', fix)).not.toHaveProperty('isError')
    const { frames } = sceneOf(doc())
    expect(intersects(frames[0]!.box, frames[1]!.box)).toBe(false)
    expect(frames.map((f) => f.members)).toEqual([pictureIds().slice(0, 4), pictureIds().slice(4)])
  })

  it.each([
    ['touch', 452, 548, false],
    ['nest', 0, 600, false],
    ['share a picture', 207, 548, false],
    ['only overlap when unfolded', 400, 548, true],
  ] as const)('does not suggest separating frames that %s', async (_, x, h, collapsed) => {
    const { call, user } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '雨' }] })
    user('node.create', { type: FRAME, position: { x: 0, y: 0 }, params: { name: '旧', w: 452, h, collapsed } })
    await call('canvas_view', {})
    const result = await call('arrange', { items: ['p1'], move: { x: x + 66, y: 68 }, frame: '新' })
    expect(result.text).toContain('grouped into f2')
    expect(result.text).not.toContain('arrange {')
  })

  it('points to an unread frame beyond the canvas summary without disclosing its title or counting the hint as a read', async () => {
    const { call, user, registry } = await setup()
    registerReadApp(registry, unused)
    await call('create_pictures', { pictures: [{ prompt: '雨' }] })
    // The first frame contains both groups; canvas_view stops before the one that crosses the new frame.
    for (let i = 0; i < 20; i++)
      user('node.create', { type: FRAME, position: { x: 2000 * i, y: 0 }, params: { name: '组', w: 1200, h: 800, collapsed: false } })
    user('node.create', { type: FRAME, position: { x: 0, y: 0 }, params: { name: '人写的标题', w: 452, h: 548, collapsed: false } })
    await call('canvas_view', {})
    const result = await call('arrange', { items: ['p1'], move: { x: 466, y: 68 }, frame: '新' })
    const read = { reads: [{ id: 'document', args: { handle: 'f22' } }] }
    const fix = { items: ['f22', 'f21'], tidy: true }
    expect(result.text).not.toContain('人写的标题')
    expect(result.text).toContain(`read_app ${JSON.stringify(read)}`)
    expect(result.text).toContain(`arrange ${JSON.stringify(fix)}`)
    expect((await call('arrange', fix)).isError).toBe(true)
    expect((await call('read_app', read)).text).toContain('人写的标题')
    expect((await call('arrange', fix)).text).toContain('tidied')
  })

  it('frames a picture with the same margin round all its card draws, its title above and its control row below', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }] })
    await call('arrange', { items: ['p1'], frame: '海边' })
    const nodes = Object.values(doc().nodes)
    const framed = nodes.find((n) => n.type === FRAME)!
    const { w, h } = framed.params as { w: number; h: number }
    const shown = nodes.find((n) => n.type === IMAGE)!
    const media = nodeRect(shown, readImage(shown)!)
    const { x, y } = framed.position
    const margins = [
      media.y - CARD_CHROME.top - y,
      x + w - (media.x + media.w + CARD_CHROME.right),
      y + h - (media.y + media.h + CARD_CHROME.bottom + CONTROL_ROW),
      media.x - CARD_CHROME.left - x,
    ]
    expect(margins).toEqual(margins.map(() => 40))
  })

  it('says a line was added when its strength is then refused', async () => {
    const { call } = await setup()
    await call('create_pictures', { pictures: [{ prompt: '灯塔' }, { prompt: '海浪' }] })
    const result = await call('connect', { links: [{ from: 'p1', to: 'p2', role: 'init', strength: 5 }] })
    expect(result).toEqual({ isError: true, text: expect.stringContaining('p1 feeds p2 as init, but its strength was not set') })
    expect(Object.values(doc().edges)).toHaveLength(1)
  })
})
