import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import { encodeMp4 } from '../../../plugins/fake-backend/host/mp4.ts'
import type {
  Cost,
  EditStepContribution,
  GenerateRequest,
  JobState,
  ModelEntry,
  ModelRef,
  ModelSetting,
  Price,
  StepMade,
} from '@picreation/plugin-api'
import type { Actor, ProjectDocument } from '@picreation/core'
import type { RunKind, RunState, SaveState } from './shared/api'
import { filmId } from './shared/film'
import { VIEW } from './shared/savedView'
import { TEXT, TEXT_OUT, type TextMode } from './shared/text'
import {
  currentResult,
  freshness,
  IMAGE,
  ownCast,
  ownRecipe,
  projectCost,
  readImage,
  runRecipe,
  shownResult,
  stepChain,
  sumCosts,
  type ImageParams,
  type Offering,
  type Recipe,
} from './shared/image'
import { currentValues } from './shared/modelFields'
import { readiness } from './shared/readiness'
import { cellName } from './shared/sweep'
import { callOf, perRun, resultsOf, stepsToRun, type Listed, type Step, type StepCheck, type StepsRun, type Unpriced } from './shared/steps'
import { shownPriceSchema, type NamedPlaces, type ShownPrice } from './shared/places'
import { Backends, requestFor, Unsubmitted, type BackendCalls, type Call, type GenerateHooks, type Job } from './backend'
import { nothing } from './backendCatalog'
import { gpuRunner } from './gpu/fixes'
import { codec } from './codec'
import { Contributions } from './contributions'
import { EditSteps, type EditStepsDeps, type NotedMade, type StepHooks, type StepInput, type StepJob } from './editSteps'
import type { SessionBackends } from './session'
import { APP_MANIFEST, APP_NODE_TYPES } from './appManifest'
import { KeptRuns, type KeptRun } from './keptRuns'
import { Ledger, type LedgerEntry } from './ledger'
import { NodeTypes, type NodeTypeDef } from './nodeTypes'
import { Grants } from './permissions'
import { Project } from './project'
import { Session } from './session'
import { Ask } from './ask'
import type { AskAnswer, AskRequest } from './shared/ask'
import { NOTHING, SpendGate, unpaid, type Estimate, type Spend, type SpendOptions, type SpendRequest, type WeighMore } from './spend'
import { Activity } from './activity'
import { OWNER } from './auth'
import { bindCalls } from './routes'
import { runtimesRoutes } from './routes/runtimes'
import { runtimesCalls } from './shared/calls/runtimes'
import { fileSays } from './label/file'
import { aiLabel, labelledPicture } from './shared/aiLabel'
import { undoAsking, undoTask } from './undo'
import { PluginError } from './pluginHost'
import { ROLES, type Principal } from './shared/auth'
import { laneAt, LOCAL_LANE, RunFailure } from './runs'
import type { StepRunScope } from './plugin-host/protocol'
import { RequestFolders } from './requestFolders'

/** Each edit step that ran, as `step<input asset`. */
let edits: string[] = []
/** What the last run of edit steps was weighed at, as it was handed it. */
let weighed: Estimate | undefined
/** Where the last run of edit steps was told its engine tasks go. */
let named: Record<string, NamedPlaces> | undefined
const yuan = (amount: number) => ({ amount, currency: 'CNY' })
const usd = (amount: number) => ({ amount, currency: 'USD' })
/** A run of picture `id` as the person starts it by its button, which said it costs `amount` yuan, or 价格未知. */
const pressed = (id: string, amount?: number): SpendRequest => ({
  actor: 'user',
  kind: 'generate',
  nodes: [id],
  prices: { [id]: amount === undefined ? {} : { cost: yuan(amount) } },
})
/** A call to a language model an agent made in turn `t`. */
const llmCall = (amount: number): LedgerEntry => ({
  at: 1,
  actor: 'agent:a',
  turn: 't',
  kind: 'llm',
  title: '对话',
  cost: [usd(amount)],
  estimated: true,
})
/** What a PNG starts with, its signature and its header chunk, which is as much of one as is looked at here. */
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...new Uint8Array(17)]
/** What a check says that a picture of model `cloud` costs, in yuan. */
let price = 0.25
let pictures = 0
/** A different file each time: the session counts two equal ones as one result. */
const picture = () => Uint8Array.of(...PNG, ++pictures, pictures >> 8)

/** A video file of `frames` pictures, 24 a second, by its path. */
async function mp4(name: string, frames: number): Promise<string> {
  const path = join(dir, name)
  const frame = new Uint8Array(16 * 16 * 4)
  await writeFile(path, encodeMp4(Array<Uint8Array>(frames).fill(frame), 16, 16, 24))
  return path
}

/**
 * Edit step kinds: one that costs ¥0.5 a run, as on a cloud model, one that cannot run, one that is free, and one on a
 * platform whose price nobody knows.
 */
const PAID = 'test.steps:upscale'
const BLOCKED = 'test.steps:paint'
const FREE = 'test.steps:tone'
const UNPRICED = 'test.steps:cut'
const NAMES: Record<string, string> = { [PAID]: '放大', [BLOCKED]: '局部重绘', [FREE]: '调色', [UNPRICED]: '抠图' }

/** What a run of `step` makes from `input`: one picture of the input's size, what it spent, and who drew in it. */
type MakeStep = (step: Pick<Step, 'id' | 'kind'>, input: StepInput) => Promise<{ made: NotedMade; spent: Cost[]; producer?: string }>
const makeOne: MakeStep = async (step, input) => {
  const path = join(dir, `${step.id}-${edits.length}-${Math.random()}.png`)
  await writeFile(path, picture())
  return {
    made: { outputs: [{ path, kind: 'image', width: input.width, height: input.height }] },
    spent: step.kind === PAID ? [yuan(0.5)] : [],
  }
}

/** A platform's model whose price nobody knows. */
const OPEN = { on: 'fal', model: 'open', platform: 'fal' }

/** Edit steps as EditSteps checks and runs them: each costs what its kind does, and makes what `make` makes. */
function stepsOf(make: MakeStep = makeOne): SessionBackends['steps'] {
  return {
    contribution: (kind) =>
      NAMES[kind]
        ? ({ name: NAMES[kind], needs: kind === FREE ? [] : ['upscale'], settings: {} } as unknown as EditStepContribution)
        : null,
    settingsProblem: () => null,
    check: async (job: StepJob) => {
      return job.steps.map((s) => ({
        id: s.id,
        costs: s.kind === PAID ? [yuan(0.5)] : [],
        ...(s.kind === UNPRICED ? { unpriced: [{ ...OPEN, task: 'remove-background' }] } : {}),
        ...(s.kind === BLOCKED ? { blocker: '尚未涂抹需要重绘的区域' } : {}),
      }))
    },
    run: async (job: StepJob & { input: StepInput }, hooks: StepHooks) => {
      weighed = hooks.weighed
      named = hooks.named
      let input = job.input
      for (const step of job.steps.filter((s) => s.on)) {
        if (hooks.wanted?.(step) === false) continue
        if (step.kind === BLOCKED) throw new Error('尚未涂抹需要重绘的区域')
        edits.push(`${step.id}<${input.asset}`)
        const { made, spent, producer } = await make(step, input)
        input = await hooks.store(step, made, input.asset, spent, producer)
      }
    },
  }
}

/** Where `job` goes, at `price` a run for model `cloud`, the only one with a price. */
const listed = ({ recipe: { model } }: Job, price: Cost): Listed => ({
  on: 'fal',
  model,
  prices: model === 'cloud' ? [{ tier: '', per: 'run', ...price }] : [],
})

/**
 * A backend that makes each picture at once, as bytes the project takes for a PNG, and refuses more than 4 MP. Model
 * `cloud` has a price: a check says `price` a picture, as each is agreed to first, which then costs ¥0.2.
 */
const backends: SessionBackends = {
  runner: () => ({
    generate: async (job, hooks) => {
      const { width, height, count, seed } = job.recipe
      if (width * height > 4e6) throw new Error('显存不足')
      for (let i = hooks.from?.index ?? 0; i < count; i++) {
        if (job.recipe.model === 'cloud') await hooks.agreed?.(i, async () => ({ ok: true, cost: yuan(price) }))
        hooks.signal.throwIfAborted()
        // A platform makes two pictures at once.
        const file = join(dir, `made-${job.node}-${i}.png`)
        await writeFile(file, picture())
        await hooks.made(i, {
          outputs: [{ kind: 'image', file, mime: 'image/png', width, height }],
          seed: (seed ?? 0) + i,
          ...(job.recipe.model === 'cloud' ? { cost: yuan(0.2) } : {}),
        })
      }
    },
  }),
  check: async (job) => ({ ok: true, ...(job.recipe.model === 'open' ? {} : { cost: yuan(price) }) }),
  listed: (job) => listed(job, yuan(price)),
  unpriced: (job) => (job.recipe.model === 'open' ? { ...OPEN, task: 'generate' } : undefined),
  priceable: async () => undefined,
  blocked: () => null,
  keepPlace: () => undefined,
  offering: () => ({ models: [], backends: [] }),
  laneOf: () => LOCAL_LANE,
  platforms: { platformOf: () => null, holds: () => false, query: async () => 'unknown' },
  running: () => true,
  steps: stepsOf(),
  task: () => Promise.reject(new Error('no session test runs a task but the one that says so')),
  checkTask: () => Promise.reject(new Error('no session test checks a task but the one that says so')),
  named: () => ({}),
  quoted: async (named) => named,
  newRecipe: () => params().recipe!,
  current: () => undefined,
  starting: () => false,
  provenance: () => undefined,
  used: () => undefined,
  pipeline: () => Promise.reject(new Error('no session test asks for a pipeline')),
  embed: async () => undefined,
}

let dir: string
const sessions: Session[] = []
beforeEach(async () => {
  edits = []
  price = 0.25
  weighed = undefined
  named = undefined
  dir = await mkdtemp(join(tmpdir(), 'picreation-session-'))
})
afterEach(async () => {
  vi.useRealTimers()
  // Saves still in flight would write into the folder while it is removed.
  await Promise.all(sessions.splice(0).map((s) => s.flush()))
  await rm(dir, { recursive: true, force: true })
})

/** A page of person `id`'s, who on a server's kernel is the person `account`. */
const pageOf = (id: string, account?: string): Principal => ({
  id,
  name: id,
  kind: 'person',
  scopes: [...ROLES.member],
  ...(account === undefined ? {} : { account }),
  createdAt: 0,
  expiresAt: null,
})

const params = (overrides: Partial<ImageParams['recipe'] & object> = {}): ImageParams => ({
  name: '灯塔',
  recipe: {
    output: 'image',
    prompt: '雾中灯塔',
    negative: '',
    model: 'moss-image-sft',
    tier: 'high',
    loras: [],
    sampler: 'euler',
    scheduler: 'normal',
    vae: 'auto',
    shift: 5,
    steps: 4,
    cfg: 4.5,
    seed: 7,
    width: 96,
    height: 64,
    count: 2,
    duration: 5,
    fps: 24,
    strength: 0.6,
    control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
    refs: [],
    ...overrides,
  },
  results: [],
  current: 0,
  size: 260,
  steps: [],
  outputs: {},
})

/** A 40×30 photo in `session`'s project, by its asset. */
async function photo(session: Session): Promise<string> {
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#368' } })
    .png()
    .toBuffer()
  return session.project.putAsset(new Uint8Array(png))
}

/**
 * A session of the project in `dir`; with `accountNeeded`, a server's, where several people spend. A failed save or
 * subscriber goes to `error`, which by default fails the test.
 */
async function open(
  types: NodeTypeDef[] = APP_NODE_TYPES,
  using = backends,
  accountNeeded = false,
  error = (e: unknown): void => {
    throw e
  },
) {
  let ids = 0
  let runs: RunState[] = []
  /** Every list of runs the session reported, oldest first. */
  const reported: RunState[][] = []
  /** What the project spent outside runs, read each time the session told the pages it changed. */
  const llm: Cost[][] = []
  /** How many times the session told the pages that what the project spent changed. */
  const spent = { count: 0 }
  /** What the session told the pages of saving the project, oldest first. */
  const saves: SaveState[] = []
  const waiting: (() => void)[] = []
  const busy = () => runs.some((r) => r.state !== 'failed')
  const grants = new Grants()
  const session = new Session(
    await Project.open(dir, 'p', '0.1.0'),
    using,
    {
      update: () => undefined,
      runs: (r) => {
        runs = r
        reported.push(r)
        if (!busy()) waiting.splice(0).forEach((resolve) => resolve())
      },
      llmSpent: () => llm.push(session.ledger.outsideRuns()),
      spent: () => spent.count++,
      save: (state) => saves.push(state),
      openRequests: () => undefined,
      error,
    },
    () => `id${++ids}`,
    await KeptRuns.open(join(dir, 'runs.json'), (e) => {
      throw e
    }),
    grants,
    new NodeTypes(types),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (message) => {
      throw new Error(message)
    }),
    accountNeeded,
    await Activity.open(join(dir, 'agent', 'activity.jsonl'), {
      cut: (text) => text,
      warn: (message) => {
        throw new Error(message)
      },
    }),
  )
  sessions.push(session)
  const create = (p: ImageParams) => {
    const outcome = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params: p } }, undefined)
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  /** Resolves once no run is queued or running. */
  const idle = () => (busy() ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve())
  return { session, create, idle, runs: () => runs, reported, grants, llm, spent, saves }
}

const noteAt = (x: number) => ({ type: TEXT, position: { x, y: 0 }, params: { name: '文本 1', text: '水彩' } })

describe('Session', () => {
  it.each<[string, Partial<Recipe>, boolean, object]>([
    [
      'one that made pictures',
      { model: 'cloud' },
      false,
      { outcome: 'done', changes: [{ field: 'picture', still: true }], cost: [yuan(0.4)] },
    ],
    ['one that failed', { width: 4000, height: 4000 }, false, { outcome: 'failed', reason: '显存不足' }],
    ['one cancelled', {}, true, { outcome: 'failed', reason: '已取消' }],
  ])('has the activity say how a run ended: %s', async (_, recipe, cancelled, expected) => {
    const { session, create, idle } = await open()
    const id = create(params(recipe))
    session.generate([id], { actor: 'user', account: OWNER, call: 'c1' })
    if (cancelled) session.runs.cancel(id)
    await idle()
    const [run] = session.activityFor(OWNER, { limit: 1 }).entries
    expect(run).toMatchObject({ kind: 'run', title: '生成', targets: [{ id, name: '灯塔' }], ...expected })
  })

  it('tells one person on a server what another did, and not what it cost them', async () => {
    const { session, create, idle } = await open(APP_NODE_TYPES, backends, true)
    session.generate([create(params({ model: 'cloud' }))], {
      actor: 'user:ann',
      account: 'ann',
      accountName: '安',
      call: 'c1',
    })
    await idle()
    const seenBy = (account: string) => session.activityFor(account, { limit: 1 }).entries[0]
    expect(seenBy('ann')).toMatchObject({ name: '安', cost: [yuan(0.4)] })
    expect(seenBy('bo')).toMatchObject({ name: '安', outcome: 'done' })
    expect(seenBy('bo')).not.toHaveProperty('cost')
  })

  it('does not tell who stopped another member’s agent what its turn cost', async () => {
    const { session, create, idle } = await open(APP_NODE_TYPES, backends, true)
    const by = { actor: 'external:codex', account: 'ann', turn: 't', call: 'c1' } as const
    session.generate([create(params({ model: 'cloud' }))], by)
    await idle()
    const stop = { actor: 'user:bo', account: 'bo', turn: 't', title: '停止「Codex」' } as const
    session.activity?.add({ id: 'stop', at: Date.now(), kind: 'agent', outcome: 'done', ...stop })
    const turns = (account: string) => session.activityFor(account, { limit: 9 }).turns
    expect([turns('ann'), turns('bo')]).toEqual([{ t: [yuan(0.4)] }, {}])
  })

  describe('what an agent did, undone from its entries', () => {
    const agent = { actor: 'external:codex', turn: 't', turnLabel: 'Codex：换成夜景' } as const
    const me = { actor: 'user' } as const
    const promptOn = (session: Session, id: string) => readImage(session.bus.document.nodes[id])?.recipe?.prompt

    /** A task that made picture `made`, and gave `old`, which was there, other words. */
    async function task(accountNeeded = false) {
      const opened = await open(undefined, undefined, accountNeeded)
      const { session, create } = opened
      const old = create(params({ prompt: '白天' }))
      const by = { ...agent, ...(accountNeeded ? { account: 'ann' } : {}) }
      const run = (command: string, args: unknown, as: object = by) => {
        const outcome = session.bus.execute({ command, args, ...agent, ...as })
        if (!outcome.ok) throw new Error(outcome.message)
        return outcome.result as { id: string }
      }
      const { id: made } = run('node.create', { type: IMAGE, position: { x: 9, y: 9 }, params: params() })
      run('image.setRecipe', { id: old, recipe: { prompt: '夜景' } })
      const entry = () => session.activityFor(OWNER, { limit: 9 }).entries.find((e) => e.title === 'Codex：换成夜景' && e.kind === 'edit')!
      return { ...opened, old, made, run, entry }
    }
    const mine = { actor: 'user', turn: undefined, turnLabel: undefined }

    it('keeps a picture the agent made once it was generated, though all of the task is undone, and says so', async () => {
      const { session, old, made, idle } = await task()
      session.generate([made], { actor: 'external:codex', account: OWNER, turn: 't', call: 'c1' })
      await idle()
      expect(session.bus.undoTurn('t', me)).toMatchObject({ ok: true, result: { held: [made] } })
      expect([readImage(session.bus.document.nodes[made])?.results.length, promptOn(session, old)]).toEqual([2, '白天'])
    })

    it('holds on to new text recognition when undoing the task that created a card with the same image', async () => {
      const { session } = await open()
      const image = { kind: 'image' as const, asset: await photo(session), width: 40, height: 30 }
      const p = params({ creation: { studio: { spec: { kind: 'ocr' }, media: [image] } } })
      const before = { ...image, made: { recipe: p.recipe!, inputs: [], at: 1 }, studioData: { lines: [] } }
      const created = session.bus.execute({
        command: 'node.create',
        args: { type: IMAGE, position: { x: 0, y: 0 }, params: { ...p, results: [before] } },
        ...agent,
      })
      if (!created.ok) throw new Error(created.message)
      const { id } = created.result as { id: string }
      const lines = [{ text: '海边', score: 0.92, box: [0, 0, 1, 1] }]
      const after = { ...before, made: { ...before.made, at: 2 }, studioData: { lines } }
      const args = { id, params: { current: 1, results: [before, after] } }
      expect(session.bus.execute({ command: 'node.setParams', args, actor: 'system' }).ok).toBe(true)
      expect(session.bus.undoTurn('t', me)).toMatchObject({ ok: false, code: 'conflict', held: [id] })
      expect(readImage(session.bus.document.nodes[id])?.results[1]?.studioData?.lines).toEqual(lines)
    })

    it.each<[string, boolean]>([
      ['is being made', false],
      ['was called off, which its platform never confirmed', true],
    ])('keeps a card the agent made while a picture for it %s', async (_, calledOff) => {
      const end = Promise.withResolvers<void>()
      const sent = Promise.withResolvers<void>()
      const { session, idle } = await open(APP_NODE_TYPES, {
        ...backends,
        laneOf: () => laneAt({ plugin: 'acme.cloud', cloud: true }),
        runner: () => ({
          generate: async (_, hooks) => {
            const call = hooks.paid!(0, { backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' })
            await call.sending(yuan(0.6))
            await call.submitted({ id: 'job' })
            sent.resolve()
            await end.promise
            throw call.failed(hooks.signal.reason, hooks.signal.reason)
          },
        }),
      })
      const outcome = session.bus.execute({
        command: 'node.create',
        args: { type: IMAGE, position: { x: 9, y: 9 }, params: params({ model: 'cloud', count: 1 }) },
        ...agent,
      })
      const { id } = (outcome as { result: { id: string } }).result
      session.generate([id], { actor: 'external:codex', account: OWNER, turn: 't', call: 'c1' })
      await sent.promise
      if (calledOff) {
        session.runs.cancel(id)
        end.resolve()
        await idle()
      }
      const undone = session.bus.undoTurn('t', me)
      const kept = !!session.bus.document.nodes[id]
      session.runs.cancel(id)
      end.resolve()
      await idle()
      expect([undone, kept]).toEqual([expect.objectContaining({ ok: false, code: 'conflict', held: [id] }), true])
    })

    it('takes back a card the agent made whose platform charged for it and gave nothing, and one undo brings it back', async () => {
      const { session, idle } = await open(APP_NODE_TYPES, {
        ...backends,
        laneOf: () => laneAt({ plugin: 'acme.cloud', cloud: true }),
        runner: () => ({
          generate: async (_, hooks) => {
            const call = hooks.paid!(0, { backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' })
            await call.sending(yuan(0.6))
            await call.submitted({ id: 'job' })
            const nothing = new PluginError('没有结果', 'acme.cloud', 'empty', [], undefined, { cost: yuan(0.6), empty: 'done' })
            throw call.failed(nothing, nothing)
          },
        }),
      })
      const outcome = session.bus.execute({
        command: 'node.create',
        args: { type: IMAGE, position: { x: 9, y: 9 }, params: params({ model: 'cloud', count: 1 }) },
        ...agent,
      })
      const { id } = (outcome as { result: { id: string } }).result
      session.generate([id], { actor: 'external:codex', account: OWNER, turn: 't', call: 'c1' })
      await idle()
      expect(session.openRequests(OWNER)).toMatchObject([{ node: id, empty: 'charged' }])
      expect(undoTask(session, me, { task: 't' })).toMatchObject({ ok: true })
      expect(session.bus.document.nodes[id]).toBeUndefined()
      session.bus.undo(me)
      expect(session.bus.document.nodes[id]).toBeDefined()
    })

    it('takes away a card the agent made whose run still waits in the queue, and the run', async () => {
      const { session, old, made, idle } = await task()
      session.generate([old, made], { actor: 'external:codex', account: OWNER, turn: 't', call: 'c1' })
      expect(session.runs.states().find((r) => r.node === made)?.state).toBe('queued')
      session.bus.undoTurn('t', me)
      const gone = !session.bus.document.nodes[made] && !session.runs.has(made)
      await idle()
      expect(gone).toBe(true)
    })

    it('still takes away a picture the person made themselves, with what was generated on it', async () => {
      const { session, create, idle } = await open()
      const id = create(params())
      session.generate([id], { actor: 'user', account: OWNER, call: 'c1' })
      await idle()
      session.bus.undo(me)
      expect(session.bus.document.nodes[id]).toBeUndefined()
    })

    it('takes back one card, and says its entry is undone once every card of it is', async () => {
      const { session, old, made, entry } = await task()
      const undo = (id: string) => undoTask(session, me, { task: 't', cards: [id] })
      expect(undo(old)).toMatchObject({ ok: true })
      expect([promptOn(session, old), !!session.bus.document.nodes[made], !!entry().undone]).toEqual(['白天', true, false])
      expect(undo(made)).toMatchObject({ ok: true })
      expect([session.bus.document.nodes[made], entry().undone]).toEqual([undefined, true])
      session.bus.undo(me)
      expect([!!session.bus.document.nodes[made], entry().undone]).toEqual([true, false])
      const [redo, undone] = session.activityFor(OWNER, { limit: 2 }).entries
      expect([redo, undone]).toMatchObject([
        { kind: 'redo', of: [entry().id], targets: [{ id: made }] },
        { kind: 'undo', of: [entry().id], targets: [{ id: made }] },
      ])
    })

    describe('with a picture it made in the place of another', () => {
      const shown = (session: Session, id: string) => {
        const p = readImage(session.bus.document.nodes[id])!
        return [shownResult(p)?.asset, p.results.length]
      }
      /** `did` the task to `old` besides, whose picture was made for the person first; `was` and `is` are what that shows and has. */
      async function generated(did: 'words' | 'nothing', account?: string) {
        const opened = did === 'words' ? await task(!!account) : { ...(await open(undefined, undefined, !!account)), old: '' }
        const { session, create, idle } = opened
        const old = opened.old || create(params())
        const by = { account: account ?? OWNER, turn: 't' }
        session.generate([old], { actor: 'user', account: OWNER, call: 'c0' })
        await idle()
        const was = shown(session, old)
        session.generate([old], { actor: 'external:codex', ...by, call: 'c1' })
        await idle()
        return { ...opened, old, was, is: shown(session, old) }
      }

      it.each(['words', 'nothing'] as const)(
        'shows the picture it had before again and keeps the new one, the task having changed %s else, and one undo brings the new one back',
        async (did) => {
          const { session, old, was, is } = await generated(did)
          expect(undoTask(session, me, { task: 't' })).toMatchObject({ ok: true })
          expect(shown(session, old)).toEqual([was[0], is[1]])
          expect(session.bus.undo(me)).toMatchObject({ ok: true, result: { restored: true } })
          expect(shown(session, old)).toEqual(is)
          session.bus.redo(me)
          expect(shown(session, old)).toEqual([was[0], is[1]])
        },
      )

      it('keeps the name of a private turn, which tells nobody what it did', async () => {
        const { session } = await open()
        session.turnBegan('t', 'agent:builtin')
        const pia = { actor: 'agent:builtin', turn: 't', turnLabel: '小派：私人对话' } as const
        session.bus.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params: params() }, ...pia })
        session.turnEnded('t', '小派：私人对话')
        expect(session.history().undo).toBe('小派：私人对话')
      })

      it('goes back with a whole turn of 小派 at one press and comes again with one redo, and its entry says so', async () => {
        const { session, create, idle } = await open()
        const old = create(params({ prompt: '白天' }))
        session.generate([old], { actor: 'user', account: OWNER, call: 'c0' })
        await idle()
        const was = shown(session, old)
        const pia = { actor: 'agent:builtin', turn: 't', turnLabel: '小派：换成夜景' } as const
        session.turnBegan('t', pia.actor)
        session.bus.execute({ command: 'image.setRecipe', args: { id: old, recipe: { prompt: '夜景' } }, ...pia })
        session.generate([old], { actor: pia.actor, account: OWNER, turn: 't', call: 'c1' })
        await idle()
        await session.ledger.add({ at: 1, actor: pia.actor, kind: 'run', turn: 't', title: '生成', cost: [yuan(0.2)], estimated: false })
        session.turnEnded('t', '小派：换成夜景')
        const is = [promptOn(session, old), ...shown(session, old)]
        const undone = () => session.activityFor(OWNER, { limit: 9 }).entries.find((e) => e.kind === 'edit' && e.turn === 't')?.undone
        const parts = { bus: () => session.bus, ask: () => expect.fail('nothing was changed since'), session: () => session }
        expect(await undoAsking(parts, 'user', undefined)).toMatchObject({
          result: { label: '小派：重画了 1 张图，改了 1 处', turn: 't', paid: true },
        })
        expect([promptOn(session, old), ...shown(session, old), undone()]).toEqual(['白天', was[0], is[2], true])
        expect(session.redo('user')).toMatchObject({ ok: true, result: { label: '小派：重画了 1 张图，改了 1 处' } })
        expect([promptOn(session, old), ...shown(session, old), undone()]).toEqual([...is, false])
      })

      it.each([
        ['as it ran', false],
        ['once it was over', true],
      ])('takes back a turn of 小派 that only drew a picture anew %s, before what the person did earlier', async (_, isLate) => {
        const { session, create, idle } = await open()
        const old = create(params({ prompt: '白天' }))
        session.generate([old], { actor: 'user', account: OWNER, call: 'c0' })
        await idle()
        const was = shown(session, old)
        session.turnBegan('t', 'agent:builtin')
        const draw = async () => {
          session.generate([old], { actor: 'agent:builtin', account: OWNER, turn: 't', call: 'c1' })
          await idle()
        }
        if (!isLate) await draw()
        session.turnEnded('t', '小派：换成夜景')
        if (isLate) await draw()
        const is = shown(session, old)
        const run = () => session.activityFor(OWNER, { limit: 9 }).entries.find((e) => e.kind === 'run' && e.turn === 't')?.undone
        expect(session.history().undo).toBe('小派：重画了 1 张图')
        const parts = { bus: () => session.bus, ask: () => expect.fail('nothing was changed since'), session: () => session }
        expect(await undoAsking(parts, 'user', undefined)).toMatchObject({ ok: true })
        expect([shown(session, old), run()]).toEqual([[was[0], is[1]], true])
        session.redo('user')
        expect([shown(session, old), run()]).toEqual([is, false])
        expect(undoTask(session, me, { task: 't' })).toMatchObject({ ok: true })
        expect([shown(session, old), run()]).toEqual([[was[0], is[1]], true])
      })

      it('names what a redo brings back apart from a picture that came once it was undone, and both together after it', async () => {
        const { session, create, idle } = await open()
        const old = create(params())
        session.generate([old], { actor: 'user', account: OWNER, call: 'c0' })
        await idle()
        const pia = { actor: 'agent:builtin', turn: 't', turnLabel: '小派：换成夜景' } as const
        session.turnBegan('t', pia.actor)
        for (const x of [0, 1])
          session.bus.execute({ command: 'node.create', args: { type: IMAGE, position: { x, y: 0 }, params: params() }, ...pia })
        session.turnEnded('t', pia.turnLabel)
        const undo = () => undoAsking({ bus: () => session.bus, ask: () => expect.fail('nothing was changed since') }, 'user', undefined)
        await undo()
        session.generate([old], { actor: pia.actor, account: OWNER, turn: 't', call: 'c1' })
        await idle()
        expect(session.history()).toMatchObject({ undo: '小派：重画了 1 张图', redo: '小派：加了 2 张图' })
        session.redo('user')
        expect(session.history().undo).toBe('小派：加了 2 张图，重画了 1 张图')
        expect(await undo()).toMatchObject({ result: { label: '小派：加了 2 张图，重画了 1 张图' } })
      })

      it('does not say who drew over its picture since, which the app wrote for whoever asked', async () => {
        const { session, create, idle } = await open()
        const cards = [create(params()), create(params())]
        session.turnBegan('t', 'agent:builtin')
        for (const call of ['c0', 'c1', 'c2']) {
          const isPia = call === 'c1'
          session.generate(call === 'c2' ? cards.slice(1) : cards, {
            actor: isPia ? 'agent:builtin' : 'external:codex',
            account: OWNER,
            turn: isPia ? 't' : 'u',
            call,
          })
          await idle()
          if (isPia) session.turnEnded('t', '小派：换成夜景')
        }
        const asked: string[] = []
        const ask = async ({ title }: { title: string }) => (asked.push(title), { action: 'decline' as const })
        await undoAsking({ bus: () => session.bus, ask, session: () => session }, 'user', undefined)
        expect(asked).toEqual(['其中 1 处之后又改过'])
      })

      it('asks before it takes back a turn’s pictures where the person has chosen another since, which stays', async () => {
        const { session, create, idle } = await open()
        const cards = [create(params()), create(params())] as const
        session.generate([...cards], { actor: 'user', account: OWNER, call: 'c0' })
        await idle()
        session.turnBegan('t', 'agent:builtin')
        session.generate([...cards], { actor: 'agent:builtin', account: OWNER, turn: 't', call: 'c1' })
        await idle()
        const current = () => cards.map((id) => readImage(session.bus.document.nodes[id])?.current)
        const [, drawn] = current()
        session.bus.execute({ command: 'image.setCurrent', args: { id: cards[0], index: 1 }, actor: 'user' })
        session.turnEnded('t', '小派：换成夜景')
        const asked: string[] = []
        const ask = async ({ title }: { title: string }) => (asked.push(title), { action: 'accept' as const, values: {} })
        await undoAsking({ bus: () => session.bus, ask, session: () => session }, 'user', undefined)
        expect([asked, drawn, current()]).toEqual([['你之后改过其中 1 处'], 2, [1, 0]])
      })

      it('takes back that of one card alone', async () => {
        const { session, old, made, was, is } = { made: '', ...(await generated('words')) }
        undoTask(session, me, { task: 't', cards: [made] })
        expect(shown(session, old)).toEqual(is)
        undoTask(session, me, { task: 't', cards: [old] })
        expect(shown(session, old)).toEqual([was[0], is[1]])
      })

      it('leaves the picture the person has chosen since', async () => {
        const { session, old, is } = await generated('words')
        const chosen = readImage(session.bus.document.nodes[old])!.results.length - 1
        session.bus.execute({ command: 'node.setParams', args: { id: old, params: { current: chosen } }, actor: 'user' })
        const now = shown(session, old)
        expect(now).not.toEqual(is)
        undoTask(session, me, { task: 't' })
        expect(shown(session, old)).toEqual(now)
      })

      it('leaves the picture shown when undoing that, once someone has deleted the one it would show', async () => {
        const { session, old, was } = await generated('nothing')
        undoTask(session, me, { task: 't' })
        const { results } = readImage(session.bus.document.nodes[old])!
        const args = { id: old, assets: results.map(({ asset }) => asset).filter((asset) => asset !== was[0]) }
        expect(session.bus.execute({ command: 'image.removeResults', args, actor: 'user:b' })).toMatchObject({ ok: true })
        session.bus.undo(me)
        expect(shown(session, old)).toEqual([was[0], 1])
      })

      it('changes nothing the second time it is asked, as when the first answer was lost', async () => {
        const { session, old } = await generated('words')
        undoTask(session, me, { task: 't' })
        const after = session.bus.document
        expect(undoTask(session, me, { task: 't' })).toMatchObject({ ok: false })
        expect(session.bus.document).toBe(after)
        expect(promptOn(session, old)).toBe('白天')
      })

      it('puts it back though the project was closed since', async () => {
        const { session, old, was, is } = await generated('nothing')
        await session.close()
        const { session: again } = await open()
        expect(undoTask(again, me, { task: 't' })).toMatchObject({ ok: true })
        expect(shown(again, old)).toEqual([was[0], is[1]])
      })

      it('puts back for a person on a server only what was made for them', async () => {
        const { session, old, was, is } = await generated('nothing', 'ann')
        const undo = (account: string) => undoTask(session, { actor: `user:${account}`, account, only: true }, { task: 't' })
        expect(undo('bo')).toMatchObject({ code: 'denied' })
        expect(shown(session, old)).toEqual(is)
        expect(undo('ann')).toMatchObject({ ok: true })
        expect(shown(session, old)[0]).toBe(was[0])
      })
    })

    it('answers which words the person has written since, and changes nothing until it is told what becomes of them', async () => {
      const { session, old, made, run } = await task()
      run('image.setRecipe', { id: old, recipe: { prompt: '黄昏', seed: 7 } }, mine)
      run('node.move', { moves: [{ id: made, position: { x: 0, y: 0 } }] }, mine)
      const before = session.bus.document
      expect(undoTask(session, me, { task: 't' })).toMatchObject({
        code: 'edited',
        rev: session.bus.rev,
        edits: expect.arrayContaining([
          { node: old, field: 'recipe.prompt', before: { text: '夜景' }, after: { text: '黄昏' } },
          { node: made, field: 'card' },
        ]),
      })
      expect(session.bus.document).toBe(before)
    })

    it.each([
      ['keep', '黄昏', true],
      ['replace', '白天', false],
    ] as const)('told to %s what the person wrote since, does so and leaves their other fields', async (choice, prompt, stays) => {
      const { session, old, made, run } = await task()
      run('image.setRecipe', { id: old, recipe: { prompt: '黄昏', seed: 7 } }, mine)
      run('node.move', { moves: [{ id: made, position: { x: 0, y: 0 } }] }, mine)
      const outcome = undoTask(session, me, { task: 't', edited: { choice, rev: session.bus.rev } })
      expect(outcome.ok).toBe(choice === 'replace')
      expect([promptOn(session, old), readImage(session.bus.document.nodes[old])?.recipe?.seed]).toEqual([prompt, 7])
      expect(session.bus.document.nodes[made] !== undefined).toBe(stays)
    })

    it('records of an undo which cards kept what the person wrote since', async () => {
      const { session, old, run } = await task()
      run('image.setRecipe', { id: old, recipe: { prompt: '黄昏' } }, mine)
      run('node.move', { moves: [{ id: old, position: { x: 5, y: 0 } }] }, { actor: 'external:codex', turn: 't' })
      undoTask(session, me, { task: 't', edited: { choice: 'keep', rev: session.bus.rev } })
      expect(session.activity!.list(1).entries[0]).toMatchObject({ kind: 'undo', kept: [old] })
    })

    it('has nothing to undo of what was done before the project was opened', async () => {
      const { session } = await task()
      await session.close()
      const { session: again } = await open()
      expect(undoTask(again, me, { task: 't' })).toMatchObject({ code: 'nothing_to_undo' })
    })

    it('asks again when what it asked about was changed before the answer, and changes nothing by then', async () => {
      const { session, old, run } = await task()
      const write = (prompt: string) => run('image.setRecipe', { id: old, recipe: { prompt } }, mine)
      write('黄昏')
      const { rev } = undoTask(session, me, { task: 't' })
      write('清晨')
      expect(undoTask(session, me, { task: 't', edited: { choice: 'replace', rev } })).toMatchObject({
        code: 'edited',
        edits: [{ field: 'recipe.prompt', after: { text: '清晨' } }],
      })
      expect(promptOn(session, old)).toBe('清晨')
    })

    it('leaves what an agent did for one person on a server to that person and the project’s owner', async () => {
      const { session, old } = await task(true)
      const undo = (account: string) => undoTask(session, { actor: `user:${account}`, account, only: true }, { task: 't' })
      expect(undo('bo')).toMatchObject({ code: 'denied' })
      expect(undo('ann')).toMatchObject({ ok: true })
      expect(promptOn(session, old)).toBe('白天')
      session.bus.undoByAccount('ann', { actor: 'user:ann' })
      expect(undoTask(session, { actor: 'user:owner' }, { task: 't' })).toMatchObject({ ok: true })
    })
  })

  it('rejects edits left in flight by a different project even when both are at revision zero', async () => {
    const { session } = await open()
    const args = { put: [{ id: 'story/episode-1', params: { title: '', script: '海港', shots: [] } }], remove: [] }
    const result = session.execute({ command: 'film.save', documentId: 'another-project', baseRev: 0, args }, undefined)
    expect(result).toMatchObject({ ok: false, code: 'stale' })
    expect(session.bus.document.nodes).toEqual({})
  })

  it('writes the same draft again after a disk failure without making a second undo step', async () => {
    const { session } = await open(undefined, undefined, false, () => undefined)
    vi.spyOn(session.project, 'save').mockRejectedValueOnce(new Error('磁盘已满'))
    const args = { put: [{ id: 'story/episode-1', params: { title: '', script: '潮声', shots: [] } }], remove: [] }
    const request = { command: 'film.save', args, documentId: session.documentId, baseRev: 0 }
    expect(session.execute(request, undefined).ok).toBe(true)
    await session.flush()
    expect(session.saved.state).toBe('failed')
    expect(session.execute(request, undefined).ok).toBe(true)
    await session.flush()
    expect(session.saved.state).toBe('saved')
    expect(session.bus.rev).toBe(1)
    const saved = JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))
    expect(saved.document.nodes['story/episode-1'].params.script).toBe('潮声')
  })

  it.each<[string, (x: number) => object]>([
    ['canvas.paste', (x) => ({ nodes: ['a', 'b'].map((key) => ({ key, ...noteAt(x) })), edges: [] })],
    ['node.create', noteAt],
  ])('%s sent again after a restart adds nothing, and answers with the cards the first made', async (command, args) => {
    const send = (session: Session, id: string, x = 0) => {
      const outcome = session.execute({ command, args: args(x), id }, undefined)
      return outcome.ok ? outcome.result : outcome.message
    }
    const { session } = await open()
    const first = send(session, 'r1') as { id?: string; ids?: string[] }
    await session.close(true)
    const { session: again } = await open()
    expect(send(again, 'r1')).toEqual(first)
    const there = Object.keys(again.bus.document.nodes)
    expect(there).toEqual(first.ids ?? [first.id])
    // A sender may count its ids anew at each start.
    const { session: other } = await open()
    send(other, 'r1', 900)
    send(other, 'r2')
    expect(Object.keys(other.bus.document.nodes)).toHaveLength(3 * there.length)
  })

  it('has a card of a shot keep its words when undoing what added the shot takes that away', async () => {
    const { session, create } = await open()
    const words = { source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
    const shots = [{ id: 's1', number: '1', action: '渡轮靠岸', ...words }]
    const args = { put: [{ id: 'story/episode-1', params: { title: '', script: '', shots } }], remove: [] }
    session.execute({ command: 'film.save', args }, pageOf('a'))
    const id = create({ ...params({ prompt: '' }), shotId: 's1' })
    session.bus.undoByActor('user:a', { actor: 'user:a' })
    expect(readImage(session.bus.document.nodes[id])?.recipe?.prompt).toBe('渡轮靠岸')
  })

  it('tells the pages a burst of changes is being saved, then once that the file has them all', async () => {
    const { session, create, saves } = await open()
    create(params())
    create(params({ prompt: '海边' }))
    await session.flush()
    expect(saves).toEqual([{ state: 'saving' }, { state: 'saved' }])
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')).document.nodes).toEqual(session.bus.document.nodes)
  })

  it.each([
    ['the last save fails, says the file lacks the changes and why', [false, true], { state: 'failed', reason: '磁盘已满' }],
    ['an earlier save fails but the last writes them all, says it is saved', [true, false], { state: 'saved' }],
  ] as const)('when, of a burst of changes, %s', async (_, fails, last) => {
    const errors: unknown[] = []
    const { session, create, saves } = await open(undefined, undefined, false, (e) => errors.push(e))
    const save = vi.spyOn(session.project, 'save')
    // Each save fails in its turn, as the project runs its saves one after another.
    for (const fail of fails)
      save.mockImplementationOnce(async (doc: ProjectDocument) => {
        await Project.prototype.save.call(session.project, doc)
        if (fail) throw new Error('磁盘已满')
      })
    create(params())
    create(params({ prompt: '海边' }))
    await session.flush()
    expect(saves).toEqual([{ state: 'saving' }, last])
    expect(errors).toEqual([new Error('磁盘已满')])
  })

  it('shows a page that opens after a failed save that it failed, until a later change is written', async () => {
    const { session, create, saves } = await open(undefined, undefined, false, () => undefined)
    vi.spyOn(session.project, 'save').mockRejectedValueOnce(new Error('磁盘已满'))
    create(params())
    await session.flush()
    expect(session.saved).toEqual({ state: 'failed', reason: '磁盘已满' })
    create(params({ prompt: '海边' }))
    await session.flush()
    expect(saves.at(-1)).toEqual({ state: 'saved' })
    expect(session.saved).toEqual({ state: 'saved' })
  })

  it('lets an agent delete a picture only with a grant the kernel issued for it', async () => {
    const { session, create, grants } = await open()
    const id = create(params())
    const remove = (grant?: string) =>
      session.bus.execute({ command: 'node.delete', args: { ids: [id] }, actor: 'agent:a', ...(grant ? { grant } : {}) })
    expect(remove()).toMatchObject({ ok: false, code: 'denied', rev: 1 })
    expect(session.bus.document.nodes[id]).toBeDefined()
    expect(remove(grants.issue('agent:a', 'node.delete'))).toMatchObject({ ok: true, rev: 2 })
  })

  it("keeps an agent's grant unused when its write is refused for a revision the document never reached", async () => {
    const { session, create, grants } = await open()
    const id = create(params())
    const grant = grants.issue('agent:a', 'node.delete')
    const remove = (baseRev: number) =>
      session.bus.execute({ command: 'node.delete', args: { ids: [id] }, actor: 'agent:a', grant, baseRev })
    expect(remove(9)).toMatchObject({ ok: false, code: 'stale' })
    expect(remove(1)).toMatchObject({ ok: true })
  })

  it('lets an agent undo, which can delete what someone made, only with a grant the kernel issued for it', async () => {
    const { session, create, grants } = await open()
    const id = create(params())
    const undo = (grant?: string) => session.bus.undo({ actor: 'agent:a', ...(grant ? { grant } : {}) })
    expect(undo()).toMatchObject({ ok: false, code: 'denied', rev: 1 })
    expect(undo(grants.issue('agent:a', 'undo'))).toMatchObject({ ok: true, rev: 2 })
    expect(session.bus.document.nodes[id]).toBeUndefined()
  })

  it('adds a finished run as the current results of the picture, made from the recipe it ran with', async () => {
    const { session, create, idle } = await open()
    const id = create(params())
    session.generate([id])
    await idle()
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.results.map((r) => [r.width, r.height, r.made?.seed])).toEqual([
      [96, 64, 7],
      [96, 64, 8],
    ])
    expect(p?.current).toBe(0)
    expect(freshness(session.bus.document, id)).toBe('fresh')
  })

  /** Picture `a`, already made once, and picture `b`, which uses it as 参考. */
  async function chained(using = backends) {
    const opened = await open(APP_NODE_TYPES, using)
    const { session, create, idle } = opened
    const a = create(params({ count: 1 }))
    const b = create(params({ count: 1, prompt: '灯塔下的船' }))
    session.generate([a])
    await idle()
    session.execute({ command: 'edge.connect', args: { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } } }, undefined)
    const image = (id: string) => readImage(session.bus.document.nodes[id])!
    const made = (id: string) => currentResult(image(id))?.made
    return { ...opened, a, b, made, asset: (id: string) => currentResult(image(id))?.asset }
  }

  it.each([
    ['upstream first', (a: string, b: string) => [a, b]],
    ['the picture that uses the other first', (a: string, b: string) => [b, a]],
  ])('makes a picture after the one it uses in one call, from its new picture, asked %s', async (_, order) => {
    const { session, idle, a, b, made, asset } = await chained()
    session.generate(order(a, b))
    await idle()
    expect(made(b)?.inputs.map((i) => i.asset)).toEqual([asset(a)])
    expect(freshness(session.bus.document, b)).toBe('fresh')
  })

  it.each([
    ['starts beside a picture made on this machine', () => undefined, 'running'],
    [
      'with an edit step on waits for it, as its steps may run on this machine',
      (session: Session, _: string, b: string) =>
        session.execute(
          {
            command: 'image.setSteps',
            args: { id: b, steps: [{ id: 's', on: true, kind: FREE, version: 1, settings: { brightness: 0 } }] },
          },
          undefined,
        ),
      'queued',
    ],
    [
      'that uses it waits for its new picture',
      (session: Session, a: string, b: string) =>
        session.execute(
          { command: 'edge.connect', args: { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } } },
          undefined,
        ),
      'queued',
    ],
  ] as const)('a picture made at a cloud platform %s', async (_, change, state) => {
    const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, laneOf: (m) => (m === 'cloud' ? cloud : LOCAL_LANE) })
    const a = create(params({ count: 1 }))
    const b = create(params({ count: 1, model: 'cloud' }))
    session.generate([a])
    await idle()
    change(session, a, b)
    session.generate([a, b])
    expect(session.runs.states().map((r) => r.state)).toEqual(['running', state])
    await idle()
  })

  it.each([
    ['fails', ['已生成 2 张，第 3 张失败：余额不足']],
    ['is cancelled', []],
  ])('leaves on the picture the two results paid for when the third of four %s', async (what, says) => {
    const third = Promise.withResolvers<void>()
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      runner: () => ({
        generate: async (job, hooks) => {
          await backends.runner(() => null).generate({ ...job, recipe: { ...job.recipe, count: 2 } }, hooks)
          third.resolve()
          if (what === 'fails') throw new Error('余额不足')
          await new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new Error('cancelled'))))
        },
      }),
    })
    const id = create(params({ model: 'cloud', count: 4 }))
    session.generate([id])
    await third.promise
    if (what === 'is cancelled') session.runs.cancel(id)
    await idle()
    expect(readImage(session.bus.document.nodes[id])?.results).toHaveLength(2)
    expect(session.ledger.total()).toEqual([yuan(0.4)])
    expect(session.runs.states().map((r) => r.state === 'failed' && r.message)).toEqual(says)
  })

  it('lets an engine that keeps its jobs go on with one only once that is written down', async () => {
    const engines = await RequestFolders.create()
    const real = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      engines,
    )
    const [written, handing] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const went = vi.fn()
    real.attach([{ id: 'comfy', name: 'ComfyUI', plugin: 'c', version: '1.0.0' }], {
      check: async () => ({ ok: true }),
      generate: async (_: string, _request: GenerateRequest, call: Call) => {
        const kept = call.submitted({ key: 'k' })
        handing.resolve()
        await kept
        went()
        throw new Error('没有生成')
      },
    } as unknown as BackendCalls)
    const models = [{ id: 'local', name: 'local', tiers: ['high'], capabilities: ['text-to-image'] }]
    real.catalog('comfy', { ...nothing(''), ready: true, models })
    const set = vi.spyOn(KeptRuns.prototype, 'set').mockImplementation((kept) => (kept.state ? written.promise : Promise.resolve()))
    onTestFinished(() => set.mockRestore())
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, runner: (path) => real.runner(path) })
    session.generate([create(params({ model: 'local', count: 1 }))])
    await handing.promise
    await new Promise((resolve) => setImmediate(resolve))
    expect(went).not.toHaveBeenCalled()
    written.resolve()
    await idle()
    expect(went).toHaveBeenCalledOnce()
    await engines.close()
  })

  /** A run of ann's on a platform that has its job, which she called off and the platform never confirms; its plugin `says` when it sends. */
  async function cancelledCloud(full = false, says = true) {
    const end = Promise.withResolvers<void>()
    const sent = Promise.withResolvers<void>()
    const states: unknown[] = []
    const using: SessionBackends = {
      ...backends,
      laneOf: () => laneAt({ plugin: 'acme.cloud', cloud: true }),
      runner: () => ({
        generate: async (_, hooks) => {
          const call = hooks.paid!(0, { backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' })
          states.push(call.state)
          if (call.state === undefined && says) await call.sending(yuan(0.6))
          await call.submitted({ id: 'private-job-token' })
          sent.resolve()
          await end.promise
          throw call.failed(hooks.signal.reason, hooks.signal.reason)
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, using, false, () => undefined)
    const node = create(params({ model: 'cloud', count: 1 }))
    session.generate([node], { actor: 'user:ann', account: 'ann' })
    await sent.promise
    await session.flush()
    // A disk that is full from here on.
    const file = join(dir, 'runs.json')
    if (full) {
      await rename(file, join(dir, 'original'))
      await mkdir(join(file, 'in-the-way'), { recursive: true })
    }
    session.runs.cancel(node)
    end.resolve()
    const roomAgain = async () => {
      await rm(file, { recursive: true })
      await rename(join(dir, 'original'), file)
    }
    return { session, create, node, idle, using, states, roomAgain }
  }

  it.each([
    ['', true],
    [', of a plugin made before those said when they send', false],
  ])('shows a cancelled request nobody confirmed%s only to whoever sent it, without its job, until they dismiss it', async (_, says) => {
    const { session, node, idle, using, states } = await cancelledCloud(false, says)
    await idle()
    await session.close(true)
    const next = await open(APP_NODE_TYPES, using)
    next.session.resume()
    const shown = {
      id: expect.any(String),
      title: '生成',
      node,
      kind: 'generate',
      platform: '云平台',
      ...(says ? { cost: yuan(0.6) } : {}),
      at: expect.any(Number),
    }
    const [request, ...others] = next.session.openRequests('ann')
    expect([request, others, next.session.openRequests('bob')]).toEqual([
      { ...shown, status: 'stopped', away: true, checkable: true },
      [],
      [],
    ])
    expect(() => next.session.dismissRequest('bob', request!.id)).toThrow(expect.objectContaining({ code: 'not-found' }))
    next.session.dismissRequest('ann', request!.id)
    expect(next.session.openRequests('ann')).toEqual([])
    // Sent once, and not taken up again.
    expect(states).toEqual([undefined])
  })

  it.each<[string, string, string, string]>([
    ['left a job at its platform open', 'io', '结果无法写入', '结果无法写入'],
    ['keeps what a job made from here', 'unfetched', '稍后重试', '任务已完成并计费，但结果没有保存：稍后取回结果'],
  ])('says what kind of failure %s, apart from the words for it', async (_, code, words, message) => {
    const using: SessionBackends = {
      ...backends,
      laneOf: () => laneAt({ plugin: 'acme.cloud', cloud: true }),
      runner: () => ({
        generate: async (_, hooks) => {
          const call = hooks.paid!(0, { backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' })
          await call.sending(yuan(0.6))
          await call.submitted({ id: 'job' })
          const error = new PluginError(words, 'acme.cloud', code, [], 'EACCES')
          throw call.failed(error, error)
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, using, false, () => undefined)
    session.generate([create(params({ model: 'cloud', count: 1 }))])
    await idle()
    const [request] = session.openRequests(OWNER)
    expect(request).toMatchObject({ status: 'lost' })
    expect(session.runs.states()).toMatchObject([{ state: 'failed', code, message, detail: 'EACCES', request: request!.id }])
  })

  it('goes on as before when it cannot close, as what became of a cancelled request cannot be written, until it can', async () => {
    const { session, create, node, using, roomAgain } = await cancelledCloud(true)
    await expect(session.close()).rejects.toThrow('任务记录还未保存')
    const later = create(params())
    await session.flush()
    expect(Object.keys(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')).document.nodes)).toEqual([node, later])
    await roomAgain()
    await session.close()
    const next = await open(APP_NODE_TYPES, using)
    expect(next.session.openRequests('ann')).toEqual([expect.objectContaining({ status: 'stopped', checkable: true })])
  })

  it('quits with a cancelled request it cannot write down, whose job the next start follows from what the file still has', async () => {
    const { session, using, states, roomAgain } = await cancelledCloud(true)
    await session.close(true)
    await roomAgain()
    const next = await open(APP_NODE_TYPES, using)
    next.session.resume()
    await next.idle()
    expect(states).toEqual([undefined, { id: 'private-job-token' }])
  })

  it('starts no run as it closes, not even a cloud one that waited for a picture of a run it cancels', async () => {
    const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
    const sent: string[] = []
    const { generate } = backends.runner(() => null)
    const runner = () => ({
      generate: (job: Parameters<typeof generate>[0], hooks: Parameters<typeof generate>[1]) => (sent.push(job.node), generate(job, hooks)),
    })
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      runner,
      laneOf: (m) => (m === 'cloud' ? cloud : LOCAL_LANE),
    })
    const [a, b, c] = [create(params({ count: 1 })), create(params({ count: 1 })), create(params({ count: 1, model: 'cloud' }))]
    session.generate([b])
    await idle()
    session.execute({ command: 'edge.connect', args: { from: { node: b, port: 'image' }, to: { node: c, port: 'reference' } } }, undefined)
    sent.length = 0
    session.generate([a, b, c])
    await session.close()
    expect(sent).toEqual([a])
  })

  it('waits a run kept from before a restart where the model it was queued with runs, not where its picture’s model runs now', async () => {
    const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
    const lanes: SessionBackends = { ...backends, laneOf: (m) => (m === 'cloud' ? cloud : LOCAL_LANE) }
    const first = await open(APP_NODE_TYPES, lanes)
    const [other, id] = [first.create(params({ count: 1 })), first.create(params({ count: 1, model: 'cloud' }))]
    await first.session.close()
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({ job: { node: id, recipe: params({ count: 1 }).recipe!, inputs: [] }, results: [], index: 0 })
    const { session, idle } = await open(APP_NODE_TYPES, lanes)
    session.resume()
    session.continueRuns([id], undefined)
    session.generate([other])
    expect(session.runs.states().map((r) => [r.node, r.state])).toEqual([
      [id, 'running'],
      [other, 'queued'],
    ])
    await idle()
  })

  it.each(['at once', 'after a restart'])(
    'neither makes nor charges for the first picture of a shot that has got one on another card by its turn, %s',
    async (when) => {
      let opened = await open()
      const [ahead, id] = [opened.create(params({ count: 1 })), opened.create({ ...params({ model: 'cloud' }), shotId: 's1' })]
      const other = { ...params(), shotId: 's1', results: [{ asset: await photo(opened.session), width: 40, height: 30 }] }
      if (when === 'at once') {
        opened.session.generate([ahead, id], undefined, { missing: true })
        opened.create(other)
      } else {
        const { session } = opened
        const waiting = Promise.withResolvers<never>()
        const priceable = vi.spyOn(backends, 'priceable').mockReturnValue(waiting.promise)
        session.generate([ahead, id], undefined, { missing: true })
        opened.create(other)
        await session.close(true)
        priceable.mockRestore()
        opened = await open()
        opened.session.resume()
        opened.session.continueRuns([ahead, id], undefined)
      }
      await opened.idle()
      const made = (node: string) => readImage(opened.session.bus.document.nodes[node])!.results.length
      expect([made(id), opened.session.ledger.total(), opened.session.runs.states()]).toEqual([0, [], []])
    },
  )

  it('waits a generation where the model of the job the budget gate weighed runs, not where its picture’s model runs now', async () => {
    const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, laneOf: (m) => (m === 'cloud' ? cloud : LOCAL_LANE) })
    const [busy, id] = [create(params({ count: 1 })), create(params({ count: 1, model: 'cloud' }))]
    const job = session.job(id, undefined)
    // The model is changed while the person is asked about the cost of the job weighed with the cloud one.
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { model: params().recipe!.model } } }, undefined)
    session.generate([busy])
    session.generate([id], undefined, { jobs: new Map([[id, job]]) })
    expect(session.runs.states().map((r) => [r.node, r.state])).toEqual([
      [busy, 'running'],
      [id, 'running'],
    ])
    await idle()
  })

  it('leaves a picture whose prompt was edited while it waited changed in its recipe only', async () => {
    const { session, idle, a, b } = await chained()
    session.generate([a, b])
    session.execute({ command: 'image.setRecipe', args: { id: b, recipe: { prompt: '雨中的船' } } }, undefined)
    await idle()
    expect(freshness(session.bus.document, b)).toBe('stale-recipe')
  })

  it('sends a picture the lines it was queued with and their price, and leaves it changed in its inputs, when a 底图 is connected while it waits', async () => {
    /** The roles each run sent; a run with a 底图 costs ¥1 a picture, one without ¥0.2. */
    const sent: string[][] = []
    const runner = backends.runner(() => null)
    const pricedByRole: SessionBackends = {
      ...backends,
      runner: () => ({
        generate: (job, hooks) => {
          sent.push(job.inputs.map((i) => i.role))
          const cost = yuan(job.inputs.some((i) => i.role === 'init') ? 1 : 0.2)
          return runner.generate(job, { ...hooks, made: (index, made) => hooks.made(index, { ...made, cost }) })
        },
      }),
    }
    const { session, idle, create, a, b, made } = await chained(pricedByRole)
    const base = create({ ...params({ count: 1 }), name: '底图', results: [{ asset: await photo(session), width: 40, height: 30 }] })
    session.generate([a, b])
    session.execute({ command: 'edge.connect', args: { from: { node: base, port: 'image' }, to: { node: b, port: 'init' } } }, undefined)
    await idle()
    expect({ sent: sent.at(-1), cost: made(b)?.cost, freshness: freshness(session.bus.document, b) }).toEqual({
      sent: ['reference'],
      cost: yuan(0.2),
      freshness: 'stale-inputs',
    })
  })

  it('keeps a picture a platform drew its own seed for, its result with no seed', async () => {
    const runner = backends.runner(() => null)
    const unseeded: SessionBackends = {
      ...backends,
      runner: () => ({
        generate: (job, hooks) => runner.generate(job, { ...hooks, made: (index, { seed: _, ...made }) => hooks.made(index, made) }),
      }),
    }
    const { session, idle, a, made } = await chained(unseeded)
    session.generate([a])
    await idle()
    const result = made(a)
    expect({ runs: session.runs.states(), seeded: result && 'seed' in result }).toEqual({ runs: [], seeded: false })
  })

  it.each([
    ['by its file, not by what the engine tells', 2, 49 / 24],
    ['as the engine tells where that is a frame more', 50 / 24, 50 / 24],
  ])('keeps how long a video a run made lasts %s', async (_, duration, seconds) => {
    const made = async () => {
      const file = await mp4('made.mp4', 49)
      return { kind: 'video' as const, file, mime: 'video/mp4', width: 16, height: 16, duration, fps: 24 }
    }
    const filming: SessionBackends = {
      ...backends,
      runner: () => ({ generate: async (_, hooks) => hooks.made(0, { outputs: [await made()] }) }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, filming)
    const id = create(params({ output: 'video', count: 1 }))
    session.generate([id])
    await idle()
    expect(readImage(session.bus.document.nodes[id])?.results[0]?.duration).toBeCloseTo(seconds, 2)
  })

  it('retains separate stacks for identical previews without turning component layers into alternate results', async () => {
    const composite = picture()
    const embed = vi.fn(async () => {})
    const using: SessionBackends = {
      ...backends,
      embed,
      runner: () => ({
        generate: async (_, hooks) => {
          const outputs = []
          for (const [i, data] of [composite, picture(), picture()].entries()) {
            const file = join(dir, 'part-' + i + '.png')
            await writeFile(file, data)
            outputs.push({ kind: 'image' as const, file, mime: 'image/png', width: 96, height: 64 })
          }
          await hooks.made(0, { outputs })
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, using)
    const asset = await photo(session)
    const id = create(
      params({
        count: 1,
        prompt: '',
        creation: { studio: { spec: { kind: 'layerd', layers: 2 }, media: [{ kind: 'image', asset, width: 40, height: 30 }] } },
      }),
    )
    for (let run = 0; run < 2; run++) {
      session.generate([id])
      await idle()
    }
    const { results, current } = readImage(session.bus.document.nodes[id])!
    expect(results).toHaveLength(2)
    expect(current).toBe(1)
    expect(results[0]?.asset).toBe(results[1]?.asset)
    expect(results[0]?.layers).toHaveLength(2)
    expect(results[0]?.layers?.[1]?.asset).not.toBe(results[1]?.layers?.[1]?.asset)
    expect(embed).not.toHaveBeenCalled()
  })

  it('keeps the mask and timed track attached to a single effect video', async () => {
    const points = [
      { x: 0.4, y: 0.2, t: 0 },
      { x: 0.9, y: 0.3, t: 1 },
    ]
    const using: SessionBackends = {
      ...backends,
      runner: () => ({
        generate: async (_, hooks) => {
          const video = { kind: 'video' as const, mime: 'video/mp4', width: 16, height: 16, duration: 1, fps: 24 }
          await hooks.made(0, {
            outputs: [
              { ...video, file: await mp4('effect.mp4', 24) },
              { ...video, file: await mp4('mask.mp4', 24) },
            ],
            trajectory: points,
          })
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, using)
    const asset = await session.project.putFile(await mp4('tracking.mp4', 24))
    const id = create(
      params({
        count: 1,
        prompt: '',
        output: 'video',
        creation: {
          studio: {
            spec: { kind: 'track', points: [{ x: 0.4, y: 0.2, frame: 0, positive: true }], effect: 'blur', amount: 0.4 },
            media: [{ kind: 'video', asset, width: 16, height: 16, duration: 1, fps: 24 }],
          },
        },
      }),
    )
    session.generate([id], { actor: 'agent:a', turn: 'track' })
    await idle()
    expect(session.generated('track')).toBe(1)
    expect(readImage(session.bus.document.nodes[id])?.results).toMatchObject([
      { kind: 'video', tracking: { mask: { kind: 'video', fps: 24 }, points } },
    ])
  })
  /** Picture `海报`, whose second result is a video, wired into `b` as 构图 while it shows its first, a picture. */
  async function posterInto(session: Session, create: (p: ImageParams) => string, b: string) {
    const video = { kind: 'video' as const, asset: `${'1'.repeat(64)}.mp4`, width: 40, height: 30, duration: 5, fps: 24 }
    const shown = { asset: await photo(session), width: 40, height: 30 }
    const source = create({ ...params({ count: 1 }), name: '海报', results: [shown, video] })
    session.execute(
      { command: 'edge.connect', args: { from: { node: source, port: 'image' }, to: { node: b, port: 'control' } } },
      undefined,
    )
    return { source, shown: shown.asset }
  }

  it.each([
    ['shows nothing', { results: [] }, '输入「海报」还没有图片'],
    ['shows something that is not a picture', { current: 1 }, '输入「海报」不是图片'],
  ])('fails a picture whose input %s by the time its run starts', async (_, change, message) => {
    const { session, idle, create, a, b } = await chained()
    const { source } = await posterInto(session, create, b)
    session.generate([a, b])
    session.execute({ command: 'node.setParams', args: { id: source, params: change } }, undefined)
    await idle()
    expect(session.runs.states()).toEqual([{ node: b, state: 'failed', kind: 'generate', message }])
  })

  it('makes a picture whose input’s source was deleted while it waited from the picture queued, changed in its inputs', async () => {
    const { session, idle, create, a, b, made } = await chained()
    const { source, shown } = await posterInto(session, create, b)
    session.generate([a, b])
    session.execute({ command: 'node.delete', args: { ids: [source] } }, undefined)
    await idle()
    expect({
      sent: made(b)?.inputs.find((i) => i.node === source)?.asset,
      freshness: freshness(session.bus.document, b),
    }).toEqual({ sent: shown, freshness: 'stale-inputs' })
  })

  it('lists the failure of a picture that waited for a new picture of the one it uses', async () => {
    const { session, idle, a, b } = await chained()
    session.execute({ command: 'image.setRecipe', args: { id: b, recipe: { width: 4096, height: 4096 } } }, undefined)
    session.generate([a, b])
    await idle()
    expect(session.runs.states()).toEqual([{ node: b, state: 'failed', kind: 'generate', message: expect.stringContaining('显存不足') }])
  })

  it('drops the failure of a picture whose prompt was edited while it waited, as that prompt was never sent', async () => {
    const { session, idle, create, b } = await chained()
    session.generate([b])
    await idle()
    session.execute({ command: 'image.setRecipe', args: { id: b, recipe: { width: 4096, height: 4096 } } }, undefined)
    session.generate([create(params({ count: 1 })), b])
    session.execute({ command: 'image.setRecipe', args: { id: b, recipe: { prompt: '雨中的船' } } }, undefined)
    await idle()
    expect({ runs: session.runs.states(), freshness: freshness(session.bus.document, b) }).toEqual({
      runs: [],
      freshness: 'stale-recipe',
    })
  })

  it('refuses a run whose model has nowhere to run before it is queued, so nothing is sent to a backend', async () => {
    const generate = vi.fn<ReturnType<SessionBackends['runner']>['generate']>()
    const nowhere: SessionBackends = { ...backends, runner: () => ({ generate }), blocked: (recipe) => `没有能运行「${recipe.model}」` }
    const { session, create } = await open(APP_NODE_TYPES, nowhere)
    const id = create(params())
    session.generate([id])
    expect(session.runs.states()).toEqual([{ node: id, state: 'failed', kind: 'generate', message: '没有能运行「moss-image-sft」' }])
    await session.runs.settled()
    expect(generate).not.toHaveBeenCalled()
  })

  it('has the model of a run that is queued stay where it goes, for the person who asked', async () => {
    const keepPlace = vi.fn()
    const { session, create } = await open(APP_NODE_TYPES, { ...backends, keepPlace })
    session.generate([create(params())], { actor: 'user', account: 'amy' })
    expect(keepPlace.mock.calls).toEqual([['moss-image-sft', 'amy']])
    await session.runs.settled()
  })

  it.each<[string, ModelSetting[] | undefined, string | null]>([
    ['takes one is refused', undefined, '还没有提示词'],
    ['takes none, as a workflow that marks none, is sent without one', ['size'], null],
  ])('a picture with no prompt whose model, as its account’s backends list it, %s', async (_, takes, refused) => {
    const asked: (string | undefined)[] = []
    const listing: SessionBackends = {
      ...backends,
      offering: (account) => {
        asked.push(account)
        const model = { id: 'moss-image-sft', name: 'MOSS', tiers: ['high'], capabilities: ['text-to-image' as const], backend: 'b' }
        const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
        return { models: [{ ...model, ...(takes && { takes }) }], backends: [{ id: 'b', offers }] }
      },
    }
    const { session, create } = await open(APP_NODE_TYPES, listing)
    const job = session.job(create(params({ prompt: '' })), 'ann')
    expect({ refused: typeof job === 'string' ? job : null, asked }).toEqual({ refused, asked: ['ann'] })
  })

  it('tells the pages a failed generation only while its picture is made from what it failed with, an undo bringing it back', async () => {
    const refused: SessionBackends = { ...backends, blocked: () => '平台拒绝了提示词' }
    const { session, create, runs } = await open(APP_NODE_TYPES, refused)
    const id = create(params())
    session.generate([id])
    const told = [runs().map((r) => r.state)]
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { prompt: '新提示词' } } }, undefined)
    told.push(runs().map((r) => r.state))
    session.bus.undo({ actor: 'user' })
    told.push(runs().map((r) => r.state))
    expect(told).toEqual([['failed'], [], ['failed']])
  })

  it('makes a picture a text feeds on an old line from the text’s description, keeping its own under it', async () => {
    const { session, create, idle } = await open()
    const id = create(params())
    const outcome = session.execute(
      {
        command: 'canvas.paste',
        args: {
          nodes: [{ key: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '雪中灯塔' } }],
          edges: [{ from: 't', to: id, port: 'prompt', fromPort: 'text' }],
        },
      },
      undefined,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    session.generate([id])
    await idle()
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.results.map((r) => r.made?.recipe.prompt)).toEqual(['雪中灯塔', '雪中灯塔'])
    expect(p?.recipe?.prompt).toBe('雾中灯塔')
    expect(freshness(session.bus.document, id)).toBe('fresh')
  })

  it('pastes a text into the description of a picture already there, as one step undo takes back', async () => {
    const { session, create } = await open()
    const id = create(params())
    const outcome = session.execute(
      {
        command: 'canvas.paste',
        args: {
          nodes: [{ key: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } }],
          edges: [{ from: 't', to: id, port: 'prompt', fromPort: 'text' }],
        },
      },
      undefined,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    expect(Object.values(session.bus.document.edges).map((e) => e.to)).toEqual([{ node: id, port: 'prompt' }])
    session.bus.undo({ actor: 'user' })
    expect(Object.keys(session.bus.document.nodes)).toEqual([id])
    expect(session.bus.document.edges).toEqual({})
  })

  it('adds the words of one text connected to three pictures after each one’s own prompt, which their runs are made from', async () => {
    const { session, create, idle } = await open()
    const ids = ['雾中灯塔', '海边的小屋', '山间小路'].map((prompt) => create(params({ prompt, count: 1 })))
    const text = { type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '水彩，柔和的光' } }
    const made = session.execute({ command: 'node.create', args: text }, undefined)
    if (!made.ok) throw new Error(made.message)
    const from = (made.result as { id: string }).id
    for (const to of ids) {
      const outcome = session.execute({ command: 'edge.connectText', args: { from, to, mode: 'after' } }, undefined)
      if (!outcome.ok) throw new Error(outcome.message)
    }
    session.generate(ids)
    await idle()
    const prompts = ids.map((id) => readImage(session.bus.document.nodes[id])?.results.map((r) => r.made?.recipe.prompt))
    expect(prompts).toEqual([['雾中灯塔，水彩，柔和的光'], ['海边的小屋，水彩，柔和的光'], ['山间小路，水彩，柔和的光']])
  })

  /** Has the storyboard's shot s1 say `action`. */
  const writeShot = (session: Session, action: string) => {
    const empty = { number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
    const story = { title: '', script: '', shots: [{ id: 's1', action, ...empty }] }
    const args = { put: [{ id: filmId('story', 'episode-1'), params: story }], remove: [] }
    const written = session.execute({ command: 'film.save', args }, undefined)
    if (!written.ok) throw new Error(written.message)
  }
  /** Text `words` made in `session`'s project, by its id. */
  const textIn = (session: Session, words: string) => {
    const made = session.execute(
      { command: 'node.create', args: { type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: words } } },
      undefined,
    )
    if (!made.ok) throw new Error(made.message)
    return (made.result as { id: string }).id
  }

  it('keeps the other account’s prompt when undoing a disconnect, with no hidden line after reopening', async () => {
    const { session, create } = await open(undefined, undefined, true)
    const [ann, bo] = [pageOf('ann', 'ann'), pageOf('bo', 'bo')]
    const to = create(params())
    const connect = (from: string, by: Principal) => session.execute({ command: 'edge.connectText', args: { from, to, mode: 'after' } }, by)
    expect(connect(textIn(session, '水彩'), ann).ok).toBe(true)
    const [id] = Object.keys(session.bus.document.edges)
    expect(session.execute({ command: 'edge.disconnect', args: { id } }, ann).ok).toBe(true)
    const later = textIn(session, '油画')
    expect(connect(later, bo).ok).toBe(true)
    expect(session.bus.undoByAccount('ann', { actor: 'user:ann' })).toMatchObject({ ok: false, code: 'conflict' })
    expect(session.redo('user:ann', undefined, 'ann')).toMatchObject({ code: 'nothing_to_redo' })
    await session.close()
    const { session: again } = await open(undefined, undefined, true)
    const lines = Object.values(again.bus.document.edges)
    expect(lines.map((e) => e.from.node)).toEqual([later])
    expect(again.execute({ command: 'edge.disconnect', args: { id: lines[0]!.id } }, bo).ok).toBe(true)
    expect(again.bus.document.edges).toEqual({})
  })

  it.each([
    ['made from the text’s words', true],
    ['made before the text was connected', false],
  ])(
    'gives a picture fed a text the recipe of an older result %s with its own prompt then, so the text’s words join it once',
    async (_, fed) => {
      const { session, create, idle } = await open()
      const id = create(params({ prompt: '猫', count: 1 }))
      const connect = () =>
        session.execute({ command: 'edge.connectText', args: { from: textIn(session, '水彩'), to: id, mode: 'after' } }, undefined)
      if (fed) connect()
      session.generate([id])
      await idle()
      session.execute({ command: 'image.setRecipe', args: { id, recipe: { prompt: '狗' } } }, undefined)
      if (!fed) connect()
      const made = readImage(session.bus.document.nodes[id])?.results[0]?.made
      if (!made) throw new Error('no result')
      session.execute({ command: 'image.setRecipe', args: { id, recipe: ownRecipe(session.bus.document, id, made) } }, undefined)
      const recipe = readImage(session.bus.document.nodes[id])?.recipe
      expect(recipe && runRecipe(session.bus.document, id, recipe).prompt).toBe('猫，水彩')
    },
  )

  it.each<[string, TextMode | undefined, string, string | undefined]>([
    ['joins it', 'after', '水彩', '猫'],
    ['places it where the words say {prompt}', 'replace', '一幅{prompt}的水彩画', '猫'],
    ['puts its words in place of it', 'replace', '水彩', undefined],
    ['was drawn before lines chose', undefined, '水彩', undefined],
  ])(
    'keeps the picture’s own prompt beside a result only where it had a part in it: a text’s line that %s',
    async (_, mode, words, kept) => {
      const { session, create, idle } = await open()
      const id = create({ ...params({ prompt: '猫', count: 1 }), ...(mode && { textMode: mode }) })
      const from = { node: textIn(session, words), port: TEXT_OUT }
      const connected = session.execute({ command: 'edge.connect', args: { from, to: { node: id, port: 'prompt' } } }, undefined)
      if (!connected.ok) throw new Error(connected.message)
      session.generate([id])
      await idle()
      expect(readImage(session.bus.document.nodes[id])?.results.map((r) => r.made?.ownPrompt)).toEqual([kept])
    },
  )

  it('runs a card of a shot with the shot’s words, and again with the new ones, which marked it out of date', async () => {
    const { session, create, idle } = await open()
    const id = create({ ...params({ prompt: '', count: 1 }), shotId: 's1' })
    const run = async () => {
      session.generate([id])
      await idle()
      return readImage(session.bus.document.nodes[id])?.results.at(-1)?.made?.recipe.prompt
    }
    writeShot(session, '海鸥掠过水面')
    expect([await run(), freshness(session.bus.document, id)]).toEqual(['海鸥掠过水面', 'fresh'])
    writeShot(session, '渡轮靠岸')
    expect(freshness(session.bus.document, id)).toBe('stale-recipe')
    expect([await run(), freshness(session.bus.document, id)]).toEqual(['渡轮靠岸', 'fresh'])
  })

  it.each([
    ['follows the shot again while it still says the same', '海鸥掠过水面', false, ''],
    ['follows the shot again under a text that joined its words', '海鸥掠过水面', true, ''],
    ['has them as its own once the shot says something else', '渡轮靠岸', false, '海鸥掠过水面'],
    ['has them as its own, without those of a text that joined them, once the shot says something else', '渡轮靠岸', true, '海鸥掠过水面'],
  ])('a card given back what a result was made with by the words of its shot %s', async (_, says, fed, prompt) => {
    const { session, create, idle } = await open()
    const id = create({ ...params({ prompt: '', count: 1 }), shotId: 's1' })
    writeShot(session, '海鸥掠过水面')
    if (fed) session.execute({ command: 'edge.connectText', args: { from: textIn(session, '水彩'), to: id, mode: 'after' } }, undefined)
    session.generate([id])
    await idle()
    writeShot(session, says)
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { prompt: '狗' } } }, undefined)
    const [result] = readImage(session.bus.document.nodes[id])!.results
    expect(ownRecipe(session.bus.document, id, result!.made!).prompt).toBe(prompt)
  })

  it.each<[string, TextMode | undefined, string, string]>([
    ['joining before its prompt joins the next one before its own', 'before', '水彩', '水彩，狗'],
    ['drawn before lines chose gives the next one its words as they stand', undefined, '一幅{prompt}的水彩画', '一幅{prompt}的水彩画'],
  ])('a text’s line %s, and one undo puts the line and both joins back', async (_, mode, words, prompt) => {
    const { session, create } = await open()
    const a = create({ ...params({ prompt: '猫' }), ...(mode && { textMode: mode }) })
    const b = create({ ...params({ prompt: '狗' }), textMode: 'after' })
    const from = { node: textIn(session, words), port: TEXT_OUT }
    const connected = session.execute({ command: 'edge.connect', args: { from, to: { node: a, port: 'prompt' } } }, undefined)
    if (!connected.ok) throw new Error(connected.message)
    const edge = (connected.result as { id: string }).id
    const joins = () => [a, b].map((id) => session.bus.document.nodes[id]?.params['textMode'])
    const before = joins()
    session.execute({ command: 'edge.rewire', args: { id: edge, to: { node: b, port: 'prompt' } } }, undefined)
    const moved = readImage(session.bus.document.nodes[b])?.recipe
    expect(moved && runRecipe(session.bus.document, b, moved).prompt).toBe(prompt)
    session.bus.undo({ actor: 'user' })
    expect([session.bus.document.edges[edge]?.to, joins()]).toEqual([{ node: a, port: 'prompt' }, before])
  })

  it('keeps the prompt join with a rewire that cannot go back until another account frees its old input', async () => {
    const { session, create } = await open(undefined, undefined, true)
    const [a, b] = [create(params({ prompt: '猫' })), create(params({ prompt: '狗' }))]
    const [ann, bo] = [pageOf('ann', 'ann'), pageOf('bo', 'bo')]
    const connect = (words: string, who: Principal) =>
      session.execute({ command: 'edge.connectText', args: { from: textIn(session, words), to: a, mode: 'after' } }, who)
    expect(connect('水彩', ann).ok).toBe(true)
    const [id] = Object.keys(session.bus.document.edges)
    expect(session.execute({ command: 'edge.rewire', args: { id, to: { node: b, port: 'prompt' } } }, ann).ok).toBe(true)
    expect(connect('油画', bo).ok).toBe(true)
    const undo = () => session.bus.undoByAccount('ann', { actor: 'user:ann' })
    const prompts = () => {
      const doc = session.bus.document
      return [a, b].map((node) => runRecipe(doc, node, readImage(doc.nodes[node])!.recipe!).prompt)
    }
    expect(undo()).toMatchObject({ ok: false, code: 'conflict' })
    expect(prompts()).toEqual(['猫，油画', '狗，水彩'])
    expect(session.bus.undoByAccount('bo', { actor: 'user:bo' }).ok).toBe(true)
    expect(undo().ok).toBe(true)
    expect(prompts()).toEqual(['猫，水彩', '狗'])
    expect(session.redo('user:ann', undefined, 'ann').ok).toBe(true)
    expect(prompts()).toEqual(['猫', '狗，水彩'])
  })

  it('has the finished run forgotten on disk once a flush returns', async () => {
    const { session, create, idle } = await open()
    session.generate([create(params())])
    await idle()
    await session.flush()
    expect((await KeptRuns.open(join(dir, 'runs.json'), () => undefined)).list()).toEqual([])
  })

  it('keeps a finished run when undo takes back the edit made before it', async () => {
    const { session, create, idle } = await open()
    const id = create(params())
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { steps: 8 } } }, undefined)
    session.generate([id])
    await idle()
    session.bus.undo({ actor: 'user' })
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.recipe?.steps).toBe(4)
    expect(p?.results).toHaveLength(2)
  })

  it('changes only the recipe fields it is given, so an edit from an older copy keeps the newer ones', async () => {
    const { session, create } = await open()
    const id = create(params())
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { prompt: '新描述' } } }, undefined)
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { tier: 'turbo' } } }, undefined)
    expect(readImage(session.bus.document.nodes[id])?.recipe).toMatchObject({ prompt: '新描述', tier: 'turbo' })
  })

  it('likes the results of several pictures as one step that one undo takes back', async () => {
    const { session, create, idle } = await open()
    const [a, b] = [create(params()), create(params())]
    session.generate([a, b])
    await idle()
    session.execute(
      {
        command: 'image.like',
        args: {
          items: [
            { id: a, index: 0 },
            { id: b, index: 1 },
          ],
          liked: true,
        },
      },
      undefined,
    )
    const liked = (id: string) => readImage(session.bus.document.nodes[id])?.results.map((r) => r.liked ?? false)
    expect([liked(a), liked(b)]).toEqual([
      [true, false],
      [false, true],
    ])
    session.bus.undo({ actor: 'user' })
    expect([liked(a), liked(b)]).toEqual([
      [false, false],
      [false, false],
    ])
  })

  it('pastes pictures fed by a picture already there, and one undo takes the pictures and their lines back', async () => {
    const { session, create } = await open()
    const source = create(params())
    const outcome = session.execute(
      {
        command: 'canvas.paste',
        args: {
          nodes: ['a', 'b'].map((key) => ({ key, type: IMAGE, position: { x: 0, y: 0 }, params: params() })),
          edges: ['a', 'b'].map((to) => ({ from: source, to, port: 'init', fromPort: 'image' })),
        },
      },
      undefined,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    const edges = () => Object.values(session.bus.document.edges)
    expect(edges().map((e) => e.from.node)).toEqual([source, source])
    session.bus.undo({ actor: 'user' })
    expect(Object.keys(session.bus.document.nodes)).toEqual([source])
    expect(edges()).toEqual([])
  })

  it('moves a line to another picture as one step that undo puts back where it was', async () => {
    const { session, create } = await open()
    const [a, b, c] = [create(params()), create(params()), create(params())]
    const connected = session.execute(
      {
        command: 'edge.connect',
        args: { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } },
      },
      undefined,
    )
    const edge = (connected.ok && (connected.result as { id: string }).id) || ''
    session.execute({ command: 'edge.rewire', args: { id: edge, to: { node: c, port: 'init' } } }, undefined)
    expect(session.bus.document.edges[edge]?.to).toEqual({ node: c, port: 'init' })
    session.bus.undo({ actor: 'user' })
    expect(session.bus.document.edges[edge]?.to).toEqual({ node: b, port: 'reference' })
  })

  it('refuses a competing connection or rewire from the same revision only on a single input', async () => {
    const { session, create } = await open(undefined, undefined, true)
    const [ann, bo] = [pageOf('ann', 'ann'), pageOf('bo', 'bo')]
    const [a, b, target] = [create(params()), create(params()), create(params())]
    const connect = (node: string, port: string, by: Principal, baseRev: number) =>
      session.execute({ command: 'edge.connect', args: { from: { node, port: 'image' }, to: { node: target, port } }, baseRev }, by)
    const start = session.bus.rev
    expect(connect(a, 'reference', ann, start).ok).toBe(true)
    expect(connect(b, 'reference', bo, start).ok).toBe(true)
    const [id] = Object.keys(session.bus.document.edges)
    const baseRev = session.bus.rev
    expect(connect(b, 'init', bo, baseRev).ok).toBe(true)
    const before = session.bus.document
    const stale = { ok: false, code: 'stale', by: 'user:bo' }
    expect(connect(a, 'init', ann, baseRev)).toMatchObject(stale)
    const move = { command: 'edge.rewire', args: { id, to: { node: target, port: 'init' } } }
    expect(session.execute({ ...move, baseRev }, ann)).toMatchObject(stale)
    expect(session.execute(move, ann)).toMatchObject({ ok: false, code: 'failed' })
    expect(session.bus.document).toBe(before)
    expect(Object.values(before.edges).map((e) => e.to.port)).toEqual(['reference', 'reference', 'init'])
  })

  it('does not redo a line over another account’s input, but can redo it once that input is free', async () => {
    const { session, create } = await open(undefined, undefined, true)
    const to = { node: create(params()), port: 'init' }
    const connect = (who: string) => {
      const args = { from: { node: create(params()), port: 'image' }, to }
      return session.execute({ command: 'edge.connect', args }, pageOf(who, who))
    }
    expect(connect('ann').ok).toBe(true)
    const first = session.bus.document.edges
    expect(session.bus.undoByAccount('ann', { actor: 'user:ann' }).ok).toBe(true)
    expect(connect('bo').ok).toBe(true)
    const second = session.bus.document.edges
    expect(session.redo('user:ann', undefined, 'ann')).toMatchObject({ ok: false, code: 'conflict' })
    expect(session.bus.document.edges).toBe(second)
    expect(session.bus.undoByAccount('bo', { actor: 'user:bo' }).ok).toBe(true)
    expect(session.redo('user:ann', undefined, 'ann').ok).toBe(true)
    expect(session.bus.document.edges).toEqual(first)
  })

  it('moves a line onto a taken port in place of the line there, as one step that undo puts back', async () => {
    const { session, create } = await open()
    const [a, b, c] = [create(params()), create(params()), create(params())]
    const line = (from: string, port: string) => {
      const outcome = session.execute(
        { command: 'edge.connect', args: { from: { node: from, port: 'image' }, to: { node: c, port } } },
        undefined,
      )
      return (outcome.ok && (outcome.result as { id: string }).id) || ''
    }
    const [moved, there] = [line(a, 'reference'), line(b, 'init')]
    const before = session.bus.document.edges
    session.execute({ command: 'edge.rewire', args: { id: moved, to: { node: c, port: 'init' }, replace: there } }, undefined)
    expect(Object.values(session.bus.document.edges).map((e) => [e.from.node, e.to.port])).toEqual([[a, 'init']])
    session.bus.undo({ actor: 'user' })
    expect(session.bus.document.edges).toEqual(before)
  })

  it.each([
    ['a seed too large to store', 'image.setRecipe', (id: string) => ({ id, recipe: { seed: 1e17 } })],
    ['a picture with no size', 'node.setParams', (id: string) => ({ id, params: { size: 0 } })],
  ])('refuses %s instead of hiding the picture', async (_, command, args) => {
    const { session, create } = await open()
    const id = create(params())
    const outcome = session.execute({ command, args: args(id) }, undefined)
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('图片参数无效') })
    expect(readImage(session.bus.document.nodes[id])).not.toBeNull()
  })

  it("refuses an agent's picture params as it refuses the person's", async () => {
    const { session, create } = await open()
    const id = create(params())
    const outcome = session.bus.execute({ command: 'node.setParams', args: { id, params: { size: 0 } }, actor: 'agent:a' })
    expect(outcome).toMatchObject({ ok: false, code: 'invalid_args', message: expect.stringContaining('图片参数无效') })
  })

  it('opens a project with its nodes raised once to the versions of their types', async () => {
    const box: NodeTypeDef = {
      type: 'someone.thing/box',
      name: '盒子',
      version: 2,
      params: z.object({ count: z.int() }),
      migrate: (p, from) => (from === 1 ? { count: p['n'] } : p),
    }
    const first = (await open()).session
    first.execute({ command: 'node.create', args: { type: box.type, position: { x: 0, y: 0 }, params: { n: 3 } } }, undefined)
    await first.flush()
    const second = (await open([...APP_NODE_TYPES, box])).session
    const [raised] = Object.values(second.bus.document.nodes)
    expect(raised).toMatchObject({ params: { count: 3 }, version: 2 })
    // A move saves the project; opened again, its nodes are at their types' versions and are not raised a second time.
    second.execute({ command: 'node.move', args: { moves: [{ id: raised!.id, position: { x: 9, y: 0 } }] } }, undefined)
    await second.flush()
    expect(Object.values((await open([...APP_NODE_TYPES, box])).session.bus.document.nodes)).toMatchObject([{ params: { count: 3 } }])
  })

  it('refuses a saved view whose area has no width, saying why', async () => {
    const { session } = await open()
    const outcome = session.execute(
      {
        command: 'node.create',
        args: { type: VIEW, position: { x: 0, y: 0 }, params: { name: '视图 1', w: 0, h: 800, order: 1 } },
      },
      undefined,
    )
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('视图参数无效：「w」') })
    expect(session.bus.document.nodes).toEqual({})
  })

  it('keeps a saved view in the project when it is opened again', async () => {
    const first = (await open()).session
    const saved = { type: VIEW, position: { x: -400, y: 120 }, params: { name: '海边', w: 1600, h: 900, order: 1 } }
    expect(first.execute({ command: 'node.create', args: saved }, undefined)).toMatchObject({ ok: true })
    await first.flush()
    expect(Object.values((await open()).session.bus.document.nodes)).toMatchObject([saved])
  })

  it.each([
    ['nothing for a model with no price', {}, undefined, []],
    ['the check of a priced model times the pictures it makes', { model: 'cloud' }, undefined, [yuan(0.5)]],
    ['a picture about to be added with its own recipe', {}, { model: 'cloud', count: 3 }, [yuan(0.75)]],
    ['nothing for a picture that cannot run', { model: 'cloud', prompt: ' ' }, undefined, []],
    [
      'a platform whose price nobody knows by its name, for each picture',
      { model: 'open', count: 3 },
      undefined,
      [],
      Array.from({ length: 3 }, () => ({ ...OPEN, task: 'generate' })),
    ],
  ])('estimates for the budget %s', async (_, own, planned, expected, unpriced: Unpriced[] = []) => {
    const { session, create } = await open()
    const id = create(params(own))
    expect(await session.estimate(id, 'generate', undefined, planned && { ...params().recipe!, ...planned })).toMatchObject({
      cost: expected,
      unpriced,
    })
  })

  it('names for the budget the platform of an edit step whose price nobody knows, beside what the picture costs', async () => {
    const { session, create } = await open()
    const id = create({ ...params({ model: 'cloud' }), steps: [{ id: 's', on: true, kind: UNPRICED, version: 1, settings: {} }] })
    expect(await session.estimate(id, 'generate', undefined)).toMatchObject({
      cost: [yuan(0.5)],
      unpriced: [{ ...OPEN, task: 'remove-background' }],
    })
  })

  it('names for the budget the requests that go to a server charging by the hour, its edit steps’ among them', async () => {
    const at: Listed = { on: 'far', model: 'cloud', prices: [{ tier: '', per: 'hour', ...yuan(3) }] }
    const steps = { ...stepsOf(), check: async () => [{ id: 's', costs: [yuan(0.1)], hourly: [{ ...at, requests: 1, each: yuan(0.1) }] }] }
    const { session, create } = await open(APP_NODE_TYPES, { ...backends, listed: () => at, steps })
    const id = create({ ...params({ model: 'cloud' }), steps: [{ id: 's', on: true, kind: PAID, version: 1, settings: {} }] })
    const { hourly } = await session.estimate(id, 'generate', undefined)
    expect(hourly).toEqual([
      { ...at, requests: 2, each: yuan(0.25) },
      { ...at, requests: 1, each: yuan(0.1) },
    ])
  })

  describe('a run weighed at ¥0.25 whose platform goes away as its turn comes', () => {
    /**
     * What becomes of such a run of `actor`, allowed `cap`, or that the person said yes to when null, once the platform
     * is back, where a picture is expected to cost `now`, nobody knows what when null, and `price` is listed; or does not
     * come back when `now` is undefined: what the person was asked, how many pictures it made and why it failed.
     */
    async function returned(
      actor: Actor,
      cap: number | null,
      now: number | null | undefined,
      answer: 'accept' | 'decline',
      price: number | null = now ?? null,
      initialPrice: number | null = 0.25,
    ) {
      const back = Promise.withResolvers<void>()
      let [cost, asks]: (number | null)[] = [0.25, initialPrice]
      let away = false
      const using: SessionBackends = {
        ...backends,
        check: async () => {
          away = true
          return { ok: true, ...(cost == null ? {} : { cost: yuan(cost) }) }
        },
        listed: (job) => ({ ...listed(job, yuan(asks ?? 0)), ...(asks == null ? { prices: [] } : {}) }),
        unpriced: () => ({ ...OPEN, task: 'generate' }),
        priceable: () => (away ? back.promise : Promise.resolve()),
      }
      const { session, create, idle, runs } = await open(APP_NODE_TYPES, using)
      const id = create(params({ count: 1, model: 'cloud' }))
      const asked: string[] = []
      const ask = async ({ message }: AskRequest) => {
        asked.push(message ?? '')
        return answer === 'accept' || !session.runs.states().length ? { action: 'accept' as const, values: {} } : { action: answer }
      }
      const spend = new SpendGate({ session: () => session, budget: () => null, ask, warn: (m) => expect.fail(m) })
      const allowed = cap === null ? undefined : { cap: yuan(cap), used: () => session.ledger.total() }
      await spend.run({ actor, kind: 'generate', nodes: [id] }, allowed)
      if (now === undefined) back.reject(new Error('fal 启动中，请稍后再试'))
      else {
        ;[cost, asks] = [now, price]
        back.resolve()
      }
      await idle()
      const [failed] = runs()
      const why = failed?.state === 'failed' ? failed.message : undefined
      return { asked, made: readImage(session.bus.document.nodes[id])?.results.length, why }
    }
    const [YES, MORE, PAST] = ['预计花费 ¥0.25。', '比原来的预计多花 ¥0.25。', '预计花费 ¥0.50，超出了允许它花的额度。']

    it('rechecks a queued agent order priced only by its request, not in the catalog', async () => {
      expect(await returned('agent:a', null, 0.5, 'decline', null, null)).toEqual({
        asked: [YES, MORE],
        made: 0,
        why: '未生成：没有同意这笔花费',
      })
    })

    it.each([
      ['once the person agreed, however much more a picture is expected to come to there by now', null, 0.5, [YES]],
      ['once the person agreed, though what a picture comes to there cannot be told now', null, null, [YES]],
      ['within what its agent may spend, though what a picture comes to there cannot be told now', 0.3, null, []],
    ])('goes on at the same price without asking %s', async (_, cap, now, asked) => {
      expect(await returned('agent:a', cap, now, 'decline', 0.25)).toEqual({ asked, made: 1, why: undefined })
    })

    it.each([
      ['goes on at the same price', 'agent:a', 0.3, 0.25, 'decline', [], undefined],
      ['goes on at another price within what its agent may spend, counted once', 'agent:a', 0.6, 0.5, 'decline', [], undefined],
      ['is asked about past that, and goes on with a yes', 'agent:a', 0.3, 0.5, 'accept', [PAST], undefined],
      ['is asked about past what the person agreed to', 'agent:a', null, 0.5, 'accept', [YES, MORE], undefined],
      ['makes nothing when that is declined', 'agent:a', null, 0.5, 'decline', [YES, MORE], '未生成：没有同意这笔花费'],
      ['is asked about at a price nobody knows any more', 'agent:a', 1, null, 'accept', ['会用到 fal，价格未知。'], undefined],
      ['makes nothing when the platform does not come back', 'agent:a', 1, undefined, 'accept', [], 'fal 启动中，请稍后再试'],
    ] as const)('%s', async (_, actor, cap, now, answer, asked, why) => {
      expect(await returned(actor, cap, now, answer)).toEqual({ asked, made: why === undefined ? 1 : 0, why })
    })
  })

  it('asks about a picture again for as long as its price goes up between the yes and its being sent', async () => {
    let price = 0.25
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      check: async () => ({ ok: true, cost: yuan(price) }),
      listed: (job) => listed(job, yuan(price)),
    })
    const asked: string[] = []
    const ask = async ({ message }: AskRequest): Promise<AskAnswer> => {
      if (asked.push(message ?? '') < 3) price += 0.25
      return { action: 'accept', values: {} }
    }
    const spend = new SpendGate({ session: () => session, budget: () => null, ask, warn: (m) => expect.fail(m) })
    await spend.run({ actor: 'agent:a', kind: 'generate', nodes: [create(params({ count: 1, model: 'cloud' }))] })
    await idle()
    expect(asked).toEqual(['预计花费 ¥0.25。', '比原来的预计多花 ¥0.25。', '比原来的预计多花 ¥0.25。'])
  })

  const [ONE, ALL] = ['预计花费 ¥0.25，超出了允许它花的额度。', '预计花费 ¥0.75，超出了允许它花的额度。']
  it.each<[string, RunKind, number, boolean, string, number]>([
    ['is asked about the picture that would take it past its ¥0.8', 'generate', 0.8, false, ONE, 2],
    ['is asked about the edit steps that would take it past its ¥0.8', 'steps', 0.8, false, ONE, 2],
    ['is asked about no picture again once the person agreed to all past its ¥0.7', 'generate', 0.7, false, ALL, 3],
    ['is asked about no picture again once the person agreed to all as planned', 'generate', 0.7, true, ALL, 3],
  ])('an agent whose three runs cost ¥0.5 each, not the ¥0.25 expected, %s', async (_, kind, cap, planned, question, done) => {
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      runner: (assetPath) => ({
        generate: (job, hooks) =>
          backends.runner(assetPath).generate(job, { ...hooks, made: (i, made) => hooks.made(i, { ...made, cost: yuan(0.5) }) }),
      }),
      steps: { ...stepsOf(), check: async (job) => job.steps.map(({ id }) => ({ id, costs: [yuan(0.25)] })) },
    })
    const own = params({ count: 1, model: 'cloud' })
    const nodes = [create(own), create(own), create(own)]
    if (kind === 'steps') {
      session.generate(nodes)
      await idle()
      const steps = [{ id: 's', on: true, kind: PAID, version: 1, settings: {} }]
      for (const id of nodes) session.execute({ command: 'image.setSteps', args: { id, steps } }, undefined)
    }
    const before = session.ledger.total()
    const asked: string[] = []
    const ask = async ({ message }: AskRequest): Promise<AskAnswer> => {
      asked.push(message ?? '')
      return session.runs.states().length ? { action: 'decline' } : { action: 'accept', values: {} }
    }
    const spend = new SpendGate({ session: () => session, budget: () => null, ask, warn: (m) => expect.fail(m) })
    const allowed = { cap: yuan(cap), used: () => unpaid(session.ledger.total(), before) }
    const plan = { nodes: [], planned: nodes.map((on) => ({ on, recipe: own.recipe! })) }
    const grant = planned ? await spend.run({ actor: 'agent:a', kind, ...plan }, allowed) : {}
    await spend.run({ actor: 'agent:a', kind, nodes, ...grant }, allowed)
    await idle()
    expect([asked, allowed.used()]).toEqual([[question], [yuan(0.5 * done)]])
  })

  it('asks only about the picture that would pass the project’s budget once an earlier one cost more than expected', async () => {
    const usd = (amount: number) => ({ amount, currency: 'USD' })
    let made = 0
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      runner: (assetPath) => ({
        generate: (job, hooks) =>
          backends.runner(assetPath).generate(job, {
            ...hooks,
            made: (i, one) => hooks.made(i, { ...one, cost: usd(made++ ? 0.05 : 0.06) }),
          }),
      }),
      check: async () => ({ ok: true, cost: usd(0.05) }),
      listed: (job) => listed(job, usd(0.05)),
    })
    const nodes = Array.from({ length: 8 }, () => create(params({ count: 1, model: 'cloud' })))
    const answer = Promise.withResolvers<AskAnswer>()
    /** Each question, with how many pictures were made by then. */
    const asked: [string | undefined, number][] = []
    const ask = ({ message }: AskRequest) => {
      asked.push([message, made])
      return answer.promise
    }
    const spend = new SpendGate({ session: () => session, budget: () => usd(0.4), ask, warn: (m) => expect.fail(m) })
    await spend.run({ actor: 'agent:a', kind: 'generate', nodes }, { cap: usd(9), used: () => session.ledger.total() })
    await vi.waitFor(() => expect(made).toBe(7))
    answer.resolve({ action: 'accept', values: {} })
    await idle()
    expect([asked, made]).toEqual([[['生成后，本项目的花费预计达到 US$0.41，超出预算 US$0.40。', 7]], 8])
  })

  it('asks about an agent’s picture that would pass the budget with three waiting ones the person agreed to, not about those', async () => {
    const told = Promise.withResolvers<void>()
    // The agent's own request goes on at once, and its picture waits as its turn comes.
    const waits = [Promise.resolve(), told.promise]
    let price = 0.25
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      check: async () => ({ ok: true, cost: yuan(price) }),
      priceable: () => waits.shift() ?? Promise.resolve(),
    })
    const [own, ...batch] = Array.from({ length: 4 }, () => create(params({ count: 1, model: 'cloud' })))
    const asked: string[] = []
    const ask = async ({ message }: AskRequest): Promise<AskAnswer> => {
      asked.push(message ?? '')
      return { action: 'accept', values: {} }
    }
    const spend = new SpendGate({ session: () => session, budget: () => yuan(1), ask, warn: (m) => expect.fail(m) })
    await spend.run({ actor: 'agent:a', kind: 'generate', nodes: [own!] }, { cap: yuan(1), used: () => session.ledger.total() })
    await vi.waitFor(() => expect(waits).toEqual([]))
    await spend.run({ actor: 'agent:a', kind: 'generate', nodes: batch })
    price = 0.5
    told.resolve()
    await idle()
    expect(asked).toEqual(['预计花费 ¥0.75。', '生成后，本项目的花费预计达到 ¥1.25，超出预算 ¥1.00。'])
  })

  it('makes the person’s picture behind an agent’s whose price went up while the question about that is open', async () => {
    let price = 0.25
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      check: async () => ({ ok: true, cost: yuan(price) }),
      listed: (job) => listed(job, yuan(price)),
      priceable: async () => void (session.runs.states().length && (price = 0.5)),
    })
    const [agents, own] = [create(params({ count: 1, model: 'cloud' })), create(params({ count: 1 }))]
    const made = (id: string) => readImage(session.bus.document.nodes[id])?.results.length
    const answer = Promise.withResolvers<AskAnswer>()
    const spend = new SpendGate({ session: () => session, budget: () => null, ask: () => answer.promise, warn: (m) => expect.fail(m) })
    await spend.run({ actor: 'agent:a', kind: 'generate', nodes: [agents] }, { cap: yuan(0.3), used: () => [] })
    await spend.run({ actor: 'user', kind: 'generate', nodes: [own] })
    await vi.waitFor(() => expect(made(own)).toBe(1))
    expect(made(agents)).toBe(0)
    answer.resolve({ action: 'accept', values: {} })
    await idle()
    expect(made(agents)).toBe(1)
  })

  it('undoes each of a person’s stays in a field as one step, and keeps what someone else changed meanwhile', async () => {
    const { session, create } = await open()
    const id = create(params())
    const write = (person: string, visit: string, recipe: object) =>
      session.execute({ command: 'image.setRecipe', args: { id, recipe }, visit }, pageOf(person))
    write('p1', 'first', { prompt: '雨' })
    write('p2', 'first', { width: 64 })
    write('p1', 'first', { prompt: '雨中的灯塔' })
    write('p1', 'second', { prompt: '雨中的船' })
    const back = () => {
      session.bus.undoByActor('user:p1', { actor: 'user:p1' })
      return readImage(session.bus.document.nodes[id])?.recipe
    }
    expect([back(), back()]).toMatchObject([
      { prompt: '雨中的灯塔', width: 64 },
      { prompt: '雾中灯塔', width: 64 },
    ])
  })

  describe('through the spend gate', () => {
    /** A session with a ¥0.4 budget, whose gate asks with `ask`, and a priced picture of two that costs ¥0.5. */
    async function gated(ask: SpendOptions['ask']) {
      const opened = await open()
      const spend = new SpendGate({ session: () => opened.session, budget: () => yuan(0.4), ask, warn: (m) => expect.fail(m) })
      return { ...opened, spend, id: opened.create(params({ model: 'cloud' })) }
    }

    it.each([
      ['declined', async () => ({ action: 'decline' }) as const],
      ['not answered in time', async () => ({ action: 'timeout' }) as const],
      ['asked with no page connected', (request: AskRequest) => new Ask({ present: () => false, emit: () => undefined }).ask(request)],
    ])('enqueues nothing for a run past the budget %s', async (_, ask) => {
      const { session, spend, id } = await gated(ask)
      await expect(spend.run(pressed(id, 0.5))).rejects.toMatchObject({ code: 'refused' })
      expect(session.runs.states()).toEqual([])
    })

    const madeBy = (actor: Actor) => ({
      at: expect.any(Number),
      actor,
      turn: 't',
      kind: 'run',
      title: '生成「灯塔」',
      cost: [yuan(0.2)],
      estimated: false,
    })
    it.each<[string, Actor]>([
      ['an agent', 'agent:a'],
      ['the person', 'user'],
    ])('puts what a run %s started spent down in the ledger to it and its turn, a picture at a time', async (_, actor) => {
      const { session, spend, id, idle } = await gated(async () => ({ action: 'accept', values: {} }))
      await spend.run({ ...pressed(id, 0.5), actor, turn: 't' })
      await idle()
      expect(session.ledger.turn('t').entries).toEqual([madeBy(actor), madeBy(actor)].map((e) => ({ ...e, targets: [id] })))
    })

    it('waits across lanes for the source it priced even when its line is removed during approval', async () => {
      const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
      const { session, idle, a, b, made, asset } = await chained({ ...backends, laneOf: (m) => (m === 'cloud' ? cloud : LOCAL_LANE) })
      const before = asset(a)
      session.execute({ command: 'image.setRecipe', args: { id: b, recipe: { model: 'cloud' } } }, undefined)
      const spend = new SpendGate({
        session: () => session,
        budget: () => yuan(0.1),
        warn: (m) => expect.fail(m),
        ask: async () => {
          const [id] = Object.keys(session.bus.document.edges)
          session.execute({ command: 'edge.disconnect', args: { id } }, undefined)
          return { action: 'accept', values: {} }
        },
      })
      await spend.run({ ...pressed(b, 0.25), nodes: [b, a] })
      await idle()
      expect(asset(a)).not.toBe(before)
      expect(made(b)?.inputs).toEqual([{ node: a, role: 'reference', asset: asset(a) }])
      expect(freshness(session.bus.document, b)).toBe('stale-inputs')
    })

    it('sends a picture without a 底图 connected while the person was asked about its cost, and leaves it changed in its inputs', async () => {
      const sent: string[][] = []
      const runner = backends.runner(() => null)
      const recording: SessionBackends = {
        ...backends,
        runner: () => ({
          generate: (job, hooks) => {
            sent.push(job.inputs.map((i) => i.role))
            return runner.generate(job, hooks)
          },
        }),
      }
      const { session, idle, create, b, made } = await chained(recording)
      const base = create({ ...params({ count: 1 }), name: '底图', results: [{ asset: await photo(session), width: 40, height: 30 }] })
      const spend = new SpendGate({
        session: () => session,
        budget: () => yuan(0.1),
        warn: (m) => expect.fail(m),
        ask: async () => {
          session.execute(
            { command: 'edge.connect', args: { from: { node: base, port: 'image' }, to: { node: b, port: 'init' } } },
            undefined,
          )
          return { action: 'accept', values: {} }
        },
      })
      session.execute({ command: 'image.setRecipe', args: { id: b, recipe: { model: 'cloud' } } }, undefined)
      await spend.run(pressed(b, 0.25))
      await idle()
      expect({ sent: sent.at(-1), inputs: made(b)?.inputs.map((i) => i.role), freshness: freshness(session.bus.document, b) }).toEqual({
        sent: ['reference'],
        inputs: ['reference'],
        freshness: 'stale-inputs',
      })
    })

    it('counts what calls to language models cost in what the project spent, and what an agent’s run spent once', async () => {
      const { session, spend, id, idle } = await gated(async () => ({ action: 'accept', values: {} }))
      await spend.run({ actor: 'agent:a', kind: 'generate', nodes: [id] })
      await idle()
      await session.ledger.add(llmCall(0.01))
      expect(spend.spent(OWNER)).toEqual([yuan(0.4), usd(0.01)])
    })

    it('counts what a tool spent itself, such as a provider trial, in what the project spent', async () => {
      const { session, spend } = await gated(async () => ({ action: 'accept', values: {} }))
      await session.ledger.add({ ...llmCall(0.04), kind: 'tool', title: '试用平台' })
      expect(spend.spent(OWNER)).toEqual([usd(0.04)])
    })

    it('enqueues a run past the budget once the person agrees, asking once', async () => {
      const ask = vi.fn(async () => ({ action: 'accept', values: {} }) as const)
      const { session, spend, id, idle } = await gated(ask)
      await spend.run(pressed(id, 0.5))
      expect(session.runs.states()).toMatchObject([{ node: id }])
      expect(ask).toHaveBeenCalledTimes(1)
      await idle()
    })
  })

  it('lists a picture made again byte for byte, as a fixed seed makes it, once, and shows the one it has', async () => {
    // Each run makes the same bytes, as an engine does with the same seed.
    const same: SessionBackends = {
      ...backends,
      runner: () => ({
        generate: async (job, hooks) => {
          const file = join(dir, 'same.png')
          await writeFile(file, Uint8Array.of(...PNG, 1, 2))
          await hooks.made(0, { outputs: [{ kind: 'image', file, mime: 'image/png', width: 96, height: 64 }], seed: 7 })
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, same)
    const id = create(params({ count: 1 }))
    for (let i = 0; i < 2; i++) {
      session.generate([id])
      await idle()
    }
    const p = readImage(session.bus.document.nodes[id])
    expect([p?.results.length, p?.current]).toEqual([1, 0])
  })

  it('keeps with each result what its run did not follow, and nothing with one that followed all', async () => {
    const notes = ['ControlNet 没有生效', undefined]
    const noted: SessionBackends = {
      ...backends,
      runner: (...at) => {
        const runner = backends.runner(...at)
        return {
          generate: (job, hooks) => {
            const note = notes.shift()
            return runner.generate(job, { ...hooks, made: (i, made) => hooks.made(i, { ...made, ...(note ? { note } : {}) }) })
          },
        }
      },
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, noted)
    const id = create(params({ count: 1 }))
    for (let i = 0; i < 2; i++) {
      session.generate([id])
      await idle()
    }
    expect(readImage(session.bus.document.nodes[id])?.results.map((r) => r.made?.note)).toEqual(['ControlNet 没有生效', undefined])
  })

  it('shows about what a priced run will cost once it is queued, then what it has spent as each picture comes', async () => {
    const { session, create, idle, reported } = await open()
    session.generate([create(params({ model: 'cloud' }))])
    await idle()
    const costs = reported.flatMap((list) => list.flatMap((r) => (r.state !== 'failed' && r.cost ? [r.cost.amount] : [])))
    expect(costs.filter((c, i) => c !== costs[i - 1])).toEqual([0.5, 0.2, 0.4])
  })

  it.each([
    ['about what it will cost when it has made nothing yet', 0, [0.5, 0.2, 0.4]],
    ['what it has spent when it has made a picture already', 1, [0.2, 0.4]],
  ])('shows a priced run kept from before a restart with %s', async (_, made, expected) => {
    const recipe = { ...params({ model: 'cloud' }).recipe!, count: 2 }
    const result = { asset: `${'0'.repeat(64)}.png`, width: 96, height: 64, made: { recipe, inputs: [], seed: 7, cost: yuan(0.2) } }
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({ job: { node: 'gone', recipe, inputs: [] }, results: Array<typeof result>(made).fill(result), index: made })
    const { session, idle, reported } = await open()
    session.resume()
    session.continueRuns(['gone'], undefined)
    await idle()
    const costs = reported.flatMap((list) => list.flatMap((r) => (r.state !== 'failed' && r.cost ? [r.cost.amount] : [])))
    expect(costs.filter((c, i) => c !== costs[i - 1])).toEqual(expected)
  })

  it('a run kept from before a restart stops at a price that went up since', async () => {
    const first = await open()
    const id = first.create(params({ model: 'cloud', count: 1 }))
    const { recipe } = readImage(first.session.bus.document.nodes[id])!
    await first.session.close(true)
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({ job: { node: id, recipe: recipe!, inputs: [] }, results: [], index: 0, told: { cost: yuan(0.1) } })
    const { session, idle } = await open()
    session.resume()
    session.continueRuns([id], undefined)
    await idle()
    const failed = session.runs.states().map((r) => r.state === 'failed' && r.message)
    expect({ made: readImage(session.bus.document.nodes[id])!.results.length, failed }).toEqual({
      made: 0,
      failed: ['重试约 ¥0.25。运行前显示的是 ¥0.10'],
    })
  })

  /** One lane, so the price rises after the first picture while the other cards still wait. */
  const risesAfterOne = (): SessionBackends => {
    const { generate } = backends.runner(() => null)
    return {
      ...backends,
      runner: () => ({
        generate: (job, hooks) =>
          generate(job, {
            ...hooks,
            made: async (index, made) => {
              await hooks.made(index, made)
              price = 0.4
            },
          }),
      }),
    }
  }

  /** Makes a card of three pictures that the person was `told` the price of, which rises to ¥0.4 each once the first is made. */
  const risen = async (told?: ShownPrice) => {
    const opened = await open(APP_NODE_TYPES, risesAfterOne())
    const id = opened.create(params({ model: 'cloud', count: 3 }))
    const generated = async (shown = told) => {
      opened.session.generate([id], undefined, shown && { prices: { [id]: shown } })
      await opened.idle()
      return readImage(opened.session.bus.document.nodes[id])!.results.length
    }
    return { ...opened, generated, made: await generated() }
  }

  it('a run of several stops before the picture whose price went up, and its 重试 makes the rest at the price it names', async () => {
    const { session, made, generated } = await risen({ cost: yuan(0.75) })
    expect({ made, runs: session.runs.states() }).toMatchObject({
      made: 1,
      runs: [
        {
          state: 'failed',
          message: '已生成 1 张，第 2 张未生成：重试约 ¥0.80。运行前显示的是 ¥0.75',
          partial: { made: 1, of: 3 },
          retry: { cost: yuan(0.8) },
        },
      ],
    })
    expect(await generated({ cost: yuan(0.8) })).toBe(3)
  })

  it('a run of several that stopped, given another size, makes all of them and keeps those it had made', async () => {
    const { session, generated } = await risen({ cost: yuan(0.75) })
    const [id] = Object.keys(session.bus.document.nodes)
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { width: 64, height: 64 } } }, undefined)
    expect(await generated({ cost: yuan(1.2) })).toBe(4)
  })

  it('a run the app was closed on at its second picture fetches that, and let go on, stops before the third as its price went up', async () => {
    let quitting = true
    const sent = Promise.withResolvers<void>()
    const { generate } = backends.runner(() => null)
    // It hands each picture to a machine that keeps it.
    const keeping: SessionBackends = {
      ...backends,
      runner: () => ({
        generate: (job, hooks) =>
          generate(job, {
            ...hooks,
            agreed: async (index, check) => {
              if (hooks.from?.index !== index || hooks.from.state === undefined) await hooks.agreed?.(index, check)
              await hooks.submitted(index, { id: 'j' })
              if (quitting && index === 1)
                await new Promise((_, reject) => {
                  hooks.signal.addEventListener('abort', () => reject(new Error('cancelled')))
                  sent.resolve()
                })
            },
          }),
      }),
    }
    const first = await open(APP_NODE_TYPES, keeping)
    const id = first.create(params({ model: 'cloud', count: 3 }))
    const made = ({ session }: typeof first) => readImage(session.bus.document.nodes[id])!.results.length
    first.session.generate([id], undefined, { prices: { [id]: { cost: yuan(0.75) } } })
    await vi.waitUntil(() => first.runs().some((r) => r.state === 'running' && r.cost?.amount === 0.2))
    // The first picture is paid for a moment before the second is sent.
    await sent.promise
    await first.session.close(true)
    quitting = false
    price = 0.4
    const second = await open(APP_NODE_TYPES, keeping)
    second.session.resume()
    await vi.waitUntil(() => second.runs().some((r) => r.state === 'queued' && r.paused))
    second.session.continueRuns([id], undefined)
    await second.idle()
    expect({ made: made(second), retry: second.runs().map((r) => r.state === 'failed' && r.retry) }).toEqual({
      made: 2,
      retry: [{ cost: yuan(0.4), places: {} }],
    })
  })

  it('a run nobody was shown a price of goes on as its price goes up, as its gate agreed to it', async () => {
    expect((await risen()).made).toBe(3)
  })

  /** The backends as a platform's, which makes two at once. */
  const platform: SessionBackends = { ...backends, laneOf: () => laneAt({ plugin: 'acme.cloud', cloud: true }) }
  /** Backends whose picture costs what `costs` says when it is sent. */
  const costing = (costs: (recipe: Recipe) => number): SessionBackends => ({
    ...platform,
    check: async (job) => ({ ok: true, cost: yuan(costs(job.recipe)) }),
    runner: () => ({
      generate: (job, hooks) =>
        backends
          .runner(() => null)
          .generate(job, {
            ...hooks,
            agreed: async (index) => hooks.agreed?.(index, async (recipe) => ({ ok: true, cost: yuan(costs(recipe)) })),
          }),
    }),
  })
  /** A session and its gate, which asks nobody but by `ask`, with a card of each of `cards`, a recipe's changes. */
  async function several(
    cards: Partial<Recipe>[],
    using = platform,
    budget: Cost | null = null,
    ask: SpendOptions['ask'] = () => Promise.reject(new Error('asked')),
  ) {
    const opened = await open(APP_NODE_TYPES, using)
    const ids = cards.map((change) => opened.create(params({ model: 'cloud', count: 1, ...change })))
    const spend = new SpendGate({
      session: () => opened.session,
      budget: () => budget,
      ask,
      warn: (m) => expect.fail(m),
    })
    const made = () => ids.map((id) => readImage(opened.session.bus.document.nodes[id])!.results.length)
    const stopped = () => opened.runs().flatMap((r) => (r.state === 'failed' ? [r] : []))
    /** Presses what makes them all, which said of each that it costs what `said` says. */
    const press = async (said: (ShownPrice | undefined)[], request: Partial<SpendRequest> = {}) => {
      const prices = Object.fromEntries(ids.flatMap((id, i) => (said[i] ? [[id, said[i]]] : [])))
      await spend.run({ actor: 'user', kind: 'generate', nodes: ids, prices, ...request })
      await opened.idle()
    }
    return { ...opened, ids, spend, made, stopped, press }
  }
  const at = (amount: number): ShownPrice => ({ cost: yuan(amount) })
  const ten = (told?: ShownPrice) => Array<typeof told>(10).fill(told)

  it.each<[string, ShownPrice | undefined, string]>([
    ['made at 花费未知', undefined, '10 张未生成，共约 ¥2.50。运行前未显示价格'],
    ['whose price went up since', at(0.1), '10 张未生成，共约 ¥2.50。运行前显示的是 ¥1.00'],
  ])('a grid %s orders nothing, though it was agreed to as one, and says so once, with what all of it costs', async (_, told, message) => {
    const { session, spend, ids, made, stopped, press } = await several(
      ten({}).map(() => ({})),
      platform,
      yuan(100),
    )
    const { recipe } = readImage(session.bus.document.nodes[ids[0]!])!
    const planned = ids.map((on) => ({ on, recipe: recipe!, ...(told && { price: told }) }))
    const { grant } = await spend.run({ actor: 'user', kind: 'generate', nodes: [], planned })
    await press(ten(told), { grant: grant! })
    const [failed, ...more] = stopped()
    expect({ made: made().filter(Boolean), more, failed }).toEqual({
      made: [],
      more: [],
      failed: expect.objectContaining({
        message,
        retry: { cost: yuan(2.5), places: {}, all: Object.fromEntries(ids.map((id) => [id, at(0.25)])) },
      }) as unknown,
    })
    await press(Object.values(failed!.retry!.all!))
    expect([made(), stopped()]).toEqual([ten().map(() => 1), []])
  })

  it('leaves out on 重试 of a press for shots without a picture one that got a picture since, and pays for the others alone', async () => {
    const { session, spend, create, stopped, idle } = await several([], platform, yuan(100))
    const ids = ['a', 'b', 'c'].map((shotId) => create({ ...params({ model: 'cloud', count: 1 }), shotId }))
    const press = async (prices: Record<string, ShownPrice>, missing?: true) => {
      await spend.run({ actor: 'user', kind: 'generate', nodes: ids, prices, ...(missing && { missing }) })
      await idle()
    }
    await press(Object.fromEntries(ids.map((id) => [id, at(0.1)])), true)
    const retry = stopped()[0]!.retry!
    expect(retry).toMatchObject({ missing: true, all: { [ids[1]!]: at(0.25) } })
    create({ ...params(), shotId: 'b', results: [{ asset: await photo(session), width: 40, height: 30 }] })
    await press(retry.all!, retry.missing)
    const made = ids.map((id) => readImage(session.bus.document.nodes[id])!.results.length)
    // The runner charges ¥0.2 for each of the two.
    expect([made, session.ledger.total()]).toEqual([[1, 0, 1], [yuan(0.4)]])
  })

  it.each([
    ['above its budget at the prices its form showed', 0.15, true],
    ['within its budget at those, though they went up since', 0.25, false],
  ])('a grid about to be added that comes to %s is asked about: %s, %s', async (_, budget, asks) => {
    const ask = vi.fn(async () => ({ action: 'decline' as const }))
    const { session, spend, ids } = await several([{}], platform, yuan(budget), ask)
    const { recipe } = readImage(session.bus.document.nodes[ids[0]!])!
    const planned = [0, 1].map(() => ({ on: ids[0]!, recipe: recipe!, price: at(0.1) }))
    await spend.run({ actor: 'user', kind: 'generate', nodes: [], planned }).catch(() => undefined)
    expect(ask.mock.calls.length > 0).toBe(asks)
  })

  /** What becomes of a grid shown at ¥0.1 a picture, `made` of each of two there, that the app was closed on, as its first `on` go on. */
  const reopened = async (made: number[], on = made.length) => {
    const recipe = { ...params({ model: 'cloud' }).recipe!, count: 2 }
    const result = { asset: `${'0'.repeat(64)}.png`, width: 96, height: 64 }
    const first = await several(made.map(() => ({ count: 2 })))
    await first.session.close(true)
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    for (const [i, node] of first.ids.entries()) {
      const results = Array<typeof result>(made[i]!).fill(result)
      await kept.set({ job: { node, recipe, inputs: [] }, results, index: made[i]!, told: at(0.2), press: 'grid' })
    }
    const { session, runs } = await open(APP_NODE_TYPES, platform)
    session.resume()
    session.continueRuns(first.ids.slice(0, on), undefined)
    await vi.waitUntil(() => runs().every((r) => r.state === 'failed' || (r.state === 'queued' && r.paused)))
    return runs().map((r) => (r.state === 'failed' ? r.message : r.state))
  }

  it.each([
    ['stops once as it goes on', [0, 0, 0], 3, ['6 张未生成，共约 ¥1.50。运行前显示的是 ¥0.60']],
    [
      'says of one that had made some how many',
      [0, 1],
      2,
      ['重试约 ¥0.50。运行前显示的是 ¥0.20', '已生成 1 张，第 2 张未生成：重试约 ¥0.25。运行前显示的是 ¥0.10'],
    ],
    ['leaves those that still wait for the person', [0, 0], 1, ['queued', '重试约 ¥0.50。运行前显示的是 ¥0.20']],
  ])('a grid the app was closed on while it waited, whose price went up since, %s', async (_, made, on, says) => {
    expect((await reopened(made, on)).toSorted()).toEqual(says.toSorted())
  })

  it('of several started by one press, those whose price holds are made, whether before or after one whose price went up', async () => {
    const { ids, made, stopped, press } = await several(
      [{}, { width: 128 }, {}, { width: 128 }],
      costing((r) => (r.width === 128 ? 0.4 : 0.25)),
    )
    await press(ids.map(() => at(0.25)))
    expect({ made: made(), stopped: stopped().map((r) => [r.message, Object.keys(r.retry?.all ?? {})]) }).toEqual({
      made: [1, 0, 1, 0],
      stopped: [['2 张未生成，共约 ¥0.80。运行前显示的是 ¥0.50', [ids[1], ids[3]]]],
    })
  })

  it('one of several that made some before the price went up says how many it made, and stops the rest with it', async () => {
    const { session, ids, made, stopped, press, idle } = await several([{ count: 3 }, {}], risesAfterOne())
    await press([at(0.75), at(0.25)])
    expect({ made: made(), stopped: stopped().map((r) => [r.node, r.message, r.partial]) }).toEqual({
      made: [1, 0],
      stopped: [[ids[0], '已生成 1 张：其余 3 张未生成，共约 ¥1.20。运行前显示的是 ¥1.00', { made: 1, of: 3 }]],
    })
    session.generate([ids[1]!], undefined, { prices: { [ids[1]!]: at(0.4) } })
    expect(stopped().map((r) => [r.message, r.retry])).toEqual([
      ['已生成 1 张，第 2 张未生成：重试约 ¥0.80。运行前显示的是 ¥0.75', { ...at(0.8), places: {} }],
    ])
    await idle()
  })

  it('one of several already sent at the price shown is made, though the price goes up for another that stops', async () => {
    const [sent, stop] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const { generate } = backends.runner(() => null)
    const rising: SessionBackends = {
      ...platform,
      runner: () => ({
        generate: (job, hooks) =>
          generate(job, {
            ...hooks,
            agreed: async (index, check) => {
              if (job.node === ids[1]) {
                await sent.promise
                return hooks.agreed?.(index, check).finally(stop.resolve)
              }
              await hooks.agreed?.(index, check)
              price = 0.4
              sent.resolve()
              await stop.promise
            },
          }),
      }),
    }
    const { ids, made, stopped, press } = await several([{}, {}], rising)
    await press([at(0.25), at(0.25)])
    expect({ made: made(), stopped: stopped().map((r) => [r.node, r.message]) }).toEqual({
      made: [1, 0],
      stopped: [[ids[1], '重试约 ¥0.40。运行前显示的是 ¥0.25']],
    })
  })

  it.each([
    ['', false],
    [', also once the app was closed and opened again', true],
  ])('a picture run by itself is no longer among those the ones it stopped with say were not made, nor their 重试%s', async (_, closed) => {
    const first = await several([{}, {}, {}])
    const { ids } = first
    await first.press(ids.map(() => at(0.1)))
    if (closed) await first.session.close(true)
    const { session, runs, idle } = closed ? await open(APP_NODE_TYPES, platform) : first
    if (closed) session.resume()
    const says = [1, 2].map((i) => {
      session.generate([ids[i]!], undefined, { prices: { [ids[i]!]: at(0.25) } })
      return runs().flatMap((r) => (r.state === 'failed' ? [[r.message, r.retry]] : []))
    })
    const two = { cost: yuan(0.5), places: {}, all: { [ids[0]!]: at(0.25), [ids[2]!]: at(0.25) } }
    expect(says).toEqual([
      [['2 张未生成，共约 ¥0.50。运行前显示的是 ¥0.20', two]],
      [['重试约 ¥0.25。运行前显示的是 ¥0.10', { ...at(0.25), places: {} }]],
    ])
    await idle()
  })

  it('the pictures an agent was allowed are made at what they cost, as it says no price', async () => {
    const { made, press } = await several([{}, {}], platform, null, async () => ({ action: 'accept', values: {} }))
    await press([], { actor: 'agent:a', turn: 't' })
    expect(made()).toEqual([1, 1])
  })

  it.each<[string, ShownPrice | null | undefined, Cost[]]>([
    ['at the price shown, should it be that again when it is sent', at(0.3), [yuan(0.3)]],
    ['at nothing where no price was shown, as it will not be sent', null, []],
    ['at what it costs now for one that goes on at any price, as an agent’s', undefined, [yuan(0.5)]],
  ])('a picture dearer than was shown is weighed for the budget %s', async (_, told, weighs) => {
    const { session, create } = await open()
    const id = create(params({ model: 'cloud' }))
    expect((await session.estimate(id, 'generate', undefined, undefined, undefined, undefined, told)).cost).toEqual(weighs)
  })

  it.each<[string, string[], unknown]>([
    ['says what it costs', [], { ok: true, cost: yuan(0.25) }],
    ['still says what else keeps it from running', ['reference'], { ok: false, reason: '输入「灯塔」还没有图片' }],
  ])('a check of a picture that has no words yet %s', async (_, roles, answer) => {
    const { session, create } = await open(APP_NODE_TYPES, platform)
    const id = create(params({ model: 'cloud', prompt: '' }))
    for (const port of roles)
      session.execute(
        { command: 'edge.connect', args: { from: { node: create(params()), port: 'image' }, to: { node: id, port } } },
        undefined,
      )
    expect(await session.check(id, undefined)).toEqual(answer)
  })

  it('a check of a picture being written is of the pictures its inputs show, without those that show none', async () => {
    const check = vi.fn(async () => ({ ok: true }))
    const { session, create } = await open(APP_NODE_TYPES, { ...backends, check })
    const asset = await photo(session)
    const shows = create({ ...params(), results: [{ asset, width: 40, height: 30 }] })
    const { recipe } = params({ model: 'cloud', width: 128 })
    await session.checkNew(
      recipe!,
      [
        { role: 'reference', node: shows },
        { role: 'init', node: create(params()) },
      ],
      undefined,
    )
    expect(check.mock.lastCall).toEqual([{ node: '', recipe, inputs: [{ role: 'reference', node: shows, asset }] }, expect.any(Function)])
  })

  it('a run called off while it asks what its picture costs now ends at once and orders nothing, and the others go on', async () => {
    const answer = Promise.withResolvers<void>()
    const asking = Promise.withResolvers<void>()
    const ordered = vi.fn()
    const slow: SessionBackends = {
      ...platform,
      runner: () => ({
        generate: async ({ node }, hooks) => {
          await hooks.agreed?.(0, async () => {
            if (node === ids[0]) {
              asking.resolve()
              await answer.promise
            }
            return { ok: true, cost: yuan(0.4) }
          })
          ordered(node)
        },
      }),
    }
    const { session, ids, idle } = await several([{}, {}], slow)
    session.generate(ids, undefined, { prices: { [ids[0]!]: at(0.25), [ids[1]!]: at(0.4) } })
    await asking.promise
    session.runs.cancel(ids[0]!)
    await idle()
    const before = ordered.mock.calls.flat()
    answer.resolve()
    await session.close()
    expect([before, ordered.mock.calls.flat()]).toEqual([[ids[1]], [ids[1]]])
  })

  it('charges an agent for a run kept from before a restart only with what it spends after, as the rest was charged before', async () => {
    const recipe = { ...params({ model: 'cloud' }).recipe!, count: 2 }
    const result = { asset: `${'0'.repeat(64)}.png`, width: 96, height: 64, made: { recipe, inputs: [], seed: 7, cost: yuan(0.2) } }
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({ job: { node: 'gone', recipe, inputs: [] }, results: [result], index: 1, origin: { actor: 'agent:a', turn: 't' } })
    const { session, idle } = await open()
    session.resume()
    session.continueRuns(['gone'], undefined)
    await idle()
    expect(session.ledger.turn('t').total).toEqual([yuan(0.2)])
  })

  it('does not send again a request the app quit in the middle of: the run keeps and charges what it made, and shows as interrupted', async () => {
    let quitting = true
    const runner = backends.runner(() => null)
    // A run that stops after its first picture until it is cancelled, as when the app quits, but not after the restart.
    const stalling: SessionBackends = {
      ...backends,
      runner: () => ({
        ...runner,
        generate: (job, hooks) =>
          runner.generate(job, {
            ...hooks,
            made: async (index, made) => {
              await hooks.made(index, made)
              if (quitting) await new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new Error('cancelled'))))
            },
          }),
      }),
    }
    const first = await open(APP_NODE_TYPES, stalling)
    const id = first.create(params({ model: 'cloud' }))
    first.session.generate([id], { actor: 'agent:a', turn: 't' })
    await vi.waitUntil(() => first.runs().some((r) => r.state === 'running' && r.cost?.amount === 0.2))
    expect(first.session.charged(id)).toEqual([yuan(0.2)])
    await first.session.close(true)
    quitting = false
    const { session, idle, runs } = await open()
    session.resume()
    await idle()
    expect(session.ledger.turn('t').total).toEqual([yuan(0.2)])
    expect(readImage(session.bus.document.nodes[id])?.results).toHaveLength(1)
    expect(runs()).toEqual([expect.objectContaining({ node: id, state: 'failed', interrupted: true })])
  })

  const step = (kind: string) => [{ id: 's', on: true, kind, version: 1, settings: {} }]
  it.each<[string, number, (session: Session, id: string, fail: () => void) => void]>([
    ['is on order', 1, () => undefined],
    ['was called off, with no answer from its platform yet,', 1, (session, id) => session.runs.cancel(id)],
    ['was called off, with its run yet to end,', 1, (session, id, fail) => (session.runs.cancel(id), fail())],
    ['was lost, with its run yet to end,', 1, (_session, _id, fail) => fail()],
    [
      'was called off and dismissed, with its run yet to end,',
      0,
      (session, id, fail) => {
        session.runs.cancel(id)
        fail()
        session.dismissRequest(OWNER, session.openRequests(OWNER)[0]!.id)
      },
    ],
  ])('a picture that %s counts %i times towards the budget', async (_, times, then) => {
    const [sent, ended] = [Promise.withResolvers<() => void>(), Promise.withResolvers<void>()]
    const slow: SessionBackends = {
      ...backends,
      runner: () => ({
        generate: async (_job, { paid }) => {
          const call = paid!(0, { backend: 'acme', plugin: 'acme.cloud', platform: 'ACME' }, { seed: 1 } as GenerateRequest)
          await call.sending(yuan(0.25))
          await call.submitted({ job: 1 })
          sent.resolve(() => call.failed(new Error('断开'), new Error('断开')))
          // As while the folder of the request is removed.
          await ended.promise
          throw new Error('断开')
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, slow)
    const [id, other] = [create(params({ model: 'cloud', count: 1 })), create(params({ model: 'cloud', count: 1 }))]
    const ask = vi.fn(async (_request: AskRequest) => ({ action: 'decline' }) as const)
    const spend = new SpendGate({ session: () => session, budget: () => yuan(0.01), ask, warn: () => {} })
    session.generate([id])
    then(session, id, await sent.promise)
    await expect(spend.run(pressed(other, 0.25))).rejects.toThrow('未生成')
    expect(ask.mock.calls[0]?.[0].details).toMatchObject([{ total: [yuan(0.25 * times + 0.25)] }])
    ended.resolve()
    await idle()
  })

  const ACME = { backend: 'acme', plugin: 'acme.cloud', platform: 'ACME' }

  async function paidPng(initial: { fps: number } | { width: number }) {
    const states: (JobState | undefined)[] = []
    const size = { width: 48, height: 32 }
    const file = join(dir, 'paid.png')
    const using: SessionBackends = {
      ...backends,
      runner: () => ({
        generate: async (_, hooks) => {
          const call = hooks.paid!(0, ACME)
          states.push(call.state)
          if (call.state === undefined) {
            await call.sending(yuan(0.2))
            await call.submitted({ id: 'job' })
          }
          await sharp({ create: { ...size, channels: 3, background: '#368' } })
            .png()
            .toFile(file)
          const extra = call.state === undefined ? initial : {}
          await hooks.made(0, { outputs: [{ kind: 'image', file, mime: 'image/png', ...size, ...extra }], cost: yuan(0.2) })
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, using)
    const id = create(params({ model: 'cloud', count: 1 }))
    session.generate([id])
    await idle()
    const reopen = async () => {
      await session.close()
      const next = await open(APP_NODE_TYPES, using)
      next.session.resume()
      await next.idle()
      return next
    }
    return { session, id, states, reopen }
  }

  it('keeps a paid PNG on its card after a restart without the frame rate the engine sent with it', async () => {
    const { id, states, reopen } = await paidPng({ fps: 0 })
    const { session } = await reopen()
    const result = currentResult(readImage(session.bus.document.nodes[id])!)
    expect(result).toMatchObject({ asset: expect.stringMatching(/\.png$/), width: 48, height: 32 })
    expect(result && 'fps' in result).toBe(false)
    expect(session.openRequests(OWNER)).toEqual([])
    expect(states).toEqual([undefined])
    expect(session.ledger.total()).toEqual([yuan(0.2)])
  })

  it('fetches a paid PNG with corrected dimensions after a restart without ordering or charging again', async () => {
    const { session, id, states, reopen } = await paidPng({ width: 0 })
    expect(readImage(session.bus.document.nodes[id])?.results).toEqual([])
    expect(session.ledger.total()).toEqual([yuan(0.2)])
    const [request] = session.openRequests(OWNER)
    expect(request).toMatchObject({ node: id, status: 'lost' })

    const next = await reopen()
    next.session.reconnect(OWNER, request!.id)
    await next.idle()
    expect(states).toEqual([undefined, { id: 'job' }])
    expect(readImage(next.session.bus.document.nodes[id])?.results).toMatchObject([{ width: 48, height: 32 }])
    expect(next.session.openRequests(OWNER)).toEqual([])
    expect(next.session.ledger.total()).toEqual([yuan(0.2)])
  })

  describe.each<['starts' | 'started' | 'stops' | 'fails', string]>([
    ['starts', 'while a platform starts and tells no price'],
    ['started', 'when a platform is up only after it was asked for a price'],
    ['stops', 'when a platform’s plugin stops as it is asked for a price'],
    ['fails', 'when a platform cannot tell its price'],
  ])('%s: %s', (how) => {
    it.each<[string, string, 'generate' | 'steps', number]>([
      ['a picture on order as the app was killed', 'its request was noted to cost', 'generate', 0.6],
      ['a picture', 'it was weighed at, before it ordered anything,', 'generate', 0.25],
      ['a picture nobody weighed', 'the queue shows for it', 'generate', 0.25],
      ['a run of two pictures', 'it was weighed at, with one of them made and paid for,', 'generate', 0.5],
      ['an edit step', 'its request was noted to cost', 'steps', 0.6],
      ['an edit step', 'it was weighed at, before it ordered anything,', 'steps', 0.5],
    ])('%s counts at what %s towards the budget', async (what, of, kind, noted) => {
      const orders = of.startsWith('its request')
      const recipe = params({ model: 'cloud', count: what.includes('two') ? 2 : 1 }).recipe!
      const picture = { results: [{ asset: `${'0'.repeat(64)}.png`, width: 96, height: 64 }], steps: step(PAID) }
      const first = await open()
      const [id, other] = [
        first.create({ ...params(), recipe, ...(kind === 'steps' ? picture : {}) }),
        first.create(params({ model: 'elsewhere', count: 1 })),
      ]
      await first.session.close(true)
      if (orders && kind === 'generate') {
        const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
        const job = { node: id, recipe, inputs: [] }
        const about = { title: '生成', node: id, of: { kind, job, index: 0 }, to: ACME, state: { job: 1 }, cost: yuan(0.6) }
        await kept.keepPaid({ id: 'r', status: 'sent', at: 1, ...about })
        await kept.set({ job, results: [], index: 0, sent: true })
      }
      let [away, starting, budget] = [false, false, 10]
      /** Whether it tells nothing, asked now, as its plugin stops or is up only after that. */
      const asked = () => {
        if (away && how === 'stops') starting = true
        if (away && how === 'started') starting = false
        return away
      }
      const [reached, ended] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      const waits = async () => {
        reached.resolve()
        await ended.promise
        throw new Error('断开')
      }
      const { session, idle, runs } = await open(APP_NODE_TYPES, {
        ...backends,
        starting: () => starting,
        listed: ({ recipe: { model } }) => {
          const tells = model === 'elsewhere' || (model === 'cloud' && !(starting && asked()))
          return { on: 'acme', model, prices: tells ? [{ tier: '', per: 'run', ...yuan(0.25) }] : [] }
        },
        check: async (job) => {
          if (job.recipe.model === 'cloud' && asked()) throw new Error('插件已停止')
          return { ok: true, cost: yuan(0.25) }
        },
        runner: () => ({
          generate: async (job, hooks) => {
            if (recipe.count > 1) await backends.runner(() => null).generate({ ...job, recipe: { ...recipe, count: 1 } }, hooks)
            await waits()
          },
        }),
        steps: {
          ...stepsOf(),
          check: async (job) =>
            (await stepsOf().check(job)).map((c) =>
              asked() ? { ...c, costs: [], ...(how === 'fails' ? { blocker: '插件已停止' } : {}) } : c,
            ),
          run: async (job, hooks) => {
            const call = orders && (await hooks.pay(job.steps[0]!)(ACME, { seed: 1 } as GenerateRequest, async () => undefined))
            if (call && 'sending' in call) await call.sending(yuan(0.6))
            await waits()
          },
        },
      })
      const ask = vi.fn(async (_request: AskRequest) => ({ action: 'decline' }) as const)
      const spend = new SpendGate({ session: () => session, budget: () => yuan(budget), ask, warn: () => {} })
      if (what.endsWith('nobody weighed')) {
        session.generate([id])
        await vi.waitUntil(() => runs().some((r) => 'cost' in r))
      } else if (!orders) await spend.run({ actor: 'agent:a', kind, nodes: [id] }, { cap: yuan(10), used: () => [] })
      // Neither was weighed: what its request was noted to cost is all there is.
      else if (kind === 'steps') session.runSteps(id)
      else session.resume()
      await reached.promise
      away = true
      starting = how.startsWith('start')
      budget = 0.01
      await expect(spend.run(pressed(other, 0.25))).rejects.toThrow('未生成')
      expect(ask.mock.calls.map(([{ details }]) => details)).toMatchObject([[{ total: [yuan(expect.closeTo(noted + 0.25))] }]])
      ended.resolve()
      await idle()
    })
  })

  it('a job at a price nobody knows, fetched after its run was lost, has the person asked about another such call beside it', async () => {
    const [reached, ended] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const generate: ReturnType<SessionBackends['runner']>['generate'] = async (_job, { paid }) => {
      const call = paid!(0, ACME, { seed: 1 } as GenerateRequest)
      if (call.state === undefined) {
        await call.sending()
        await call.submitted({ job: 1 })
        throw call.failed(new Error('断开'), new Error('断开'))
      }
      reached.resolve()
      await ended.promise
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, runner: () => ({ generate }) })
    const [id, other] = [create(params({ model: 'open', count: 1 })), create(params({ model: 'open', count: 1 }))]
    const ask = vi.fn(async (_request: AskRequest) => ({ action: 'decline' }) as const)
    const spend = new SpendGate({ session: () => session, budget: () => yuan(10), agreed: () => true, ask, warn: () => {} })
    session.generate([id])
    await idle()
    session.reconnect(OWNER, session.openRequests(OWNER)[0]!.id)
    await reached.promise
    await expect(spend.run(pressed(other))).rejects.toThrow('未生成')
    expect(ask.mock.calls[0]?.[0].details).toMatchObject([{ rows: [{ label: '进行中', cost: [], unpriced: true }, { unpriced: true }] }])
    ended.resolve()
    await idle()
  })

  it.each<[string, Partial<GenerateRequest>, string]>([
    ['an instruction edit', { task: 'instruct-edit' }, 'instruct-edit'],
    ['a redraw', {}, 'image-to-image'],
    ['a redraw by a model that was shown the selection', { task: 'instruct-edit' }, 'inpaint'],
    ['an erase by one', { task: 'instruct-edit' }, 'erase'],
  ])('the job of %s, fetched after its run was lost, is asked for at the platform that has it', async (_, request, task) => {
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      steps: {
        ...stepsOf(),
        run: async (job, hooks) => {
          named = hooks.named
          const call = await hooks.pay(job.steps[0]!)(ACME, { seed: 1, ...request } as GenerateRequest, async () => undefined)
          if (!('sending' in call)) return
          if (call.state === undefined) await call.sending(yuan(0.6))
          await call.submitted({ job: 1 })
          throw call.failed(new Error('断开'), new Error('断开'))
        },
      },
    })
    session.runSteps(create({ ...params(), results: [{ asset: await photo(session), width: 40, height: 30 }], steps: step(PAID) }))
    await idle()
    session.reconnect(OWNER, session.openRequests(OWNER)[0]!.id)
    await idle()
    expect(named?.['s']?.[task]).toMatchObject({ backend: 'acme', name: 'ACME', paid: {} })
  })

  it.each<[string, 'later' | 'meanwhile' | 'priced', (session: Session, id: string) => void]>([
    ['was run again before that', 'later', (session, id) => session.runSteps(id)],
    ['was connected to again before that', 'later', (session) => session.reconnect(OWNER, session.openRequests(OWNER)[0]!.id)],
    ['was run again as that came', 'meanwhile', (session, id) => session.runSteps(id)],
    ['was run again and refused for a price that was not shown before', 'priced', (session, id) => session.runSteps(id)],
  ])('a lost job of an edit step goes on by itself once its plugin is up, when the step %s', async (_, comes, press) => {
    const did: string[] = []
    let up = true
    const own = stepsOf()
    const steps: SessionBackends['steps'] = {
      ...own,
      check: async (job) => {
        if (up) return own.check(job)
        if (comes === 'meanwhile') comeUp()
        return job.steps.map(({ id }) => ({ id, costs: [], blocker: '正在启动「抠图」', cause: 'starting' as const }))
      },
      run: async (job, hooks) => {
        const [one] = job.steps
        if (!one) return
        if (comes === 'priced' && did.length && !hooks.collects)
          throw new RunFailure('重试约 ¥0.50。运行前未显示「ACME」的价格', { retry: { places: {} } })
        const call = await hooks.pay(one)(ACME, { seed: 1 } as GenerateRequest, async () => undefined)
        if (!('sending' in call)) throw new Error('nothing was made before')
        if (call.state === undefined) {
          did.push('ordered')
          await call.sending(yuan(0.5))
          await call.submitted({ job: 1 })
          throw call.failed(new Error('断开'), new Error('断开'))
        }
        did.push('fetched')
        const { made } = await makeOne(one, job.input)
        const file = made.outputs[0]!.path
        await call.finished?.({ outputs: [{ kind: 'image', file, mime: 'image/png', width: 96, height: 64 }], cost: yuan(0.5) })
        await hooks.store(one, made, job.input.asset, [])
      },
    }
    const platforms = { ...backends.platforms, holds: () => up }
    const { session, create, idle, runs } = await open(APP_NODE_TYPES, { ...backends, steps, platforms, running: () => up })
    const id = create({ ...params(), results: [{ asset: await photo(session), width: 96, height: 64 }], steps: step(PAID) })
    session.runSteps(id)
    await idle()
    const comeUp = () => {
      up = true
      session.pluginsChanged()
    }
    up = comes === 'priced'
    press(session, id)
    if (comes === 'later') {
      await idle()
      // Not up yet, the plugin is not asked.
      session.pluginsChanged()
      comeUp()
    }
    await vi.waitFor(() => expect({ did, runs: runs() }).toEqual({ did: ['ordered', 'fetched'], runs: [] }))
  })

  it('a run counts no more at an edit step it was weighed at and that was turned off since', async () => {
    const [reached, ended] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const generate = async () => {
      reached.resolve()
      await ended.promise
      throw new Error('断开')
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, runner: () => ({ generate }) })
    const cloud = params({ model: 'cloud', count: 1 })
    const [id, other] = [create({ ...cloud, steps: step(PAID) }), create(cloud)]
    const ask = vi.fn(async (_request: AskRequest) => ({ action: 'decline' }) as const)
    let budget = 10
    const spend = new SpendGate({ session: () => session, budget: () => yuan(budget), ask, warn: () => {} })
    await spend.run(pressed(id, 0.25))
    await reached.promise
    const off = step(PAID).map((s) => ({ ...s, on: false }))
    session.execute({ command: 'image.setSteps', args: { id, steps: off } }, undefined)
    budget = 0.01
    await expect(spend.run(pressed(other, 0.25))).rejects.toThrow('未生成')
    expect(ask.mock.calls.map(([{ details }]) => details)).toMatchObject([[{ total: [yuan(0.25 + 0.25)] }]])
    ended.resolve()
    await idle()
  })

  it.each([
    ['before that step is stored', false],
    ['once that step is stored', true],
  ])('a run whose edit step does without a request that failed still counts at the paid step after it, %s', async (_, stored) => {
    const [reached, ended] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const steps: SessionBackends['steps'] = {
      ...stepsOf(),
      run: async (job, hooks) => {
        const [first] = job.steps
        const call = await hooks.pay(first!)(ACME, { seed: 1 } as GenerateRequest, async () => undefined)
        if ('made' in call) throw new Error('nothing was made before')
        await call.sending(yuan(0.5))
        await call.submitted({ job: 1 })
        call.failed(new Error('断开'), new Error('断开'))
        if (stored) await hooks.store(first!, (await makeOne(first!, job.input)).made, job.input.asset, [])
        reached.resolve()
        await ended.promise
      },
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
    const both = ['s', 't'].flatMap((of) => step(PAID).map((one) => ({ ...one, id: of })))
    const results = [{ asset: `${'0'.repeat(64)}.png`, width: 96, height: 64 }]
    const [id, other] = [create({ ...params(), results, steps: both }), create(params({ model: 'cloud', count: 1 }))]
    const ask = vi.fn(async (_request: AskRequest) => ({ action: 'decline' }) as const)
    const spend = new SpendGate({ session: () => session, budget: () => yuan(1), ask, warn: () => {} })
    session.runSteps(id)
    await reached.promise
    await expect(spend.run(pressed(other, 0.25))).rejects.toThrow('未生成')
    // The request that failed may still cost ¥0.5, and the step after it does.
    expect(ask.mock.calls[0]?.[0].details).toMatchObject([{ total: [yuan(1.25)] }])
    ended.resolve()
    await idle()
  })

  it.each([
    ['is followed by the free steps after it, up to one that costs', {}, ['s0', 's1']],
    ['is kept, as it is paid for, though its settings changed before its turn', { scale: 4 }, ['s0']],
  ])('an edit step whose job is fetched after its run ended %s', async (_, settings, outputs) => {
    const steps: SessionBackends['steps'] = {
      ...stepsOf(),
      run: async (job, hooks) => {
        let input = job.input
        for (const one of job.steps) {
          if (hooks.wanted?.(one) === false) continue
          const { made, spent } = await makeOne(one, input)
          if (spent.length) {
            const call = await hooks.pay(one)(ACME, { seed: 1 } as GenerateRequest, async () => undefined)
            if ('made' in call) throw new Error('nothing was made before')
            if (call.state === undefined) {
              await call.sending(yuan(0.5))
              await call.submitted({ job: 1 })
              throw call.failed(new Error('断开'), new Error('断开'))
            }
            const file = made.outputs[0]!.path
            await call.finished?.({ outputs: [{ kind: 'image', file, mime: 'image/png', width: 96, height: 64 }], cost: yuan(0.5) })
          }
          input = await hooks.store(one, made, input.asset, spent)
        }
      },
    }
    const { session, create, idle, runs } = await open(APP_NODE_TYPES, { ...backends, steps })
    const chain = [PAID, FREE, PAID].flatMap((kind, i) => step(kind).map((one) => ({ ...one, id: `s${i}` })))
    const id = create({ ...params(), results: [{ asset: await photo((await open()).session), width: 96, height: 64 }], steps: chain })
    session.runSteps(id)
    await idle()
    session.reconnect(OWNER, session.openRequests(OWNER)[0]!.id)
    const changed = chain.map((s) => (s.id === 's0' ? { ...s, settings: { ...s.settings, ...settings } } : s))
    session.execute({ command: 'image.setSteps', args: { id, steps: changed } }, undefined)
    await idle()
    const made = Object.keys(readImage(session.bus.document.nodes[id])!.outputs)
    expect({ made, runs: runs(), spent: session.ledger.total() }).toEqual({ made: outputs, runs: [], spent: [yuan(0.5)] })
  })

  it.each([
    ['a paid request', true],
    ['its engine, with no request', false],
  ])('an edit step costs nothing more from the moment what %s cost is spent, before its picture is stored', async (_, requests) => {
    const steps: SessionBackends['steps'] = {
      ...stepsOf(),
      run: async (job, hooks) => {
        const [step] = job.steps
        const file = join(dir, 'edited.png')
        await writeFile(file, picture())
        const size = { width: 96, height: 64 }
        const pay = hooks.pay(step!)
        if (requests) {
          const to = { backend: 'acme', plugin: 'acme.cloud', platform: 'ACME' }
          const call = await pay(to, { seed: 1 } as GenerateRequest, async () => undefined)
          if ('made' in call) throw new Error('nothing was made before')
          await call.sending(yuan(0.5))
          await call.finished?.({ outputs: [{ kind: 'image', file, mime: 'image/png', ...size }], cost: yuan(0.5) })
        }
        await hooks.store(step!, { outputs: [{ path: file, kind: 'image', ...size }] }, job.input.asset, [yuan(0.5)])
      },
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
    const id = create(params({ count: 1 }))
    session.generate([id])
    await idle()
    session.execute({ command: 'node.setParams', args: { id, params: { steps: step(PAID) } } }, undefined)
    const left = [session.estimate(id, 'steps', undefined)]
    session.ledger.listen(({ cost }) => cost.length && left.push(session.estimate(id, 'steps', undefined)))
    session.runSteps(id)
    await idle()
    expect(await Promise.all(left)).toEqual([{ cost: [yuan(0.5)], unpriced: [] }, NOTHING])
  })

  it('keeps with a picture an edit step made what was said of it, and with no other of the same run', async () => {
    const make: MakeStep = async (step, input) => {
      const [one, other] = await Promise.all([makeOne(step, input), makeOne(step, input)])
      return {
        ...one,
        made: {
          outputs: [
            { ...one.made.outputs[0]!, note: '可能残留标记色', seed: 1 },
            { ...other.made.outputs[0]!, seed: 2 },
          ],
        },
      }
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps: stepsOf(make) })
    const results = [{ asset: await photo((await open()).session), width: 96, height: 64 }]
    const id = create({ ...params(), results, steps: step(PAID) })
    session.runSteps(id)
    await idle()
    const { outputs } = readImage(session.bus.document.nodes[id])!
    expect(resultsOf(outputs['s']).map(({ made }) => [made.seed, made.note])).toEqual([
      [1, '可能残留标记色'],
      [2, undefined],
    ])
  })

  it.each([
    ['its platform tells the prices', false],
    ['nothing does, as its plugin stopped', true],
  ])('what an edit step ordered in a run that lost it counts once while the step runs again, while %s', async (_, silent) => {
    const seen: number[] = []
    let [running, runs] = [false, 0]
    const count = async () => {
      const amounts = [
        session.ledger.total(),
        session.openCosts().flatMap((o) => o.cost ?? []),
        (await session.estimate(id, 'steps', undefined)).cost,
      ]
      seen.push(amounts.flat().reduce((sum, c) => sum + c.amount, 0))
    }
    const steps: SessionBackends['steps'] = {
      ...stepsOf(),
      check: (job) => (silent && running ? Promise.reject(new Error('插件已停止')) : stepsOf().check(job)),
      run: async (job, hooks) => {
        running = true
        const [step] = job.steps
        const file = join(dir, 'edited.png')
        await writeFile(file, picture())
        const size = { width: 96, height: 64 }
        const pay = hooks.pay(step!)
        await count()
        const to = { backend: 'acme', plugin: 'acme.cloud', platform: 'ACME' }
        const call = await pay(to, { seed: 1 } as GenerateRequest, async () => undefined)
        if ('made' in call) throw new Error('nothing was made before')
        if (call.state === undefined) await call.sending(yuan(0.5))
        await call.submitted({ job: 1 })
        await count()
        const lost = ++runs < 3 && call.failed(new Error('断开'), new Error('断开'))
        if (!lost) await call.finished?.({ outputs: [{ kind: 'image', file, mime: 'image/png', ...size }], cost: yuan(0.5) })
        await count()
        running = false
        if (lost) throw lost
        await hooks.store(step!, { outputs: [{ path: file, kind: 'image', ...size }] }, job.input.asset, [yuan(0.5)])
      },
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
    const id = create(params({ count: 1 }))
    session.generate([id])
    await idle()
    // The second is still to run at the end, and what the first was charged is never taken off its price.
    const both = ['s', 't'].flatMap((of) => step(PAID).map((one) => ({ ...one, id: of })))
    session.execute({ command: 'node.setParams', args: { id, params: { steps: both } } }, undefined)
    for (const _ of ['lost', 'lost again', 'fetched']) {
      session.runSteps(id, undefined, { weighed: await session.estimate(id, 'steps', undefined) })
      await idle()
      await count()
    }
    expect(seen).toEqual(Array(12).fill(1))
  })

  /**
   * What another picture at ¥0.25 comes to, by its question, as each call of a run of two edit steps is under way: they
   * are planned at one call of ¥0.5 each, and make as many as `calls` says. With `silent` nothing tells a price then, the
   * `first` call may be lost, and the second goes to `model`. The budget is `set` once the run is under way. With `early`
   * a call has not been sent then. Of the steps of `chain` one may be switched `off` or `deleted` as the first call is
   * under way, and `x` is of a plugin that is missing. The step a run fails on comes last.
   */
  async function besideCalls(how: {
    calls?: number[]
    silent?: boolean
    first?: 'made' | 'lost'
    model?: string | undefined
    budget?: number | undefined
    set?: number | undefined
    early?: boolean
    chain?: string
    off?: string
    deleted?: string
  }): Promise<string[]> {
    const { calls = [2, 1], silent = false, first = 'made', model, budget, set = budget, early = false, off, deleted } = how
    let [away, most, made] = [false, budget, 0]
    const plays = [...calls]
    const ask = vi.fn(async ({ title }: AskRequest): Promise<AskAnswer> => {
      return title.startsWith('生成') ? { action: 'decline' } : { action: 'accept', values: {} }
    })
    const spend = new SpendGate({ session: () => session, budget: () => (most === undefined ? null : yuan(most)), ask, warn: () => {} })
    const weigh = async () => {
      ;[away, most] = [silent, 0.01]
      await expect(spend.run(pressed(other, 0.25))).rejects.toThrow('未生成')
      ;[away, most] = [false, set]
    }
    const contributions = new Contributions(APP_MANIFEST, () => {})
    const cut = { id: 'cut', name: '抠图', hue: 10, version: 1, media: ['image' as const], needs: [], settings: {}, defaults: {} }
    const engines = { '@picreation/plugin-api': '^0.7.0' }
    const manifest = {
      schemaVersion: 2 as const,
      id: 'acme.steps',
      version: '1.0.0',
      name: 'Acme',
      engines,
      contributes: { editSteps: [cut] },
    }
    contributions.rebuild([{ manifest, builtIn: false, enabled: true }])
    const requests = await RequestFolders.create()
    const size = { width: 96, height: 64 }
    const steps: EditSteps = new EditSteps({
      contributions,
      invoke: async (_plugin, _step, method, args) => {
        if (method === 'plan') return { output: size, calls: [{ task: 'remove-background', ...size }] }
        const { run, dir: folder } = args[1] as StepRunScope
        most = set
        for (let left = plays.shift() ?? 0; left > 0; left--)
          await steps.engine('acme.steps', run, 'remove-background', model && made === 1 ? { model } : {}).catch(() => undefined)
        await writeFile(join(folder, 'out.png'), picture())
        return { outputs: [{ path: join(folder, 'out.png'), kind: 'image', ...size }] }
      },
      backends: {
        checkTask: async (call) => {
          if (away) throw new Error('插件已停止')
          const unpriced = [{ on: 'acme', model: 'open', task: 'remove-background', platform: 'ACME' }]
          return { ok: true, ...(call.model ? { unpriced } : { cost: yuan(0.5) }) }
        },
        priceable: async () => undefined,
        modelOf: () => undefined,
        producer: () => 'Acme',
        task: async (call, _dir, _signal, _progress, pay) => {
          if (early) await weigh()
          const paid = await pay!(ACME, { seed: ++made } as GenerateRequest, async () => undefined)
          if ('made' in paid) throw new Error('nothing was made before')
          await paid.sending(call.model ? undefined : yuan(0.5))
          await paid.submitted({ job: made })
          const left = chain.filter((s) => s.id !== deleted).map((s) => ({ ...s, on: s.id !== off }))
          if (made === 1) session.execute({ command: 'image.setSteps', args: { id, steps: left } }, undefined)
          if (!early) await weigh()
          if (first === 'lost' && made === 1) throw paid.failed(new Error('断开'), new Error('断开'))
          return paid.finished!({ outputs: [], cost: yuan(0.5) })
        },
      } as Partial<EditStepsDeps['backends']> as EditStepsDeps['backends'],
      codec,
      assetPath: async (asset) => session.project.assetPath(asset),
      requests,
      spend,
      failure: (error) => error,
    })
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
    const chain = [...(how.chain ?? 'st')].map((id) => {
      return { id, on: true, kind: `${id === 'x' ? 'gone' : 'acme'}.steps:cut`, version: 1, settings: {} }
    })
    const id = create({ ...params(), results: [{ asset: await photo(session), ...size }], steps: chain })
    const other = create(params({ model: 'cloud', count: 1 }))
    const shown = Object.fromEntries(chain.map((s) => [s.id, { places: {}, cost: [yuan(0.5)] }]))
    await spend.run({ actor: 'user', kind: 'steps', nodes: [id], shown: { [id]: shown }, until: chain.at(-1)!.id, again: true })
    await idle()
    await requests.close()
    const totals = ask.mock.calls.flatMap(([{ title, details }]) => {
      const costs = title.startsWith('生成') && details?.find((d) => d.type === 'costs')
      return costs ? [`${costs.total[0]?.amount}${costs.rows.some((r) => r.label === '进行中' && r.unpriced) ? '?' : ''}`] : []
    })
    return [...totals, ...session.runs.failures().map((run) => `${run.step?.id} fails`)]
  }

  describe.each([
    ['while its platform tells the prices', false],
    ['while nothing does', true],
  ])('a call past the plan of an edit step counts once until it is paid, %s,', (_, silent) => {
    it.each<[string, 'made' | 'lost', string | undefined, number]>([
      ['which the person agreed to', 'made', undefined, 0.01],
      ['which the person agreed to after the one before was lost', 'lost', undefined, 0.01],
      ['at a price nobody knows, which the person agreed to', 'made', 'open', 0.01],
      ['which fitted the budget', 'made', undefined, 10],
    ])('%s', async (_, first, model, budget) => {
      const totals = await besideCalls({ silent, first, model, budget })
      // What nobody knew the price of may count until its run ends.
      expect(totals).toEqual(['1.25', model ? '1.25?' : '1.75', expect.stringMatching(model ? /^1\.75/ : /^1\.75$/)])
    })
  })

  it.each<[string, Parameters<typeof besideCalls>[0], string[]]>([
    ['the person agreed to, before it is sent', { budget: 0.01, early: true }, ['1.25', '1.75', '1.75']],
    ['begun with no budget and given one before its first call', { set: 10 }, ['1.25', '1.75', '1.75']],
    ['begun with no budget and given one as its calls are under way', {}, ['1.25', '1.75', '1.75']],
    ['whose first step made none of the calls it planned', { budget: 10, calls: [0, 2] }, ['0.75', '1.25']],
  ])('each call of an edit step counts once until it is paid in a run %s', async (_, how, totals) => {
    expect(await besideCalls(how)).toEqual(totals)
  })

  it.each<[string, Parameters<typeof besideCalls>[0], string[]]>([
    ['one switched off', { off: 't' }, ['1.25']],
    ['one deleted', { deleted: 't' }, ['1.25']],
    ['one deleted, begun with no budget', { deleted: 't', budget: undefined, set: 10 }, ['1.25']],
    ['those after one deleted under way, begun with no budget', { deleted: 's', budget: undefined, set: 10 }, ['1.25', 't fails']],
    ['one deleted that cannot run', { chain: 'sx', deleted: 'x' }, ['0.75']],
    ['one deleted that cannot run and one after it, which it names', { chain: 'sxu', deleted: 'x' }, ['0.75', 'u fails']],
    ['one deleted after others it was to follow', { chain: 'stu', deleted: 'u' }, ['1.75', '1.75']],
    ['one switched off before the one it fails on', { chain: 'stx', off: 't' }, ['1.25', 'x fails']],
  ])('a run of edit steps leaves out %s, which counts until its turn, as it may be put back', async (_, how, totals) => {
    expect(await besideCalls({ budget: 10, calls: [1, 1, 1], ...how })).toEqual(totals)
  })

  it('an edit step deleted while its request is under way still counts at what that may cost', async () => {
    const seen: Cost[][] = []
    const steps: SessionBackends['steps'] = {
      ...stepsOf(),
      run: async (job, hooks) => {
        const call = await hooks.pay(job.steps[0]!)(ACME, { seed: 1 } as GenerateRequest, async () => undefined)
        if ('made' in call) throw new Error('nothing was made before')
        await call.sending(yuan(0.5))
        session.execute({ command: 'image.setSteps', args: { id, steps: [] } }, undefined)
        seen.push((await session.estimate(id, 'steps', undefined)).cost)
        await call.finished?.({ outputs: [], cost: yuan(0.5) })
      },
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
    const results = [{ asset: `${'0'.repeat(64)}.png`, width: 96, height: 64 }]
    const id = create({ ...params(), results, steps: step(PAID) })
    session.runSteps(id, undefined, { weighed: { cost: [yuan(0.5)], unpriced: [] } })
    await idle()
    expect(seen).toEqual([[yuan(0.5)]])
  })

  it('a call past an edit step’s plan counts while it is fetched, after its run was lost with one made before', async () => {
    const seen: Cost[][] = []
    const steps: SessionBackends['steps'] = {
      ...stepsOf(),
      run: async (job, hooks) => {
        const pay = hooks.pay(job.steps[0]!)
        for (const seed of [1, 2]) {
          const call = await pay(ACME, { seed } as GenerateRequest, async () => undefined)
          if ('made' in call) continue
          if (call.state === undefined) await call.sending(yuan(0.5))
          else seen.push((await session.estimate(id, 'steps', undefined)).cost)
          await call.submitted({ job: seed })
          if (seed === 2) throw call.failed(new Error('断开'), new Error('断开'))
          await call.finished?.({ outputs: [], cost: yuan(0.5) })
        }
      },
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
    const results = [{ asset: `${'0'.repeat(64)}.png`, width: 96, height: 64 }]
    const id = create({ ...params(), results, steps: step(PAID) })
    session.runSteps(id)
    await idle()
    session.reconnect(OWNER, session.openRequests(OWNER)[0]!.id)
    await idle()
    expect(seen).toEqual([[yuan(0.5)]])
  })

  it.each([
    ['while its platform tells the prices', false],
    ['while nothing does', true],
  ])('what pictures at a price nobody knew were billed is taken off no price of the edit steps after them, %s', async (_, silent) => {
    const totals: string[] = []
    let [away, most] = [false, 10]
    /** What another picture at ¥0.25 comes to, by its question. */
    const beside = async () => {
      ;[away, most] = [silent, 0.01]
      await expect(spend.run(pressed(other, 0.25))).rejects.toThrow('未生成')
      ;[away, most] = [false, 10]
      const costs = ask.mock.lastCall![0].details?.find((d) => d.type === 'costs')
      totals.push(costs!.total[0]!.amount.toFixed(2))
    }
    const steps: SessionBackends['steps'] = {
      ...stepsOf(),
      check: (job) => (away ? Promise.reject(new Error('插件已停止')) : stepsOf().check(job)),
      run: async (job, hooks) => {
        let input = job.input
        for (const step of job.steps) {
          const call = await hooks.pay(step)(ACME, { seed: 1 } as GenerateRequest, async () => undefined)
          if ('made' in call) throw new Error('nothing was made before')
          await call.sending(yuan(0.5))
          await beside()
          await call.finished?.({ outputs: [], cost: yuan(0.5) })
          input = await hooks.store(step, (await makeOne(step, input)).made, input.asset, [yuan(0.5)])
        }
      },
    }
    const generate: ReturnType<SessionBackends['runner']>['generate'] = async (job, { made }) => {
      const { width, height, count } = job.recipe
      for (let i = 0; i < count; i++) {
        if (i === 2) await beside()
        const file = join(dir, `made-${i}.png`)
        await writeFile(file, picture())
        await made(i, { outputs: [{ kind: 'image', file, mime: 'image/png', width, height }], cost: yuan(0.6) })
      }
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, runner: () => ({ generate }), steps })
    const both = ['s', 't'].flatMap((of) => step(PAID).map((one) => ({ ...one, id: of })))
    const id = create({ ...params({ model: 'open', count: 3 }), steps: both })
    const other = create(params({ model: 'cloud', count: 1 }))
    const ask = vi.fn(async (_: AskRequest): Promise<AskAnswer> => (most < 1 ? { action: 'decline' } : { action: 'accept', values: {} }))
    const spend = new SpendGate({ session: () => session, budget: () => yuan(most), ask, warn: () => {} })
    const shown = Object.fromEntries(both.map((step) => [step.id, { places: {}, cost: [yuan(0.5)] }]))
    await spend.run({ ...pressed(id), shown: { [id]: shown } })
    await idle()
    // Two pictures billed at ¥0.6, or all three with the first step or both to come: ¥1 of steps each time.
    expect(totals).toEqual(['2.45', '3.05', '3.05'])
  })

  /** A session opened after a restart that kept picture `id`'s run of a priced model queued, not started, `as` it says. */
  async function heldAfterRestart(accountNeeded = false, as: Partial<KeptRun> = {}, using = backends, steps: Step[] = []) {
    const opened = await open()
    const id = opened.create({ ...params({ model: 'cloud', count: 1 }), steps })
    await opened.session.close(true)
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({
      job: { node: id, recipe: params({ model: 'cloud', count: 1 }).recipe!, inputs: [] },
      results: [],
      index: 0,
      ...as,
    })
    const sent: string[] = []
    const runner = using.runner(() => null)
    const counting: SessionBackends = {
      ...using,
      runner: () => ({ ...runner, generate: (job, hooks) => (sent.push(job.node), runner.generate(job, hooks)) }),
    }
    const next = await open(APP_NODE_TYPES, counting, accountNeeded)
    next.session.resume()
    return { ...next, id, sent, counting }
  }

  it.each([1, 2])('holds an unsent run across %i restart(s) until the person lets it go', async (starts) => {
    const first = await heldAfterRestart()
    const { id, sent, counting } = first
    if (starts === 2) await first.session.close(true)
    const { session, idle, runs } = starts === 1 ? first : await open(APP_NODE_TYPES, counting)
    if (starts === 2) session.resume()
    const before = {
      sent: [...sent],
      runs: runs().map((r) => [r.node, r.state, r.state === 'queued' && !!r.paused]),
      spent: session.ledger.total(),
    }
    session.continueRuns([id], undefined)
    await idle()
    expect({ before, sent, made: readImage(session.bus.document.nodes[id])?.results.length }).toEqual({
      before: { sent: [], runs: [[id, 'queued', true]], spent: [] },
      sent: [id],
      made: 1,
    })
  })

  it.each([
    ['without a destination', undefined],
    ['with only a destination', ACME],
  ] as const)('does not reorder a paid job missing its state %s, even when the plugin returns', async (_, to) => {
    const first = await open()
    const recipe = params({ model: 'cloud', count: 1 }).recipe!
    const node = first.create({ ...params(), recipe })
    await first.session.close(true)
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    const job = { node, recipe, inputs: [] }
    await kept.keepPaid({ id: 'r', status: 'sent', at: 1, title: '生成', node, to, of: { kind: 'generate', job, index: 0 } })
    await kept.set({ job, results: [], index: 0, sent: true })
    const generate = vi.fn(backends.runner(() => null).generate)
    const { session, idle, runs } = await open(APP_NODE_TYPES, {
      ...backends,
      runner: () => ({ generate }),
      platforms: { ...backends.platforms, holds: () => true, platformOf: () => ACME },
    })
    session.resume()
    session.pluginsChanged()
    await idle()
    expect(generate).not.toHaveBeenCalled()
    expect(runs()).toMatchObject([{ node, state: 'failed', interrupted: true, request: 'r', message: '已中断：平台可能已经计费' }])
    expect(session.openRequests(OWNER)).toMatchObject([{ id: 'r', status: 'unknown' }])
    expect(readImage(session.bus.document.nodes[node])?.results).toEqual([])
    expect(session.ledger.total()).toEqual([])
  })

  it('has the activity say a run held after a restart waits, and that it ended once the person lets it go', async () => {
    await mkdir(join(dir, 'agent'), { recursive: true })
    const began = { id: 'c1/id1', at: 1, kind: 'run', actor: 'external:a', title: '生成', targets: [{ id: 'id1', name: '灯塔' }] }
    await writeFile(join(dir, 'agent', 'activity.jsonl'), `${JSON.stringify(began)}\n`)
    const { session, id, idle } = await heldAfterRestart(false, { origin: { actor: 'external:a', call: 'c1' } })
    const outcome = () => session.activityFor(OWNER, { limit: 9 }).entries.find((e) => e.kind === 'run')?.outcome
    expect(outcome()).toBe('paused')
    session.continueRuns([id], undefined)
    await idle()
    expect(outcome()).toBe('done')
  })

  it.each<[string, number, Step[], object[], number]>([
    ['its other pictures wait', 3, [], [{ kind: 'generate', partial: { made: 1, of: 3 } }], 0],
    ['its edit step, which an engine draws, waits', 1, step('test.steps:draw'), [{ kind: 'steps' }], 0],
    ['its edit step, which calls no engine, runs', 1, step(FREE), [], 1],
    [
      'its edit step that calls no engine runs, and the one after it, which an engine draws, waits',
      1,
      [FREE, 'test.steps:draw'].flatMap((kind, i) => step(kind).map((one) => ({ ...one, id: `s${i}` }))),
      [{ kind: 'steps' }],
      1,
    ],
  ])('fetches what an engine of this computer was making as the app was killed, and then %s', async (_, count, steps, held, edited) => {
    // The engine is there again by the time the person lets the rest go.
    const engine: SessionBackends = {
      ...backends,
      steps: {
        ...stepsOf(),
        check: async (job) =>
          job.steps.map((s) => ({ id: s.id, costs: [], ...(s.kind === FREE ? {} : { runs: [{ model: 'Qwen', backend: 'MOSS' }] }) })),
      },
    }
    const opened = await open(APP_NODE_TYPES, engine)
    const id = opened.create({ ...params({ count }), steps })
    await opened.session.close(true)
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    const job = { node: id, recipe: params({ count }).recipe!, inputs: [] }
    await kept.set({ job, results: [], index: 0, sent: true, state: { prompt: 'p1' } })
    const { session, idle, runs } = await open(APP_NODE_TYPES, engine)
    const made = () => readImage(session.bus.document.nodes[id])!.results.length
    session.resume()
    await vi.waitUntil(() => runs().every((r) => r.state === 'queued') && made() === 1)
    expect(runs()).toMatchObject(held.map((h) => ({ node: id, state: 'queued', paused: true, ...h })))
    expect([made(), edits.length]).toEqual([1, edited])
    session.continueRuns([id], undefined)
    await idle()
    expect([made(), edits.length]).toEqual([count, steps.length])
  })

  it('weighs a held run again as it is sent, when who let it go may spend only so much', async () => {
    const { session, id, sent, idle, runs } = await heldAfterRestart()
    const weigh = vi.fn<WeighMore['weigh']>().mockRejectedValue(new Error('超出额度'))
    session.continueRuns([id], undefined, new Map(), { whole: true, weigh })
    await idle()
    expect(weigh.mock.calls.map(([node, , past]) => [node, past.cost])).toEqual([[id, [yuan(0.25)]]])
    expect([sent, runs()]).toEqual([[], [expect.objectContaining({ state: 'failed', message: '超出额度' })]])
  })

  it('weighs a held run only once the platform it goes to is there, which its price shows with then', async () => {
    let starts = true
    const using: SessionBackends = {
      ...backends,
      starting: () => starts,
      listed: (job) => ({ ...listed(job, yuan(0.25)), ...(starts ? { prices: [] } : {}) }),
      platforms: { ...backends.platforms, platformOf: () => (starts ? undefined : null) },
    }
    const { session, runs, id, sent } = await heldAfterRestart(false, undefined, using)
    const spend = new SpendGate({
      session: () => session,
      budget: () => yuan(0.2),
      ask: async () => ({ action: 'decline' }),
      warn: () => {},
    })
    const go = (prices = {}) => spend.run({ actor: 'user', kind: 'held', nodes: [id], prices })
    await expect(go()).rejects.toThrow('引擎正在启动：稍后再继续')
    starts = false
    session.pluginsChanged()
    await vi.waitUntil(() => runs().some((r) => r.state === 'queued' && r.cost?.amount === 0.25))
    await expect(go({ [id]: { cost: yuan(0.25) } })).rejects.toThrow('未继续：没有同意这笔花费')
    expect(sent).toEqual([])
  })

  it.each<[string, boolean, number, object]>([
    ['goes on at the price its 继续 shows', true, 0.25, { made: 1, failed: [] }],
    ['stops where that rose since', true, 0.4, { made: 0, failed: ['重试约 ¥0.40。运行前显示的是 ¥0.25'] }],
    ['stops where that shows none yet', false, 0.25, { made: 0, failed: ['重试约 ¥0.25。运行前未显示价格'] }],
  ])('a run held after a restart that was started at no price, as by an agent, %s', async (_, isShown, now, expected) => {
    const { session, id, idle, runs } = await heldAfterRestart()
    const asks = () => runs().flatMap((r) => (r.state === 'queued' && r.asks?.price ? [r.asks.price] : []))
    await vi.waitUntil(() => asks().length)
    const [shown] = asks()
    price = now
    const spend = new SpendGate({ session: () => session, budget: () => null, ask: () => expect.fail('asked'), warn: () => {} })
    await spend.run({ actor: 'user', kind: 'held', nodes: [id], ...(isShown && shown ? { prices: { [id]: shown } } : {}) })
    await idle()
    const failed = runs().flatMap((r) => (r.state === 'failed' ? [r.message] : []))
    expect({ made: readImage(session.bus.document.nodes[id])!.results.length, failed }).toEqual(expected)
  })

  it('a run held after a restart whose price nobody knows, as one an agent started, says so on its 继续, which goes on at that', async () => {
    const { generate } = backends.runner(() => null)
    const check = async () => ({ ok: true })
    const { session, id, idle, runs } = await heldAfterRestart(false, undefined, {
      ...backends,
      check,
      unpriced: () => ({ ...OPEN, task: 'generate' }),
      runner: () => ({ generate: (job, hooks) => generate(job, { ...hooks, agreed: async (i) => hooks.agreed?.(i, check) }) }),
    })
    await vi.waitUntil(() => runs().some((r) => r.state === 'queued' && r.unpriced))
    const prices = Object.fromEntries(runs().flatMap((r) => (r.state === 'queued' && r.asks?.price ? [[r.node, r.asks.price]] : [])))
    session.continueRuns([id], undefined, undefined, undefined, { prices })
    await idle()
    expect({ made: readImage(session.bus.document.nodes[id])!.results.length, left: runs() }).toEqual({ made: 1, left: [] })
  })

  it('asks again what a held run costs while that could not be checked, less often each time, until it is known', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const check = vi.fn(backends.check).mockRejectedValue(new Error('fetch failed'))
    const { runs } = await heldAfterRestart(false, undefined, { ...backends, check })
    const asked: [number, (number | undefined)[]][] = []
    const after = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms)
      asked.push([check.mock.calls.length, runs().map((r) => (r.state === 'queued' ? r.cost?.amount : undefined))])
    }
    for (const ms of [0, 400, 800, 800]) await after(ms)
    check.mockImplementation(backends.check)
    for (const ms of [800, 60_000]) await after(ms)
    expect(asked).toEqual([
      [1, [undefined]],
      [2, [undefined]],
      [3, [undefined]],
      [3, [undefined]],
      [4, [0.25]],
      [4, [0.25]],
    ])
  })

  /** A held run, kept `as` it says, whose edit step for `cost` is checked in vain the first time, for `cause`, and what its 继续 says. */
  async function heldWithStep(cause: 'fault' | 'starting', as: Partial<KeptRun>, cost = [yuan(0.5)]) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const check = vi.fn(async (job: StepJob): Promise<StepCheck[]> => job.steps.map(({ id }) => ({ id, costs: cost })))
    check.mockImplementationOnce(async (job) => job.steps.map(({ id }) => ({ id, costs: [], blocker: 'not there', cause })))
    const using = { ...backends, steps: { ...stepsOf(), check } }
    const { session, runs } = await heldAfterRestart(false, as, using, step('test.steps:draw'))
    await vi.advanceTimersByTimeAsync(0)
    return { session, says: () => runs().flatMap((r) => (r.state === 'queued' ? [[r.cost?.amount, !!r.unpriced]] : [])) }
  }
  type Says = [cost: number | undefined, unknown: boolean]
  const startedAt = (told: ShownPrice | null, cost: Cost[]): Partial<KeptRun> => ({
    told,
    named: { tasks: {}, shown: Object.fromEntries(step(PAID).map(({ id }) => [id, { places: {}, cost }])) },
  })

  it.each<[string, 'fault' | 'starting', Partial<KeptRun>, Says, Says]>([
    ['no price for one an agent started, as its step failed', 'fault', {}, [undefined, false], [0.75, false]],
    ['no price for one an agent started, as its step still starts', 'starting', {}, [undefined, false], [0.75, false]],
    ['what is known for one started at a price', 'fault', startedAt({ cost: yuan(0.25) }, [yuan(0.5)]), [0.25, true], [0.75, false]],
    ['nothing for one started as free', 'fault', startedAt(null, []), [undefined, false], [undefined, false]],
  ])('asks again what a held run costs while its edit step could not be checked, and says %s', async (_, cause, as, first, then) => {
    const { says } = await heldWithStep(cause, as, as.told === null ? [] : undefined)
    const before = says()
    await vi.advanceTimersByTimeAsync(400)
    expect({ before, after: says() }).toEqual({ before: [first], after: [then] })
  })

  it('names no price on a held run an agent started while a platform still starts, which could change it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let starts = true
    const { session, runs } = await heldAfterRestart(false, undefined, { ...backends, starting: () => starts })
    const costs = () => runs().map((r) => (r.state === 'queued' ? r.cost?.amount : undefined))
    await vi.advanceTimersByTimeAsync(0)
    const before = costs()
    starts = false
    session.pluginsChanged()
    await vi.advanceTimersByTimeAsync(0)
    expect({ before, after: costs() }).toEqual({ before: [undefined], after: [0.25] })
  })

  it('asks what a held run costs at once when the plugin of its edit step comes later than the platform', async () => {
    const { session, says } = await heldWithStep('starting', {})
    const before = says()
    session.pluginsChanged()
    await vi.advanceTimersByTimeAsync(0)
    expect({ before, after: says() }).toEqual({ before: [[undefined, false]], after: [[0.75, false]] })
  })

  it('on a server, lets a held run go only for the person who started it, as it spends their money', async () => {
    const { session, id, sent, idle } = await heldAfterRestart(true, { origin: { actor: 'user:b', account: 'b' } })
    session.continueRuns([id], 'a')
    const other = [...sent]
    session.continueRuns([id], 'b')
    await idle()
    expect({ other, own: sent }).toEqual({ other: [], own: [id] })
  })

  it('counts a run on an engine of this computer as ended by quitting, for nothing, and none that waits its turn', async () => {
    const generate = (_: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))))
    const { session, create } = await open(APP_NODE_TYPES, { ...backends, runner: () => ({ generate }) })
    session.generate([create(params({ count: 1 })), create(params({ count: 1 }))])
    expect(session.endedByQuitting()).toEqual({ runs: 1, billed: false })
    await session.close()
  })

  it('names the platform of a held run once its plugin is there, though an edit step may need the GPU, and still as it stops', async () => {
    let there = false
    const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
    const using: SessionBackends = { ...backends, laneOf: () => (there ? cloud : LOCAL_LANE) }
    const { session } = await heldAfterRestart(false, {}, using, step('test.steps:draw'))
    const lanes = [false, true, false].map((now) => {
      there = now
      session.pluginsChanged()
      const [run] = session.runs.states()
      return run?.state === 'queued' ? run.lane?.id : null
    })
    expect(lanes).toEqual([undefined, cloud.id, cloud.id])
  })

  it('says of a run cut off that the platform may have charged when the person was told a price for it', async () => {
    const { runs } = await heldAfterRestart(false, { sent: true, told: { cost: { amount: 0.25, currency: 'CNY' } } })
    expect(runs()).toMatchObject([{ state: 'failed', interrupted: true, message: '已中断：平台可能已经计费' }])
  })

  it('shows a run the app was closed on as interrupted, not failed, and still after the next restart', async () => {
    const opened = await open()
    const id = opened.create(params())
    await opened.session.close(true)
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({ job: { node: id, recipe: params().recipe!, inputs: [] }, results: [], index: 0, sent: true })
    const interrupted = { node: id, state: 'failed', kind: 'generate', message: '已中断：应用关闭时还在生成', interrupted: true }
    const first = await open()
    first.session.resume()
    expect(first.runs()).toEqual([interrupted])
    await first.session.close(true)
    const { session, runs } = await open()
    session.resume()
    expect(runs()).toEqual([interrupted])
  })

  it('keeps every run held after a restart on disk, beside one it shows as interrupted, so the next start holds them too', async () => {
    const opened = await open()
    const [sent, first, second] = [opened.create(params()), opened.create(params()), opened.create(params())]
    await opened.session.close(true)
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    const job = (node: string) => ({ node, recipe: params().recipe!, inputs: [] })
    await kept.set({ job: job(sent), results: [], index: 0, sent: true })
    await kept.set({ job: job(first), results: [], index: 0 })
    await kept.set({ job: job(second), results: [], index: 0 })
    const restarted = await open()
    restarted.session.resume()
    // The kernel stops without closing the session, as when the shell dies, so what is on disk is all the next start has.
    await restarted.session.flush()
    const { session, runs } = await open()
    session.resume()
    expect(runs().map((r) => [r.node, r.state, r.state === 'queued' ? !!r.paused : r.state === 'failed' && !!r.interrupted])).toEqual([
      [first, 'queued', true],
      [second, 'queued', true],
      [sent, 'failed', true],
    ])
  })

  it('tells the pages what was spent outside runs each time a call to a model or a tool records a cost', async () => {
    const { session, llm } = await open()
    await session.ledger.add(llmCall(0.01))
    await session.ledger.add({ ...llmCall(0.02), kind: 'tool', title: '试用平台' })
    await session.ledger.add({ ...llmCall(0), kind: 'tool', title: '查看', cost: [] })
    expect(llm).toEqual([[usd(0.01)], [usd(0.03)]])
  })

  it('tells the pages that what the project spent changed each time the ledger records a cost, a run’s too', async () => {
    const { session, spent } = await open()
    await session.ledger.add({ ...llmCall(0.2), actor: 'user', kind: 'run', title: '生成' })
    await session.ledger.add({ ...llmCall(0), kind: 'tool', title: '查看', cost: [] })
    expect(spent.count).toBe(1)
  })

  /** Makes the ledger one an older app wrote, which had no 「此前的花费」: the session that made the pictures wrote it. */
  const olderLedger = async () => {
    const file = join(dir, 'agent', 'ledger.jsonl')
    const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => !line.includes('此前的花费'))
    await writeFile(file, lines.join('\n'))
  }
  it('writes down once, on open, what the pictures of a project from before every run was in the ledger recorded', async () => {
    const first = await open()
    const result = {
      asset: `${'0'.repeat(64)}.png`,
      width: 96,
      height: 64,
      made: { recipe: params().recipe!, inputs: [], seed: 7, cost: yuan(0.3) },
    }
    first.create({ ...params(), results: [result, result] })
    await first.session.ledger.add(llmCall(0.01))
    await first.session.flush()
    await olderLedger()
    const before = (await open()).session
    await before.flush()
    const { session } = await open()
    expect(session.ledger.runs()).toEqual([
      expect.objectContaining({ actor: 'user', title: '此前的花费', cost: projectCost(session.bus.document) }),
    ])
  })

  const generation = (actor: LedgerEntry['actor'], cost: number): LedgerEntry => ({
    at: 1,
    actor,
    kind: 'run',
    title: '生成',
    cost: [yuan(cost)],
    estimated: false,
  })
  it.each([
    ['carries over only what no run in the ledger has, when an agent made some of them', generation('agent:a', 0.25), [[yuan(0.25)]]],
    ['carries over nothing when the ledger has a run of the person', generation('user', 0.5), []],
  ])('%s', async (_name, run, carried) => {
    const first = await open()
    // Two assets, as `projectCost` counts each asset once.
    const result = (digit: string, cost: number) => ({
      asset: `${digit.repeat(64)}.png`,
      width: 96,
      height: 64,
      made: { recipe: params().recipe!, inputs: [], seed: 7, cost: yuan(cost) },
    })
    first.create({ ...params(), results: [result('0', 0.25), result('1', 0.25)] })
    await first.session.ledger.add(run)
    await first.session.ledger.add(llmCall(0.01))
    await first.session.flush()
    await olderLedger()
    const { session } = await open()
    expect(
      session.ledger
        .runs()
        .filter((e) => e.title === '此前的花费')
        .map((e) => e.cost),
    ).toEqual(carried)
    expect(session.ledger.total()).toEqual(sumCosts([...projectCost(session.bus.document), usd(0.01)]))
  })

  it('carries nothing over when a priced picture is pasted into a project that had spent nothing', async () => {
    const first = await open()
    const made = { recipe: params().recipe!, inputs: [], seed: 7, cost: yuan(0.3) }
    // Twice, so a second priced picture is seen not to write the entry again. Each holds its own asset, as `projectCost`
    // counts an asset once.
    for (const key of ['a', 'b']) {
      const pasted = first.session.execute(
        {
          command: 'canvas.paste',
          args: {
            nodes: [
              {
                key,
                type: IMAGE,
                position: { x: 0, y: 0 },
                params: { ...params(), results: [{ asset: `${key.repeat(64)}.png`, width: 96, height: 64, made }] },
              },
            ],
            edges: [],
          },
        },
        undefined,
      )
      if (!pasted.ok) throw new Error(pasted.message)
    }
    await first.session.flush()
    const { session } = await open()
    expect(projectCost(session.bus.document)).toEqual([yuan(0.6)])
    expect(session.ledger.total()).toEqual([])
    expect(session.ledger.runs()).toEqual([expect.objectContaining({ title: '此前的花费', cost: [] })])
  })

  it('has a flush wait for the ledger to be written', async () => {
    const { session } = await open()
    void session.ledger.add(llmCall(0.01))
    await session.flush()
    expect((await readFile(join(dir, 'agent', 'ledger.jsonl'), 'utf8')).split('\n')).toHaveLength(2)
  })

  it('counts a file only a run kept from before a restart has made as used', async () => {
    const [made, loose] = [1, 2].map((n) => Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n))
    const asset = `${createHash('sha256').update(made!).digest('hex')}.png`
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({ job: { node: 'gone', recipe: params().recipe!, inputs: [] }, results: [{ asset, width: 96, height: 64 }], index: 1 })
    const { session } = await open()
    await session.project.putAsset(made!)
    const unused = await session.project.putAsset(loose!)
    expect((await session.unusedFiles([])).map((f) => f.name)).toEqual([unused])
  })

  it('tells no page the progress it held back once the session is closed, as the pages show another project by then', async () => {
    let progress: ((p: { fraction: number }) => void) | undefined
    const { session, create, reported } = await open(APP_NODE_TYPES, {
      ...backends,
      // A run that reports progress and then goes on until it is cancelled.
      runner: () => ({
        ...backends.runner(() => null),
        generate: (_job, hooks) => {
          progress = hooks.progress
          return new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new Error('cancelled'))))
        },
      }),
    })
    session.generate([create(params())])
    await vi.waitUntil(() => progress)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    progress?.({ fraction: 0.5 })
    const before = reported.length
    const closed = session.close(true)
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    expect(reported).toHaveLength(before)
    await closed
  })

  it('cancels the runs one person started, running or queued, and keeps another’s', async () => {
    const { session, create, idle } = await open()
    const [a1, a2, b] = [create(params()), create(params()), create(params())]
    session.generate([a1, a2], { actor: 'user:a', account: 'a' })
    session.generate([b], { actor: 'user:b', account: 'b' })
    session.cancelAccount('a')
    await idle()
    // The one under way had made the first of its two.
    expect([a1, a2, b].map((node) => readImage(session.bus.document.nodes[node])?.results.length)).toEqual([1, 0, 2])
  })

  it('tells the backends a job’s models were used once for each request whose results it kept, and not for a failed one', async () => {
    const used: string[] = []
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, used: (job) => void used.push(job.node) })
    const id = create(params())
    const failing = create(params({ width: 4096, height: 4096 }))
    session.generate([id, failing])
    await idle()
    expect(used).toEqual([id, id])
  })

  it('records on each result when it was stored, how long its request took and what made it', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    vi.setSystemTime(10_000)
    const provenance = {
      app: '0.1.0',
      backend: { id: 'moss', plugin: 'picreation.moss', version: '1.2.0' },
      models: [{ kind: 'model' as const, id: 'moss-image-sft', name: 'MOSS-Image', sha256: 'ab'.repeat(32) }],
    }
    const made = vi.fn(() => provenance)
    const runner = backends.runner(() => null)
    // The first request takes 600 ms from the start, during which the wall clock steps back 5 s; the second takes 400 ms.
    const steps = [
      { ms: 600, at: 5600 },
      { ms: 400, at: 6000 },
    ]
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      runner: () => ({
        ...runner,
        generate: (job, hooks) =>
          runner.generate(job, {
            ...hooks,
            made: (index, m) => {
              vi.advanceTimersByTime(steps[index]!.ms)
              vi.setSystemTime(steps[index]!.at)
              return hooks.made(index, m)
            },
          }),
      }),
      provenance: made,
    })
    const id = create(params())
    session.generate([id])
    await idle()
    const results = readImage(session.bus.document.nodes[id])?.results ?? []
    expect(results.map((r) => [r.made?.at, r.made?.ms, r.made?.provenance])).toEqual([
      [5600, 600, provenance],
      [6000, 400, provenance],
    ])
    expect(made).toHaveBeenCalledWith(expect.objectContaining({ node: id, recipe: params().recipe }), undefined)
  })

  it('stores a picture a run made as its file with the recipe written in, named by those bytes', async () => {
    const asked: string[] = []
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      embed: async (file, mime, meta) => {
        asked.push(`${mime} ${meta.name} ${meta.seed}`)
        await appendFile(file, `+${meta.seed}`)
      },
    })
    const id = create(params())
    session.generate([id])
    await idle()
    const stored = await Promise.all(
      (readImage(session.bus.document.nodes[id])?.results ?? []).map(async ({ asset }) => {
        const bytes = await readFile(session.project.assetPath(asset) ?? '')
        return [bytes.toString('latin1').slice(-2), asset === `${createHash('sha256').update(bytes).digest('hex')}.png`]
      }),
    )
    expect(stored).toEqual([
      ['+7', true],
      ['+8', true],
    ])
    expect(asked).toEqual(['image/png 灯塔 7', 'image/png 灯塔 8'])
  })

  describe('the AI label', async () => {
    const FAL = { app: '0.1.0', backend: { id: 'fal', plugin: 'picreation.fal', version: '1.0.0' }, models: [] }
    const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    /** Every model on backend `fal`, which is a platform's or, not `cloud`, an engine on this computer. */
    const onFal = (cloud: boolean): SessionBackends => ({
      ...backends,
      provenance: () => FAL,
      offering: () => ({ models: [], backends: [{ id: 'fal', offers, cloud }] }),
    })
    const producerOf = (label?: string) => label && (JSON.parse(label) as { ContentProducer: string }).ContentProducer
    const fileOf = async (session: Session, asset = '') => producerOf((await fileSays(session.project.assetPath(asset)!)).label)
    const size = { width: 96, height: 64 }

    it.each([
      ['the plugin of the platform that made it', true, 'picreation.fal'],
      ['the app when no platform did', false, 'PiCreation'],
    ])('names %s, in a video and in its poster', async (_, cloud, producer) => {
      const { session, create, idle } = await open(APP_NODE_TYPES, {
        ...onFal(cloud),
        runner: () => ({
          generate: async (_job, hooks) => {
            const [file, poster] = [join(dir, 'made.mp4'), join(dir, 'made.png')]
            await writeFile(file, '\0\0\0\x0cftypisom\0\0\0\x08moov')
            await writeFile(poster, picture())
            await hooks.made(0, { outputs: [{ kind: 'video', file, mime: 'video/mp4', ...size, duration: 5, fps: 24, poster }] })
          },
        }),
      })
      const id = create(params({ output: 'video', count: 1 }))
      session.generate([id])
      await idle()
      const [made] = readImage(session.bus.document.nodes[id])!.results
      expect([await fileOf(session, made?.asset), await fileOf(session, made?.poster)]).toEqual([producer, producer])
    })

    const edit = { id: 'a', on: true, kind: FREE, version: 1 }
    const by = (producer: string) => labelledPicture(picture(), aiLabel(producer, '7'))
    const elsewhere = Buffer.concat([picture(), Buffer.from('digitalsourcetype/trainedAlgorithmicMedia')])
    it.each<[string, { read: Uint8Array; laidOver?: Uint8Array | string; producer?: string }, string | undefined]>([
      ['no label when nothing it read or did is a model’s', { read: picture() }, undefined],
      ['no label when only what it read says that a model, elsewhere, made it', { read: elsewhere }, undefined],
      ['the label of who drew in it', { read: picture(), producer: 'picreation.fal' }, 'picreation.fal'],
      ['the label its input has, whoever drew in it since', { read: await by('other'), producer: 'picreation.fal' }, 'other'],
      ['the label of a picture its settings lay over it', { read: picture(), laidOver: await by('other') }, 'other'],
      [
        'the label of who drew in it, though a file its settings name is gone',
        { read: picture(), laidOver: `${'f'.repeat(64)}.png`, producer: 'picreation.fal' },
        'picreation.fal',
      ],
    ])('gives what an edit step makes %s', async (_, { read, laidOver, producer }, named) => {
      const steps = stepsOf(async (s, input) => ({ ...(await makeOne(s, input)), ...(producer ? { producer } : {}) }))
      const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
      const over = typeof laidOver === 'object' ? await session.project.putAsset(laidOver) : laidOver
      const settings: Step['settings'] = over ? { over } : {}
      const asset = await session.project.putAsset(read)
      const id = create({ ...params(), recipe: null, results: [{ asset, ...size }], steps: [{ ...edit, settings }] })
      session.runSteps(id)
      await idle()
      expect(await fileOf(session, readImage(session.bus.document.nodes[id])?.outputs['a']?.asset)).toBe(named)
    })

    it('is told by the project for a video whose signed credentials leave no place for one, by who drew in it', async () => {
      const file = join(dir, 'signed.mp4')
      const c2pa = Buffer.from('d8fec3d61b0e483c92975828877ec481', 'hex')
      await writeFile(file, Buffer.concat([Buffer.from('\0\0\0\x0cftypisom\0\0\0\x08moov\0\0\0\x18uuid'), c2pa]))
      const outputs: StepMade['outputs'] = [{ path: file, kind: 'video', ...size, duration: 1 }]
      const steps = stepsOf(async () => ({ made: { outputs }, spent: [], producer: 'picreation.fal' }))
      const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps })
      const asset = await session.project.putAsset(picture())
      const id = create({ ...params(), recipe: null, results: [{ asset, ...size }], steps: [{ ...edit, settings: {} }] })
      session.runSteps(id)
      await idle()
      const drawn = readImage(session.bus.document.nodes[id])!.outputs['a']!.asset
      expect([await fileOf(session, drawn), producerOf(await session.labelOf([drawn]))]).toEqual([undefined, 'picreation.fal'])
    })

    const settings = { recipe: params().recipe, inputs: [], seed: 7 }
    const [CUT_OUT, ADJUST] = ['picreation.step-background:remove-background', 'picreation.steps-basic:adjust']
    const [UPSCALE, INSTRUCT] = ['picreation.steps-basic:upscale', 'picreation.step-instruct:instruct']
    const RECOLOR = 'picreation.steps-basic:recolor'
    it.each<[string, { made?: object; kind: string; strength?: number }, string | undefined]>([
      ['a cut-out of what a platform made', { made: { ...settings, provenance: FAL }, kind: CUT_OUT }, 'picreation.fal'],
      ['a cut-out of a photo', { kind: CUT_OUT }, undefined],
      ['a crop of a photo brought in with its settings', { made: settings, kind: ADJUST }, undefined],
      ['a photo changed by words, with no seed told', { kind: INSTRUCT }, 'PiCreation'],
      ['a photo enlarged with new detail', { kind: UPSCALE, strength: 0.3 }, 'PiCreation'],
      ['a photo only enlarged', { kind: UPSCALE, strength: 0 }, undefined],
      ['a photo cropped as format 6 crops, saved for an older app since', { kind: 'picreation.steps-basic:crop' }, undefined],
      ['a recoloured photo saved for an older app', { kind: RECOLOR }, undefined],
      ['a recoloured platform result', { made: { ...settings, provenance: FAL }, kind: RECOLOR }, 'picreation.fal'],
    ])('is told by a project of format 5, whose files have none: %s', async (_, { made, kind, strength }, producer) => {
      const [read, drawn] = [`${'a'.repeat(64)}.png`, `${'b'.repeat(64)}.png`]
      const step = { kind, version: 1, settings: strength === undefined ? {} : { strength } }
      const output = { asset: drawn, ...size, made: { input: read, step } }
      const card = { ...params(), results: [{ asset: read, ...size, ...(made && { made }) }], outputs: { a: output } }
      const document = { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params: card } }, edges: {} }
      await writeFile(join(dir, 'project.json'), JSON.stringify({ version: 5, app: '0.1.1', name: 'p', document }))
      const { session } = await open(APP_NODE_TYPES, onFal(true))
      expect(producerOf(await session.labelOf([drawn]))).toBe(producer)
    })

    it.each<[string, Record<'used' | 'older', object>, string | undefined]>([
      ['made by a model though the one in use was not', { used: {}, older: { producer: 'picreation.fal' } }, 'picreation.fal'],
      ['made by none though the one in use was', { used: { producer: 'picreation.fal' }, older: {} }, undefined],
    ])('is that of an older result of a step by itself: %s', async (_, by, producer) => {
      const { session, create } = await open()
      const [read, older] = [`${'a'.repeat(64)}.png`, `${'b'.repeat(64)}.png`]
      const step = { kind: INSTRUCT, version: 1, settings: {} }
      const result = (asset: string, at: number, who: object) => ({ asset, ...size, made: { input: read, step, at, ...who } })
      const used = result(`${'c'.repeat(64)}.png`, 2, by.used)
      const output = { ...used, variants: [used, result(older, 1, by.older)] }
      create({ ...params(), recipe: null, results: [{ asset: read, ...size }], outputs: { a: output } })
      expect(producerOf(await session.labelOf([older]))).toBe(producer)
    })
  })

  it('writes into a picture’s file each model by its hash or its file’s name, never by its path', async () => {
    const written: string[] = []
    const model = '/home/zoe7/models/juggernaut-xl.safetensors'
    const sha256 = 'c'.repeat(64)
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      provenance: () => ({
        app: '1.0.0',
        backend: { id: 'diffusers', plugin: 'picreation.backend-diffusers', version: '1.0.0' },
        models: [{ kind: 'model', id: model, name: 'Juggernaut XL', sha256 }],
      }),
      embed: async (_file, _mime, meta) => void written.push(JSON.stringify(meta)),
    })
    const id = create(params({ model, loras: [{ id: 'path:/home/zoe7/loras/ink.safetensors', strength: 1 }] }))
    session.generate([id])
    await idle()
    expect(written).toHaveLength(2)
    for (const meta of written) {
      expect(meta).not.toMatch(/zoe7/)
      expect(meta).toContain(`sha256:${sha256}`)
      expect(meta).toContain('"name":"ink"')
    }
  })

  it('reports a run the backend refuses as failed with its reason', async () => {
    const { session, create, idle, runs } = await open()
    const id = create(params({ width: 4096, height: 4096 }))
    session.generate([id])
    await idle()
    expect(runs()).toEqual([{ node: id, state: 'failed', kind: 'generate', message: expect.stringContaining('显存不足') }])
    expect(readImage(session.bus.document.nodes[id])?.results).toEqual([])
  })

  /** A session whose run of a new picture failed, closed as the app quits, and the next one opened from disk. */
  async function restartedAfterFailure() {
    const first = await open()
    const id = first.create(params({ width: 4096, height: 4096 }))
    first.session.generate([id])
    await first.idle()
    await first.session.close(true)
    const next = await open()
    next.session.resume()
    return { ...next, id }
  }

  it('still lists a failed run with its reason after a restart', async () => {
    const { runs, id } = await restartedAfterFailure()
    expect(runs()).toEqual([{ node: id, state: 'failed', kind: 'generate', message: expect.stringContaining('显存不足') }])
  })

  it('forgets a failed run kept from before a restart once its recipe changes', async () => {
    const { session, runs, id } = await restartedAfterFailure()
    session.execute({ command: 'node.setParams', args: { id, params: { recipe: { ...params().recipe!, width: 1024 } } } }, undefined)
    expect(runs()).toEqual([])
  })

  describe('on a server', () => {
    const ann = { actor: 'user:ann', account: 'ann', accountName: 'Ann' } as const
    const bob = { actor: 'user:bob', account: 'bob', accountName: 'Bob' } as const

    it('retries the rest of a partial card after restart without paying again for a shot another person filled', async () => {
      const first = await open(APP_NODE_TYPES, risesAfterOne(), true)
      const card = (shotId: string, count = 1) => first.create({ ...params({ model: 'cloud', count }), shotId })
      const [a, b, c, other] = [card('a', 3), card('b'), card('c'), card('b')]
      first.session.generate([a, b, c], ann, { missing: true, prices: { [a]: at(0.75), [b]: at(0.25), [c]: at(0.25) } })
      await first.idle()
      first.session.generate([other], bob, { prices: { [other]: at(0.4) } })
      await first.idle()
      await first.session.close(true)

      const { session, runs, idle } = await open(APP_NODE_TYPES, backends, true)
      session.resume()
      const spend = new SpendGate({
        session: () => session,
        accountNeeded: true,
        budget: () => yuan(100),
        ask: () => expect.fail('asked'),
        warn: (m) => expect.fail(m),
      })
      const stopped = runs().flatMap((r) => (r.state === 'failed' ? [r] : []))
      expect(stopped.find((r) => r.node === a)?.partial).toEqual({ made: 1, of: 3 })
      for (const { node, retry } of stopped) {
        const { all, cost, missing } = retry!
        const prices = all ?? { [node]: { cost: cost! } }
        const press = () => spend.run({ ...ann, kind: 'generate', nodes: Object.keys(prices), prices, ...(missing && { missing }) })
        await Promise.all([press(), press()])
      }
      await idle()
      expect([a, b, c, other].map((id) => readImage(session.bus.document.nodes[id])!.results.length)).toEqual([3, 0, 1, 1])
      expect([session.ledger.spentBy('ann'), session.ledger.spentBy('bob')]).toEqual([[yuan(0.8)], [yuan(0.2)]])
    })

    it("puts a person's run down to their account, so re-running someone else's picture is the re-runner's spend", async () => {
      const { session, create, idle } = await open(APP_NODE_TYPES, backends, true)
      const id = create(params({ model: 'cloud' }))
      session.generate([id], bob)
      await idle()
      session.generate([id], ann)
      await idle()
      expect([session.ledger.spentBy('ann'), session.ledger.spentBy('bob')]).toEqual([[yuan(0.4)], [yuan(0.4)]])
    })

    it('has a picture say who started its newest run', async () => {
      const { session, create, idle } = await open(APP_NODE_TYPES, backends, true)
      const id = create(params())
      session.generate([id], bob)
      await idle()
      session.generate([id], ann)
      await idle()
      expect(readImage(session.bus.document.nodes[id])?.startedBy).toEqual({ account: 'ann', name: 'Ann' })
    })

    it("keeps each step under its person's account, so a person's undo takes their own, never another's or their agent's while it works", async () => {
      const { session, create } = await open(APP_NODE_TYPES, backends, true)
      const [id, other] = [create(params()), create(params())]
      const set = (change: Partial<ImageParams>, on = id) => ({ command: 'node.setParams', args: { id: on, params: change } })
      session.execute(set({ name: '夜景' }), pageOf('ann', 'ann'))
      session.bus.execute({
        ...set({ size: 300 }),
        actor: 'agent:ann',
        turn: 't1',
        turnLabel: 'Agent：放大',
        ...session.stepAccount('ann'),
      })
      // Another picture: renaming ann's would leave her step nothing to take back, and her undo nothing to name.
      const snow = session.execute(set({ name: '雪景' }, other), pageOf('bob', 'bob'))
      const undone = session.bus.undoByAccount('ann', { actor: ann.actor })
      expect([session.history(ann.actor, ann.account), session.history(bob.actor, bob.account)]).toEqual([
        { undo: undefined, undoRev: undefined, redo: '修改', redoRev: undone.rev },
        { undo: '修改', undoRev: snow.rev, redo: undefined, redoRev: undefined },
      ])
    })

    it("keeps a tool's settings under the person whose page or agent sent them, and takes no other's change to them", async () => {
      const { session, create } = await open(APP_NODE_TYPES, backends, true)
      const id = create({ ...params(), results: [{ asset: `${'0'.repeat(64)}.png`, width: 40, height: 30 }] })
      const draft = (of: string, brightness: number) => ({ id: of, on: false, kind: FREE, version: 1, settings: { brightness } })
      const put = (of: string, brightness: number) => ({ command: 'image.putStep', args: { id, after: null, step: draft(of, brightness) } })
      const change = (of: string, by: string) => ({
        command: 'image.setSteps',
        args: { id, steps: [{ ...draft(of, 9), draft: by }] },
      })
      const drafts = () => readImage(session.bus.document.nodes[id])!.steps.map((s) => [s.id, s.draft, s.settings['brightness']])
      session.execute(put('d', 1), pageOf('ann', 'ann'))
      session.execute(put('e', 2), pageOf('bob', 'bob'))
      session.execute(change('d', 'ann'), pageOf('bob', 'bob'))
      const before = drafts()
      session.bus.execute({ ...put('f', 3), actor: 'agent:ann', ...session.stepAccount('ann') })
      session.execute(change('e', 'bob'), pageOf('bob', 'bob'))
      expect([before, drafts()]).toEqual([
        [
          ['d', 'ann', 1],
          ['e', 'bob', 2],
        ],
        [
          ['e', 'bob', 9],
          ['f', 'ann', 3],
        ],
      ])
    })

    it("takes back a fix a person applied to a picture with that person's undo, and not with another's", async () => {
      const { session, create } = await open(APP_NODE_TYPES, backends, true)
      const id = create(params())
      vi.spyOn(session.runs, 'fix').mockReturnValue({
        kind: 'generate',
        fix: { label: '改小后重试', action: { kind: 'recipe', recipe: { width: 64 } } },
      })
      const unused = () => expect.fail('not used by a recipe fix')
      const { dispatch } = bindCalls(
        runtimesCalls,
        runtimesRoutes({
          envs: { list: () => [], install: unused, cancel: unused, remove: unused, repair: unused, rollback: unused },
          contributions: { get: unused },
          gpuArbiter: { free: unused },
          gpuMonitor: { state: unused },
          current: () => session,
          plugins: { saveSetting: unused },
          spend: { run: async () => ({}) },
          machineModels: { download: unused },
        }),
      )
      await dispatch('applyFix', [id, 0], { principal: pageOf('ann', 'ann'), client: 'page' })
      const undo = (account: string) =>
        undoAsking({ bus: () => session.bus, ask: unused, ...session.stepAccount(account) }, `user:${account}`, undefined)
      expect(await undo('bob')).toMatchObject({ ok: false })
      expect(readImage(session.bus.document.nodes[id])?.recipe?.width).toBe(64)
      expect(await undo('ann')).toMatchObject({ ok: true })
      expect(readImage(session.bus.document.nodes[id])?.recipe?.width).toBe(96)
    })

    it('refuses to start a run that names no account, and queues nothing', async () => {
      const { session, create } = await open(APP_NODE_TYPES, backends, true)
      const id = create(params())
      expect(() => session.generate([id], { actor: 'user:ann' })).toThrow(expect.objectContaining({ code: 'invalid' }))
      expect(session.runs.states()).toEqual([])
    })
  })

  describe('edit steps', () => {
    const step = (id: string, kind = FREE, settings: Step['settings'] = { brightness: 0 }): Step => ({
      id,
      on: true,
      kind,
      version: 1,
      settings,
    })

    describe('saved', () => {
      const TOO_BRIGHT = '步骤设置无效：亮度：太大'
      /**
       * A session whose steps refuse a brightness over 1, with picture `id` holding step `kept`, too bright, saved before
       * its plugin refused that, which must not hold up later edits.
       */
      async function saving() {
        let strict = false
        const settingsProblem = (s: { settings: Record<string, unknown> }) =>
          strict && (s.settings['brightness'] as number) > 1 ? TOO_BRIGHT : null
        const opened = await open(APP_NODE_TYPES, { ...backends, steps: { ...stepsOf(), settingsProblem } })
        const kept = step('kept', FREE, { brightness: 5 })
        const id = opened.create({ ...params(), steps: [kept] })
        strict = true
        return { ...opened, id, kept }
      }

      it.each<[string, (id: string, steps: Step[]) => { command: string; args: unknown }]>([
        ['image.setSteps', (id, steps) => ({ command: 'image.setSteps', args: { id, steps } })],
        ['node.setParams', (id, steps) => ({ command: 'node.setParams', args: { id, params: { steps } } })],
        [
          'canvas.paste',
          (_, steps) => ({
            command: 'canvas.paste',
            args: { nodes: [{ key: 'k', type: IMAGE, position: { x: 0, y: 0 }, params: { ...params(), steps } }], edges: [] },
          }),
        ],
      ])('%s refuses a step whose settings do not fit, saying why', async (_, write) => {
        const { session, id } = await saving()
        const before = session.bus.document
        const outcome = session.execute(write(id, [step('new', FREE, { brightness: 2 })]), undefined)
        expect(outcome).toMatchObject({ ok: false, code: 'invalid_args', message: TOO_BRIGHT })
        expect(session.bus.document).toBe(before)
      })

      it.each<[string, Step['settings'], boolean]>([
        ['settings that fit', { brightness: 0.5 }, true],
        ['settings that do not fit', { brightness: 2 }, false],
      ])('saves a step with %s beside one kept from before as it was', async (_, settings, saved) => {
        const { session, id, kept } = await saving()
        const outcome = session.execute({ command: 'image.setSteps', args: { id, steps: [kept, step('new', FREE, settings)] } }, undefined)
        expect(outcome.ok).toBe(saved)
      })
    })

    /** A made picture with `steps`, of the size `recipe` says, and a function that runs them and waits. */
    async function edited(steps: Step[], recipe: Partial<ImageParams['recipe'] & object> = {}, using = backends) {
      const opened = await open(APP_NODE_TYPES, using)
      const id = opened.create(params({ count: 1, ...recipe }))
      opened.session.generate([id])
      await opened.idle()
      opened.session.execute({ command: 'image.setSteps', args: { id, steps } }, undefined)
      const run = async () => {
        opened.session.runSteps(id)
        await opened.idle()
      }
      const image = () => readImage(opened.session.bus.document.nodes[id])
      return { ...opened, id, run, image }
    }

    describe('queued', () => {
      const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
      const field = { type: 'model', title: '模型', task: 'upscale' }
      /** Steps whose 放大 names its model in a field, `cloud` running at a platform and every other on this machine. */
      const placed: SessionBackends = {
        ...backends,
        steps: {
          ...stepsOf(),
          contribution: () => ({ name: '放大', needs: ['upscale'], settings: { model: field } }) as unknown as EditStepContribution,
        },
        laneOf: (m) => (m === 'cloud' ? cloud : LOCAL_LANE),
      }

      it.each<[string, Step['settings'], string]>([
        ['whose model runs at a cloud platform waits there, not behind a run on this machine', { model: 'cloud' }, 'running'],
        ['that leaves its model to the app waits for this machine’s GPU', { model: '' }, 'queued'],
      ])('a run of edit steps %s', async (_, settings, state) => {
        const { session, id, create, idle } = await edited([step('u', PAID, settings)], {}, placed)
        const busy = create(params({ count: 1 }))
        session.generate([busy])
        session.runSteps(id)
        expect(session.runs.states().map((r) => [r.node, r.state])).toEqual([
          [busy, 'running'],
          [id, state],
        ])
        await idle()
      })

      it.each<[string, string, string]>([
        ['runs at the platform too, waits there, not behind a run on this machine', 'cloud', 'running'],
        ['runs on this machine, waits for this machine’s GPU', 'moss-image-sft', 'queued'],
      ])('a cloud picture whose edit step’s model %s', async (_, model, state) => {
        const { session, id, create, idle } = await edited([step('u', PAID, { model })], { model: 'cloud' }, placed)
        const busy = create(params({ count: 1 }))
        session.generate([busy])
        session.generate([id])
        expect(session.runs.states().map((r) => [r.node, r.state])).toEqual([
          [busy, 'running'],
          [id, state],
        ])
        await idle()
      })

      it.each<[string, (session: Session, id: string) => void]>([
        ['a run of edit steps', (session, id) => session.runSteps(id)],
        ['a picture that goes on to its edit steps', (session, id) => void session.generate([id])],
      ])('%s, queued while one engine here could run the step’s model, runs it there though another is ready by then', async (_, start) => {
        const engines = await RequestFolders.create()
        const real = new Backends(
          () => ({ fields: [], values: {} }),
          () => undefined,
          engines,
        )
        const declared = ['a', 'b'].map((of) => ({ id: of, name: of, plugin: of, version: '1.0.0' }))
        real.attach(declared, { check: async () => ({ ok: true }) } as unknown as BackendCalls)
        const models = [{ id: 'up', name: 'up', tiers: ['high'], capabilities: ['upscale' as const] }]
        const offers = (ready: boolean) => ({ ...nothing(''), ready, local: true as const, models })
        real.catalog('a', offers(true))
        real.catalog('b', offers(false))
        const went = vi.fn()
        const make: MakeStep = (of, input) => {
          went(real.listed({ node: 'n', inputs: [], recipe: { ...params().recipe!, model: 'up' } })?.on)
          return makeOne(of, input)
        }
        const { session, id, create, idle } = await edited(
          [step('u', FREE, { model: 'up' })],
          {},
          {
            ...placed,
            keepPlace: (model, account) => real.keepPlace(model, account),
            steps: { ...placed.steps, run: stepsOf(make).run },
          },
        )
        session.generate([create(params({ count: 1 }))])
        start(session, id)
        real.catalog('b', offers(true))
        await idle()
        await engines.close()
        expect(went.mock.calls).toEqual([['a']])
      })
    })

    it.each([
      ['at the platform the page said, and not for this machine’s GPU', 'fal', true],
      ['for this machine’s GPU when the page said that, though the model is set to run at the platform', 'here', false],
    ])('a run whose steps leave their model to the app waits %s', async (_, backend, there) => {
      const cloud = laneAt({ plugin: 'acme.cloud', cloud: true })
      const placed: SessionBackends = {
        ...backends,
        laneOf: (m, _account, on) => ((on === undefined ? m === 'cloud' : on === 'fal') ? cloud : LOCAL_LANE),
      }
      const { session, id, idle } = await edited([step('u', PAID)], { model: 'cloud' }, placed)
      const card = readImage(session.bus.document.nodes[id])!.recipe!
      const place = { backend, name: backend, model: 'cloud', tier: '', card }
      const shown = { [id]: { u: { places: { upscale: place }, cost: [yuan(0.5)] } } }
      session.generate([id], undefined, { shown })
      expect(session.runs.states().map((r) => r.state !== 'failed' && r.lane?.id)).toEqual([there ? cloud.id : undefined])
      await idle()
    })

    it('the queue says that a price is missing for a run whose edit steps cost another currency than its picture', async () => {
      const steps = { ...stepsOf(), check: async (job: StepJob) => job.steps.map(({ id }) => ({ id, costs: [usd(0.2)] })) }
      const { session, id, idle, reported } = await edited([step('u', PAID)], { model: 'cloud' }, { ...backends, steps })
      reported.length = 0
      session.generate([id])
      await idle()
      const said = reported.flatMap((list) => list.flatMap((r) => (r.state !== 'failed' && r.cost ? [[r.cost.currency, r.unpriced]] : [])))
      expect(new Set(said.map(String))).toEqual(new Set(['CNY,true']))
    })

    it.each<[string, (session: Session, id: string) => void, number[]]>([
      ['making a picture counts its edit steps too, also once the picture is paid for', (s, id) => s.generate([id]), [0.75, 0.7]],
      ['running the edit steps alone counts them', (s, id) => s.runSteps(id), [0.5]],
    ])('what the queue says of a run %s', async (_, start, says) => {
      const { session, id, idle, reported } = await edited([step('u', PAID)], { model: 'cloud' })
      reported.length = 0
      start(session, id)
      await idle()
      const costs = reported.flatMap((list) => list.flatMap((r) => (r.state !== 'failed' && r.cost ? [r.cost.amount] : [])))
      expect(costs.filter((c, i) => c !== costs[i - 1])).toEqual(says)
    })

    it('replaces the steps as one edit that undo takes back', async () => {
      const { session, image } = await edited([step('a')])
      expect(image()?.steps.map((s) => s.id)).toEqual(['a'])
      session.bus.undo({ actor: 'user' })
      expect(image()?.steps).toEqual([])
    })

    it('refuses the second of two pages setting steps from one revision, naming the first, and keeps the first', async () => {
      const { session, id, image } = await edited([])
      const from = session.bus.rev
      const set = (sid: string, person: string) =>
        session.execute({ command: 'image.setSteps', args: { id, steps: [step(sid)] }, baseRev: from }, pageOf(person))
      expect([set('a', 'p1'), set('b', 'p2')]).toMatchObject([{ ok: true }, { ok: false, code: 'stale', by: 'user:p1' }])
      expect(image()?.steps.map((s) => s.id)).toEqual(['a'])
    })

    it("lets a single-user owner's undo take back a plugin's step, whomever it ran for", async () => {
      const { session, id } = await edited([])
      session.bus.execute({
        command: 'image.setSteps',
        args: { id, steps: [step('a')] },
        actor: 'plugin:acme',
        ...session.stepAccount(OWNER),
      })
      expect(session.history('user', OWNER).undo).toBe('添加步骤')
    })

    it('refuses steps that are not steps, as for any picture params', async () => {
      const { session, id } = await edited([])
      const outcome = session.execute({ command: 'image.setSteps', args: { id, steps: [{ id: 'x', on: true, kind: 'blur' }] } }, undefined)
      expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('图片参数无效') })
    })

    it('runs only the steps out of date, each reading the output of the one before', async () => {
      const { session, id, run, image } = await edited([step('a'), step('b')])
      const made = image()?.results[0]?.asset
      await run()
      const a = image()?.outputs['a']?.asset
      expect(edits).toEqual([`a<${made}`, `b<${a}`])
      session.execute({ command: 'image.setSteps', args: { id, steps: [step('a'), step('b', FREE, { brightness: 0.5 })] } }, undefined)
      await run()
      expect(edits.slice(2)).toEqual([`b<${a}`])
      expect(shownResult(image()!)?.asset).toBe(image()?.outputs['b']?.asset)
    })

    it('runs the steps out of date only up to the step named, leaving those after it out of date', async () => {
      const { session, id, idle, image } = await edited([step('a'), step('b'), step('c')])
      session.runSteps(id, undefined, { how: { until: 'b' } })
      await idle()
      expect(Object.keys(image()?.outputs ?? {})).toEqual(['a', 'b'])
    })

    /** Edit steps whose every check has an engine of this machine run it, for nothing. */
    const onEngine: SessionBackends = {
      ...backends,
      steps: {
        ...stepsOf(),
        check: async (job) => (await stepsOf().check(job)).map((c) => ({ ...c, runs: [{ model: 'm', backend: 'b' }] })),
      },
    }

    it.each<[string, string, SessionBackends, string[]]>([
      ['runs a step that calls no engine and costs nothing', FREE, backends, ['a']],
      ['runs no step that costs something, and spends nothing', PAID, backends, []],
      ['runs no step that calls an engine, though it costs nothing', FREE, onEngine, []],
      ['runs no step that cannot run, and fails nothing', BLOCKED, backends, []],
    ])('a free run of edit steps, as an instant one is, %s', async (_, kind, using, made) => {
      const { session, id, idle, image } = await edited([step('a', kind)], {}, using)
      session.runSteps(id, undefined, { how: { until: 'a', free: true } })
      await idle()
      expect({ made: Object.keys(image()?.outputs ?? {}), failed: session.runs.states(), spent: session.ledger.total() }).toEqual({
        made,
        failed: [],
        spent: [],
      })
    })

    it('records on each output when it was stored', async () => {
      const { run, image } = await edited([step('a')])
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(5000)
      await run()
      expect(image()?.outputs['a']?.made.at).toBe(5000)
    })

    it.each<[string, (a: Step, b: Step, c: Step) => Step[], string[]]>([
      ['it was set to something else, nor the one after it', (a, b, c) => [a, { ...b, settings: { brightness: 1 } }, c], ['a']],
      ['it changed places with the next, which is made', (a, b, c) => [a, c, b], ['a', 'c']],
      ['another was put before it', (a, b, c) => [a, step('new'), b, c], ['a']],
      ['the one before it was set to something else', (a, b, c) => [{ ...a, settings: { brightness: 1 } }, b, c], ['a']],
      ['the one before it was switched off', (a, b, c) => [{ ...a, on: false }, b, c], ['a']],
    ])('makes no step that would be out of date at once, as %s while the first was made', async (_, change, made) => {
      const steps = [step('a'), step('b'), step('c')] as const
      const changed: MakeStep = async (s, input) => {
        if (s.id === 'a') session.execute({ command: 'image.setSteps', args: { id, steps: change(...steps) } }, undefined)
        return makeOne(s, input)
      }
      const { session, id, run, runs, image } = await edited([...steps], {}, { ...backends, steps: stepsOf(changed) })
      await run()
      expect(Object.keys(image()!.outputs)).toEqual(made)
      const message = '其余步骤未运行：图片或步骤已更改'
      expect(runs()).toMatchObject([{ state: 'failed', kind: 'steps', interrupted: true, message, step: { id: 'b' } }])
    })

    it.each<[string, 'queued' | 'under way', (assets: string[]) => [string, object], string[]]>([
      ['makes all of them, though another picture is chosen before the first', 'queued', () => ['setCurrent', { index: 1 }], ['a', 'b']],
      ['makes all of them, though another picture is chosen meanwhile', 'under way', () => ['setCurrent', { index: 1 }], ['a', 'b']],
      ['leaves out those after its picture was removed', 'under way', ([first]) => ['removeResults', { assets: [first] }], ['a']],
    ])('a run of edit steps %s', async (_, when, change, made) => {
      const act = () => {
        const [command, args] = change(image()!.results.map((r) => r.asset))
        expect(session.execute({ command: `image.${command}`, args: { id, ...args } }, undefined)).toMatchObject({ ok: true })
      }
      const make: MakeStep = async (s, input) => {
        if (s.id === 'a' && when === 'under way') act()
        return makeOne(s, input)
      }
      const using = { ...backends, steps: stepsOf(make) }
      const { session, id, idle, runs, image } = await edited([step('a'), step('b')], { count: 2 }, using)
      session.runSteps(id)
      if (when === 'queued') act()
      await idle()
      expect(Object.keys(image()!.outputs)).toEqual(made)
      expect(runs().map((r) => r.state)).toEqual(made.includes('b') ? [] : ['failed'])
    })

    it('leaves out the steps after an imported picture was replaced, which the card has instead', async () => {
      const make: MakeStep = async (s, input) => {
        const other = { asset: `${'e'.repeat(64)}.png`, width: 96, height: 64 }
        if (s.id === 'a') session.execute({ command: 'image.replace', args: { id, ...other } }, undefined)
        return makeOne(s, input)
      }
      const { session, create, idle, runs } = await open(APP_NODE_TYPES, { ...backends, steps: stepsOf(make) })
      const results = [{ asset: await photo(session), width: 96, height: 64 }]
      const id = create({ ...params(), recipe: null, results, steps: [step('a'), step('b')] })
      session.runSteps(id)
      await idle()
      expect(edits.map((e) => e.split('<')[0])).toEqual(['a'])
      expect(runs()).toMatchObject([{ state: 'failed', step: { id: 'b' } }])
    })

    it.each<[string, StepsRun, string[]]>([
      ['is left to be made', { until: 'a' }, []],
      ['is made as it was by a run that spends nothing, so the picture follows a slider', { until: 'a', free: true }, ['a']],
    ])('a step set to something else before its turn %s', async (_, how, made) => {
      const { session, id, idle, image } = await edited([step('a')])
      session.runSteps(id, undefined, { how })
      session.execute({ command: 'image.setSteps', args: { id, steps: [step('a', FREE, { brightness: 1 })] } }, undefined)
      await idle()
      expect(Object.keys(image()!.outputs)).toEqual(made)
    })

    it('keeps an output current whose step its plugin ran with settings migrated from the version saved', async () => {
      const steps = stepsOf()
      const migrated: SessionBackends = {
        ...backends,
        steps: {
          ...steps,
          run: (job, hooks) =>
            steps.run(job, { ...hooks, store: (s, ...rest) => hooks.store({ ...s, version: 2, settings: { tone: 0 } }, ...rest) }),
        },
      }
      const { run, image } = await edited([step('a')], {}, migrated)
      await run()
      expect(stepChain(image()!).map((l) => l.fresh)).toEqual([true])
    })

    it('keeps every picture a run of a step made, showing the first', async () => {
      const three: MakeStep = async (s, input) => {
        const outputs = await Promise.all([1, 2, 3].map(async (seed) => ({ ...(await makeOne(s, input)).made.outputs[0]!, seed })))
        return { made: { outputs }, spent: [] }
      }
      const { run, image } = await edited([step('a')], {}, { ...backends, steps: stepsOf(three) })
      await run()
      const results = resultsOf(image()?.outputs['a'])
      expect(results.map((r) => r.made.seed)).toEqual([1, 2, 3])
      expect(shownResult(image()!)?.asset).toBe(results[0]?.asset)
    })

    describe('a result chosen by a turn of 小派', () => {
      const pia = { actor: 'agent:builtin', account: OWNER, turn: 't', call: 'edit' } as const
      const again = { how: { until: 's', again: true } } as const
      const user = { actor: 'user' } as const
      const choices = (p: ImageParams) => resultsOf(p.outputs['s']).map((r) => r.asset)

      it('undoes and redoes the choice without another run or charge, keeping both choices when reopened', async () => {
        const { session, id, idle, image, run } = await edited([step('s', PAID)])
        vi.useFakeTimers({ toFake: ['Date'] })
        await run()
        const old = shownResult(image()!)!.asset
        const base = currentResult(image()!)!.asset
        vi.advanceTimersByTime(100)
        session.turnBegan(pia.turn, pia.actor)
        session.runSteps(id, pia, again)
        session.turnEnded(pia.turn, '小派：放大')
        await idle()
        const made = shownResult(image()!)!.asset
        expect(made).not.toBe(old)
        const cost = projectCost(session.bus.document)
        expect(session.bus.undo(user)).toMatchObject({ ok: true })
        expect([shownResult(image()!)!.asset, choices(image()!)]).toEqual([old, [made, old]])
        expect(session.redo('user')).toMatchObject({ ok: true })
        expect([shownResult(image()!)!.asset, currentResult(image()!)!.asset, projectCost(session.bus.document)]).toEqual([
          made,
          base,
          cost,
        ])
        await session.close()
        const { session: reopened } = await open()
        const saved = () => readImage(reopened.bus.document.nodes[id])!
        expect([shownResult(saved())!.asset, choices(saved())]).toEqual([made, [made, old]])
        const runEntry = reopened.activityFor(OWNER, { limit: 20 }).entries.find((entry) => entry.turn === pia.turn && entry.kind === 'run')
        expect(runEntry).toMatchObject({ outcome: 'done' })
        expect(runEntry).not.toHaveProperty('stepChoices')
        expect(undoTask(reopened, user, { task: pia.turn })).toMatchObject({ ok: true })
        expect([shownResult(saved())!.asset, choices(saved())]).toEqual([old, [made, old]])
        expect(reopened.bus.undo(user)).toMatchObject({ ok: true, result: { restored: true } })
        expect(shownResult(saved())!.asset).toBe(made)
        expect(reopened.execute({ command: 'image.chooseVariant', args: { id, step: 's', asset: old } }, undefined)).toMatchObject({
          ok: true,
        })
        expect(undoTask(reopened, user, { task: pia.turn })).toMatchObject({ code: 'conflict' })
        expect([shownResult(saved())!.asset, edits.length]).toEqual([old, 2])
      })

      it.each(['during', 'after'])('leaves a manual choice made %s the run intact', async (when) => {
        const pick = vi.fn<() => void>()
        const make: MakeStep = (s, input) => {
          if (when === 'during') pick()
          return makeOne(s, input)
        }
        const { session, id, idle, image, run } = await edited([step('s', PAID)], {}, { ...backends, steps: stepsOf(make) })
        await run()
        const first = shownResult(image()!)!.asset
        session.runSteps(id, undefined, again)
        await idle()
        pick.mockImplementation(() => {
          const args = { id, step: 's', asset: first }
          expect(session.bus.execute({ command: 'image.chooseVariant', args, actor: 'user:b' })).toMatchObject({ ok: true })
        })
        session.turnBegan(pia.turn, pia.actor)
        session.runSteps(id, pia, again)
        await idle()
        session.turnEnded(pia.turn, '小派：放大')
        if (when === 'after') pick()
        const saved = image()!.outputs['s']
        undoTask(session, user, { task: pia.turn, edited: { choice: 'keep', rev: session.bus.rev } })
        expect([shownResult(image()!)!.asset, image()!.outputs['s'], choices(image()!).length]).toEqual([first, saved, 3])
      })

      it('does not reach back through a newly chosen base picture to change the step on the previous input', async () => {
        const { session, id, idle, image, run } = await edited([step('s', PAID)], { count: 2 })
        await run()
        session.turnBegan(pia.turn, pia.actor)
        session.runSteps(id, pia, again)
        await idle()
        session.turnEnded(pia.turn, '小派：放大')
        const output = image()!.outputs['s']
        expect(session.execute({ command: 'image.setCurrent', args: { id, index: 1 } }, undefined)).toMatchObject({ ok: true })
        await session.close()
        const { session: reopened } = await open()
        expect(undoTask(reopened, user, { task: pia.turn })).toMatchObject({ code: 'conflict' })
        expect(readImage(reopened.bus.document.nodes[id])).toMatchObject({ current: 1, outputs: { s: output } })
      })

      it('leaves a delivered result selected if the previous file went missing', async () => {
        const { session, id, idle, image, run } = await edited([step('s', PAID)])
        await run()
        const old = shownResult(image()!)!.asset
        session.turnBegan(pia.turn, pia.actor)
        session.runSteps(id, pia, again)
        await idle()
        session.turnEnded(pia.turn, '小派：放大')
        const made = shownResult(image()!)!.asset
        await rm(session.project.assetPath(old)!)
        expect(session.bus.undo(user)).toMatchObject({ ok: false, code: 'conflict' })
        expect([shownResult(image()!)!.asset, choices(image()!)]).toEqual([made, [made, old]])
      })

      it('restores a disabled step when the same turn enabled it and ran it with new settings', async () => {
        const { session, id, idle, image, run } = await edited([step('s')])
        await run()
        const old = shownResult(image()!)!.asset
        const off = { ...step('s'), on: false }
        session.execute({ command: 'image.setSteps', args: { id, steps: [off] } }, undefined)
        const base = shownResult(image()!)!.asset
        const on = step('s', FREE, { brightness: 1 })
        session.turnBegan(pia.turn, pia.actor)
        session.bus.execute({ command: 'image.setSteps', args: { id, steps: [on] }, ...pia })
        session.runSteps(id, pia)
        await idle()
        session.turnEnded(pia.turn, '小派：开启调色')
        const made = shownResult(image()!)!.asset
        expect(session.bus.undo(user)).toMatchObject({ ok: true })
        expect([image()!.steps, shownResult(image()!)!.asset, image()!.outputs['s']!.asset]).toEqual([[off], base, old])
        expect(session.redo('user')).toMatchObject({ ok: true })
        expect([image()!.steps, shownResult(image()!)!.asset, choices(image()!)]).toEqual([[on], made, [made, old]])
      })

      it('leaves a step disabled by the person after the turn with its chosen result intact', async () => {
        const { session, id, idle, image, run } = await edited([step('s', PAID)])
        await run()
        session.turnBegan(pia.turn, pia.actor)
        session.runSteps(id, pia, again)
        await idle()
        session.turnEnded(pia.turn, '小派：放大')
        const made = shownResult(image()!)!.asset
        const off = { ...step('s', PAID), on: false }
        session.execute({ command: 'image.setSteps', args: { id, steps: [off] } }, undefined)
        expect(session.bus.undoTurn(pia.turn, user)).toMatchObject({ ok: false, code: 'conflict' })
        expect([image()!.steps, image()!.outputs['s']!.asset]).toEqual([[off], made])
      })

      it('shows the new paid result when the upstream step regenerated a previous input', async () => {
        const a = picture()
        let toneA = true
        const make: MakeStep = async (s, input) => {
          const result = await makeOne(s, input)
          if (s.id === 'tone' && toneA) await writeFile(result.made.outputs[0]!.path, a)
          return result
        }
        const using = { ...backends, steps: stepsOf(make) }
        const chain = (brightness: number) => [step('tone', FREE, { brightness }), step('s', PAID)]
        const { session, id, run, image } = await edited(chain(0), {}, using)
        await run()
        const oldA = shownResult(image()!)!.asset
        toneA = false
        session.execute({ command: 'image.setSteps', args: { id, steps: chain(1) } }, undefined)
        await run()
        const oldB = shownResult(image()!)!.asset
        await session.close()
        const reopened = await open(APP_NODE_TYPES, using)
        const active = reopened.session
        const saved = () => readImage(active.bus.document.nodes[id])!
        toneA = true
        active.turnBegan(pia.turn, pia.actor)
        active.bus.execute({ command: 'image.setSteps', args: { id, steps: chain(0) }, ...pia })
        active.runSteps(id, pia)
        await reopened.idle()
        active.turnEnded(pia.turn, '小派：调色后重绘')
        const [made, ...kept] = choices(saved())
        expect(kept).toEqual([oldB, oldA])
        expect(shownResult(saved())!.asset).toBe(made)
        expect(active.bus.undo(user)).toMatchObject({ ok: true })
        expect(shownResult(saved())!.asset).toBe(oldB)
        expect(active.redo('user')).toMatchObject({ ok: true })
        expect(shownResult(saved())!.asset).toBe(made)
      })

      it('keeps the two sides of a tone change but not subsequent slider previews across a restart', async () => {
        const { session, id, idle, image, run } = await edited([step('s')])
        vi.useFakeTimers({ toFake: ['Date'] })
        await run()
        const old = shownResult(image()!)!.asset
        const tone = (brightness: number) => ({ id, steps: [step('s', FREE, { brightness })] })
        vi.advanceTimersByTime(100)
        session.turnBegan(pia.turn, pia.actor)
        session.bus.execute({ command: 'image.setSteps', args: tone(1), ...pia })
        session.runSteps(id, pia)
        await idle()
        session.turnEnded(pia.turn, '小派：调色')
        const made = shownResult(image()!)!.asset
        expect(session.bus.undo(user)).toMatchObject({ ok: true })
        expect([shownResult(image()!)!.asset, image()!.steps[0]!.settings]).toEqual([old, { brightness: 0 }])
        expect(session.redo('user')).toMatchObject({ ok: true })
        expect([shownResult(image()!)!.asset, choices(image()!)]).toEqual([made, [made, old]])
        await session.close()
        const reopened = await open()
        const saved = () => readImage(reopened.session.bus.document.nodes[id])!
        for (const value of [2, 3]) {
          vi.advanceTimersByTime(100)
          reopened.session.execute({ command: 'image.setSteps', args: tone(value) }, undefined)
          reopened.session.runSteps(id)
          await reopened.idle()
        }
        expect(choices(saved())).toEqual([shownResult(saved())!.asset, made, old])
        const unused = (await reopened.session.unusedFiles([])).map((f) => f.name)
        expect(unused).not.toContain(made)
        expect(unused).not.toContain(old)
      })

      it('keeps the choice in the history of the account which started the turn', async () => {
        const { session, create, idle } = await open(APP_NODE_TYPES, backends, true)
        const id = create({ ...params(), results: [{ asset: await photo(session), width: 40, height: 30 }], steps: [step('s', PAID)] })
        const shown = () => shownResult(readImage(session.bus.document.nodes[id])!)!.asset
        session.runSteps(id, { actor: 'user:ann', account: 'ann' })
        await idle()
        const old = shown()
        const ann = { ...pia, actor: 'agent:ann', account: 'ann' } as const
        session.turnBegan(ann.turn, ann.actor)
        session.runSteps(id, ann, again)
        await idle()
        session.turnEnded(ann.turn, '小派：放大')
        const made = shown()
        const undo = (account: string) => undoTask(session, { actor: `user:${account}`, account, only: true }, { task: ann.turn })
        expect(undo('bo')).toMatchObject({ code: 'denied' })
        expect(shown()).toBe(made)
        expect(undo('ann')).toMatchObject({ ok: true })
        expect(shown()).toBe(old)
      })
    })

    it('makes a current step again when asked, adding to the results it has, and counts what each run cost', async () => {
      const { session, id, idle, run, image } = await edited([step('u', PAID)])
      vi.useFakeTimers({ toFake: ['Date'] })
      await run()
      const first = shownResult(image()!)?.asset
      vi.advanceTimersByTime(1000)
      session.runSteps(id, undefined, { how: { until: 'u', again: true } })
      await idle()
      expect(resultsOf(image()?.outputs['u']).map((r) => r.asset)).toEqual([shownResult(image()!)?.asset, first])
      expect(projectCost(session.bus.document)).toEqual([yuan(1)])
    })

    it('counts a run that makes a current step again toward the budget from when it is asked for until its results are stored', async () => {
      const [making, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      let made = 0
      const held: MakeStep = async (s, input) => {
        if (made++) {
          making.resolve()
          await go.promise
        }
        return makeOne(s, input)
      }
      const { session, id, idle, run } = await edited([step('u', PAID)], {}, { ...backends, steps: stepsOf(held) })
      const underWay = async () => (await session.estimate(id, 'steps', undefined)).cost
      await run()
      expect(await underWay()).toEqual([])
      session.runSteps(id, undefined, { how: { until: 'u', again: true } })
      expect(await underWay()).toEqual([yuan(0.5)])
      await making.promise
      expect(await underWay()).toEqual([yuan(0.5)])
      go.resolve()
      await idle()
      expect(await underWay()).toEqual([])
    })

    it('makes a picture fed by this one out of date when a step makes a new output', async () => {
      const { session, create, idle, id, run } = await edited([step('a')])
      const fed = create(params({ count: 1 }))
      session.execute({ command: 'edge.connect', args: { from: { node: id, port: 'image' }, to: { node: fed, port: 'init' } } }, undefined)
      session.generate([fed])
      await idle()
      expect(freshness(session.bus.document, fed)).toBe('fresh')
      await run()
      expect(freshness(session.bus.document, fed)).toBe('stale-inputs')
    })

    it('records what each step cost, which the project’s spend counts while the picture has the step', async () => {
      const { session, id, run } = await edited([step('a'), step('u', PAID)])
      await run()
      expect(projectCost(session.bus.document)).toEqual([yuan(0.5)])
      session.execute({ command: 'image.setSteps', args: { id, steps: [step('a')] } }, undefined)
      expect(projectCost(session.bus.document)).toEqual([])
    })

    it('puts what an agent’s edit steps spent down in the ledger to it', async () => {
      const { session, id, idle } = await edited([step('a'), step('u', PAID)])
      session.runSteps(id, { actor: 'agent:a', turn: 't' })
      await idle()
      expect(session.ledger.turn('t').entries).toMatchObject([{ kind: 'run', title: '放大「灯塔」', targets: [id], cost: [yuan(0.5)] }])
    })

    it('puts what an edit step spent before it failed down in the ledger', async () => {
      const run: SessionBackends['steps']['run'] = async ({ steps: [first] }, hooks) => {
        hooks.failed?.(first!, [yuan(0.5)])
        throw new Error('没有找到主体')
      }
      const { session, id, idle } = await edited([step('u', PAID)], {}, { ...backends, steps: { ...stepsOf(), run } })
      session.runSteps(id)
      await idle()
      expect(session.runs.states()).toMatchObject([{ state: 'failed', message: '没有找到主体' }])
      expect(session.ledger.total()).toEqual([yuan(0.5)])
    })

    it('has the ledger read after closing hold what an agent’s edit step spent while the project closed', async () => {
      // A step that comes back, paid for, only once it has been cancelled, and a turn of the event loop later.
      const started = Promise.withResolvers<void>()
      const late: SessionBackends = {
        ...backends,
        steps: {
          ...stepsOf(),
          run: async (job, hooks) => {
            started.resolve()
            await new Promise((resolve) => hooks.signal.addEventListener('abort', resolve))
            await new Promise(setImmediate)
            const [paid] = job.steps
            if (!paid) return
            const { made, spent } = await makeOne(paid, job.input)
            await hooks.store(paid, made, job.input.asset, spent)
          },
        },
      }
      const { session, id } = await edited([step('u', PAID)], {}, late)
      await session.flush()
      session.runSteps(id, { actor: 'agent:a', turn: 't' })
      await started.promise
      await session.close()
      const reopened = await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), () => undefined)
      expect(reopened.turn('t').total).toEqual([yuan(0.5)])
    })

    it('estimates the steps out of date for the budget by what checkSteps says they cost, up to the first that cannot run', async () => {
      const steps = [step('a', PAID), step('b', PAID), step('c', BLOCKED), step('d', PAID)]
      const { session, id } = await edited(steps, { model: 'cloud' })
      expect(await session.estimate(id, 'steps', undefined)).toEqual({ cost: [yuan(1)], unpriced: [] })
    })

    it('tells what the system said of a step that cannot run as a page may show it', async () => {
      const check = async () => [{ id: 'a', blocker: '插件出错', cause: 'fault' as const, detail: "open '/home/ann/mask.png'", costs: [] }]
      const shown = (text: string) => text.replace('/home/ann/', '')
      const { session, id } = await edited([step('a', PAID)], {}, { ...backends, steps: { ...stepsOf(), check }, shown })
      expect(await session.checkSteps(id, undefined)).toMatchObject([{ blocker: '插件出错', detail: "open 'mask.png'" }])
    })

    it('checks what a tool would add to a picture as the step it would be, on, after the steps up to where it works', async () => {
      const { session, id } = await edited([step('a', FREE), step('b', PAID)])
      const tool = { ...step('t', BLOCKED), on: false }
      const checks = await session.checkSteps(id, undefined, { tool: { after: 'a', step: tool } })
      session.execute({ command: 'image.putStep', args: { id, after: 'a', step: { ...tool, on: true } } }, undefined)
      expect(checks).toEqual((await session.checkSteps(id, undefined)).slice(0, 2))
      expect(checks.map((c) => c.id)).toEqual(['a', 't'])
      expect(await session.checkSteps(id, undefined, { tool: { after: 'gone', step: tool } })).toEqual([])
    })

    it('keeps what a tool’s run made with its draft when the press was undone meanwhile, so running it again costs nothing', async () => {
      const undone: MakeStep = async (s, input) => {
        session.bus.undo({ actor: 'user' })
        return makeOne(s, input)
      }
      const { session, id, idle, image } = await edited([], { model: 'cloud' }, { ...backends, steps: stepsOf(undone) })
      const press = { command: 'image.putStep', args: { id, after: null, step: step('t', PAID) } }
      session.execute({ ...press, args: { ...press.args, step: { ...step('t', PAID), on: false } } }, undefined)
      session.execute(press, undefined)
      session.runSteps(id, { actor: 'user' }, { how: { until: 't' } })
      await idle()
      expect([image()?.steps[0]?.draft, image()?.outputs['t'] !== undefined]).toEqual(['owner', true])
      session.execute(press, undefined)
      expect(await session.estimate(id, 'steps', undefined)).toEqual(NOTHING)
    })

    it('checks steps on from what those that are up to date made', async () => {
      const steps = stepsOf()
      const check = vi.fn(steps.check)
      const { session, id, run, image } = await edited([step('a'), step('b')], {}, { ...backends, steps: { ...steps, check } })
      await run()
      session.execute({ command: 'image.setSteps', args: { id, steps: [step('a'), step('b', FREE, { brightness: 1 })] } }, undefined)
      await session.checkSteps(id, undefined)
      expect([...(check.mock.lastCall![0].made ?? [])]).toEqual([
        ['a', { asset: image()?.outputs['a']?.asset, kind: 'image', width: 96, height: 64 }],
      ])
    })

    describe('that work at once', () => {
      /** Picture `id` with free step a and paid step b, both run, and how it stands: a's results, and what is to run. */
      async function toned(steps = [step('a'), step('b', PAID)]) {
        const opened = await edited(steps)
        const { session, id, idle, image } = opened
        const tone = (brightness: number) => {
          const next = image()!.steps.map((s) => (s.id === 'a' ? { ...s, settings: { brightness } } : s))
          session.execute({ command: 'image.setSteps', args: { id, steps: next } }, undefined)
          session.runSteps(id)
        }
        await opened.run()
        const stands = () => {
          const links = stepChain(image()!)
          return { made: resultsOf(links[0]!.output).map((r) => r.asset), run: stepsToRun(links).map((l) => l.step.id) }
        }
        return { ...opened, tone, stands, done: idle }
      }

      it('leave the file of a result they let go unused, and take it back with an undo', async () => {
        const { session, tone, stands, done } = await toned([step('a')])
        const first = stands()
        tone(1)
        await done()
        const unused = async () => (await session.unusedFiles([])).map((f) => f.name)
        expect(await unused()).toEqual(first.made)
        await session.project.trashFiles(first.made)
        session.bus.undo({ actor: 'user' })
        expect(stands()).toEqual(first)
        expect(await unused()).not.toContain(first.made[0])
      })

      it('keep the newest result alone, and undo and redo find the others with nothing to run', async () => {
        const { session, tone, stands, done } = await toned()
        const first = stands()
        tone(1)
        await done()
        const second = stands()
        expect([first.made.length, second.made.length, second.run]).toEqual([1, 1, []])
        session.bus.undo({ actor: 'user' })
        expect(stands()).toEqual(first)
        session.bus.redo({ actor: 'user' })
        expect(stands()).toEqual(second)
      })

      it('keep none made from a picture the one before let go of, and undo finds both again with nothing to run', async () => {
        const { session, image, tone, stands, done } = await toned([step('a'), step('b')])
        const both = () => ['a', 'b'].map((id) => resultsOf(image()?.outputs[id]).map((r) => r.asset))
        const seen = [both()]
        for (const brightness of [1, 2, 3]) {
          tone(brightness)
          await done()
          seen.push(both())
        }
        expect(seen.map((made) => made.map((of) => of.length))).toEqual(seen.map(() => [1, 1]))
        for (const before of seen.slice(0, -1).reverse()) {
          session.bus.undo({ actor: 'user' })
          expect([both(), stands().run]).toEqual([before, []])
        }
      })

      it('keep the result of the settings they have when a change is undone while it runs', async () => {
        const { session, tone, stands, done } = await toned()
        const first = stands()
        tone(1)
        session.bus.undo({ actor: 'user' })
        await done()
        expect(stands()).toEqual(first)
      })
    })

    it('leaves the steps whose outputs are current out of the estimate', async () => {
      const { session, id, run } = await edited([step('a', PAID), step('b', PAID)], { model: 'cloud' })
      await run()
      session.execute({ command: 'image.setSteps', args: { id, steps: [step('a', PAID), step('b', PAID, { brightness: 1 })] } }, undefined)
      expect(await session.estimate(id, 'steps', undefined)).toEqual({ cost: [yuan(0.5)], unpriced: [] })
    })

    it.each([
      ['a priced model', 'cloud'],
      ['a model with no price, as a step may draw on a priced model of its own', 'moss-image-sft'],
    ])('estimates the steps for the budget as checkSteps costs them, for a picture on %s', async (_, model) => {
      const { session, id } = await edited([step('u', PAID)], { model })
      expect(await session.estimate(id, 'steps', undefined)).toEqual({ cost: [yuan(0.5)], unpriced: [] })
    })

    it.each([
      ['the person past the budget, running nothing when they decline', 'user', 'decline', [], []],
      [
        'an agent with nothing allowed, putting what they cost in the ledger once the person agrees',
        'agent:a',
        'accept',
        ['u'],
        [yuan(0.5)],
      ],
    ] as const)(
      'asks before running priced steps of a picture whose own model has no price, for %s',
      async (_, actor, answer, ran, ledger) => {
        const { session, id, idle } = await edited([step('u', PAID)], { model: 'moss-image-sft' })
        edits = []
        const ask = vi.fn(async () => (answer === 'accept' ? { action: answer, values: {} } : { action: answer }))
        const spend = new SpendGate({ session: () => session, budget: () => yuan(0.4), ask, warn: (m) => expect.fail(m) })
        await spend.run({ actor, turn: 't', kind: 'steps', nodes: [id] }).catch(() => undefined)
        await idle()
        expect([ask.mock.calls.length, edits.map((e) => e.split('<')[0])]).toEqual([1, ran])
        expect(session.ledger.turn('t').total).toEqual(ledger)
      },
    )

    it('hands a run of steps what the budget gate weighed it at, which its engine calls use up', async () => {
      const { session, id, idle } = await edited([step('u', PAID)])
      const spend = new SpendGate({
        session: () => session,
        budget: () => yuan(1),
        ask: () => expect.fail('asked'),
        warn: (m) => expect.fail(m),
      })
      await spend.run({ actor: 'user', kind: 'steps', nodes: [id] })
      await idle()
      expect(weighed).toEqual({ cost: [yuan(0.5)], unpriced: [] })
    })

    /** Where a run's upscales go, `backend`, as `Backends.named` answers it. */
    const placed = (backend: string): NamedPlaces => ({
      upscale: {
        backend,
        name: backend,
        model: 'm',
        tier: 'high',
        card: { output: 'image', model: 'moss-image-sft', tier: 'high', width: 96, height: 64, duration: 5 },
        paid: {},
      },
    })
    /** `at` with every place asking US$`amount`. */
    const quotedAt = (at: NamedPlaces, amount: number): NamedPlaces =>
      Object.fromEntries(Object.entries(at).map(([task, place]) => [task, { ...place, paid: { cost: { amount, currency: 'USD' } } }]))

    it.each(['steps', 'generate'] as const)(
      'a run of kind %s keeps its edit steps to where its checks named, and what they asked, as it was started',
      async (kind) => {
        let place = 'local'
        const { session, id, idle } = await edited(
          [step('t', FREE)],
          {},
          { ...backends, named: () => placed(place), quoted: async (at) => quotedAt(at, 0.04) },
        )
        if (kind === 'steps') session.runSteps(id)
        else session.generate([id])
        place = 'cloud'
        await idle()
        expect(named).toEqual({ t: quotedAt(placed('local'), 0.04) })
      },
    )

    it.each<[string, 'steps' | 'generate', Actor, boolean, 'shown' | 'free' | 'all']>([
      ['a page started goes where it showed, and besides only where it costs nothing', 'steps', 'user', true, 'shown'],
      ['a page started goes where it showed, and besides only where it costs nothing', 'generate', 'user', true, 'shown'],
      ['of the person’s that says nothing was shown goes only where it costs nothing', 'steps', 'user', false, 'free'],
      ['of the person’s that says nothing was shown goes only where it costs nothing', 'generate', 'user', false, 'free'],
      ['an agent started goes where it would by itself', 'steps', 'agent:a', false, 'all'],
    ])('a run %s (%s)', async (_, kind, actor, said, goes) => {
      const cloud = placed('cloud')['upscale']!
      const { paid: _paid, ...free } = placed('local')['upscale']!
      const own = { upscale: cloud, 'instruct-edit': cloud, inpaint: cloud, 'remove-background': free }
      const { session, id, idle } = await edited(
        [step('t', FREE)],
        {},
        { ...backends, named: () => own, quoted: async (at) => quotedAt(at, 0.04) },
      )
      const spend = new SpendGate({ session: () => session, budget: () => null, ask: () => expect.fail('asked'), warn: () => {} })
      const shown = {
        [id]: { t: { places: { ...placed('local'), inpaint: null }, cost: [] }, other: { places: placed('cloud'), cost: [] } },
      }
      await spend.run({ actor, kind, nodes: [id], ...(said ? { shown } : {}) })
      await idle()
      const nothing = { 'remove-background': free }
      expect(named).toEqual({ t: { shown: { ...placed('local'), ...nothing }, free: nothing, all: quotedAt(own, 0.04) }[goes] })
    })

    it.each([
      ['ends for the paid place it offers once the person agrees to pay past the budget', 'accept', ['cloud']],
      ['goes on when the person does not agree to pay past the budget for the place it offers', 'decline', []],
    ] as const)('a run whose step waits for an engine %s', async (_, action, went) => {
      const at: string[] = []
      const using: SessionBackends = {
        ...backends,
        steps: {
          ...stepsOf(),
          // Priced as it is asked: where it was shown, else nothing, as it waits.
          check: async ({ steps, named: to }) => steps.map((s) => ({ id: s.id, costs: to?.['t']?.places['upscale'] ? [yuan(0.5)] : [] })),
          run: ({ recipe: _recipe }, { named: to, signal, progress }) => {
            const place = to['t']?.['upscale']
            if (place) return Promise.resolve(void at.push(place.backend))
            progress({
              fraction: 0,
              step: { id: 't', index: 0, count: 1 },
              waits: { why: '正在等待引擎启动', instead: { places: placed('cloud') } },
            })
            return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))))
          },
        },
      }
      const { session, id, runs, idle } = await edited([step('t', FREE)], {}, using)
      const during: string[] = []
      const ask = async () => {
        during.push(...runs().map((r) => r.state))
        return action === 'accept' ? { action, values: {} } : { action }
      }
      const spend = new SpendGate({ session: () => session, budget: () => yuan(0.4), ask, warn: () => {} })
      await spend.run({ actor: 'user', kind: 'steps', nodes: [id], shown: { [id]: { t: { places: { upscale: null }, cost: [] } } } })
      await vi.waitFor(() => expect(runs()).toMatchObject([{ state: 'running', waits: {} }]))
      await spend
        .run({ actor: 'user', kind: 'steps', nodes: [id], shown: { [id]: { t: { places: placed('cloud'), cost: [yuan(0.5)] } } } })
        .catch(() => undefined)
      if (action === 'accept') await idle()
      expect({ during, at, left: runs().map((r) => r.state) }).toEqual({
        during: ['running'],
        at: went,
        left: action === 'accept' ? [] : ['running'],
      })
      session.runs.cancel(id)
    })

    it('runs nothing of a free run whose step would wait for an engine', async () => {
      const waiting: SessionBackends = {
        ...backends,
        steps: {
          ...stepsOf(),
          check: async ({ steps }) => steps.map((s) => ({ id: s.id, costs: [], waits: { why: '正在等待引擎启动' } })),
        },
      }
      const { session, id, idle, image } = await edited([step('t', FREE)], {}, waiting)
      session.runSteps(id, undefined, { how: { free: true } })
      await idle()
      expect(image()?.outputs).toEqual({})
    })

    it('keeps what the places of a queued run’s steps ask over a restart', async () => {
      const stalled = (_: unknown, { signal }: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))))
      const first = await open(APP_NODE_TYPES, {
        ...backends,
        runner: () => ({ generate: stalled }),
        named: () => placed('cloud'),
        quoted: async (at) => quotedAt(at, 0.04),
      })
      const ahead = first.create(params({ count: 1 }))
      const id = first.create({ ...params({ count: 1 }), steps: [step('t', FREE)] })
      first.session.generate([ahead, id])
      await first.session.close(true)
      const { session, idle } = await open()
      session.resume()
      session.runs.unpause([id])
      await idle()
      expect(named).toEqual({ t: quotedAt(placed('cloud'), 0.04) })
    })

    const cutting = { ...OPEN, task: 'remove-background' }
    it.each<[string, Cost[], Estimate['unpriced']]>([
      ['a price', [yuan(0.5)], []],
      ['that nobody knows it', [], [cutting]],
    ])('holds a run’s edit steps started at no price to %s, as its 继续 says once held, and weighs them so', async (_, costs, unpriced) => {
      const first = await open()
      const id = first.create({ ...params({ count: 1 }), steps: [step('t', FREE)] })
      await first.session.close(true)
      const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
      const places = { tasks: quotedAt(placed('cloud'), 0.04) }
      await kept.set({ job: { node: id, recipe: params({ count: 1 }).recipe!, inputs: [] }, results: [], index: 0, named: places })
      const held: StepJob['named'][] = []
      const check: SessionBackends['steps']['check'] = async ({ steps, named: to }) => {
        if (to) held.push(to)
        return steps.map((s) => ({ id: s.id, costs, unpriced, shown: placed('cloud') }))
      }
      const { session, idle, runs } = await open(APP_NODE_TYPES, { ...backends, steps: { ...stepsOf(), check } })
      session.resume()
      const asks = () => runs().flatMap((r) => (r.state === 'queued' && r.asks ? [r.asks] : []))
      await vi.waitUntil(() => asks().length)
      // The person has no budget, so the gate weighs nothing, and each call of an agent's run past what it is weighed at asks.
      const spend = new SpendGate({ session: () => session, budget: () => null, ask: () => expect.fail('asked'), warn: () => {} })
      await spend.run({ actor: 'user', kind: 'held', nodes: [id], shown: { [id]: asks()[0]!.steps } })
      await idle()
      expect({ held, named, weighed }).toEqual({
        held: [{ t: { places: placed('cloud'), cost: costs } }],
        named: { t: placed('cloud') },
        weighed: { cost: costs, unpriced, goes: ['cloud'] },
      })
    })

    it('stops at a step that asks more since the card was given another model while its picture was made', async () => {
      const engines = await RequestFolders.create()
      const real = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        engines,
      )
      const asked = vi.fn()
      real.attach([{ id: 'fal', name: 'fal', plugin: 'f', version: '1.0.0' }], {
        check: async (_: string, r: GenerateRequest) => ({
          ok: true,
          cost: { amount: r.model === 'pro' ? 0.134 : 0.034, currency: 'USD' },
        }),
        generate: asked,
      } as unknown as BackendCalls)
      const models = ['nano', 'pro'].map((id) => ({ id, name: id, tiers: ['high'], capabilities: ['upscale'] }))
      real.catalog('fal', { ...nothing(''), ready: true, cloud: true, models })
      const { session, id, runs, idle } = await edited(
        [step('t', FREE)],
        { model: 'nano' },
        {
          ...backends,
          named: (r, account) => real.named(r, account),
          quoted: (at, r, account) => real.quoted(at, r, account),
          steps: {
            ...stepsOf(),
            run: async ({ recipe }, { named, signal }) => {
              await real.task({ task: 'upscale', recipe, named: named['t'] ?? {}, width: 64, height: 64 }, dir, signal, () => {})
            },
          },
        },
      )
      session.generate([id])
      const recipe = readImage(session.bus.document.nodes[id])!.recipe
      session.execute({ command: 'image.setRecipe', args: { id, recipe: { ...recipe, model: 'pro' } } }, undefined)
      await idle()
      await engines.close()
      expect(runs()).toEqual([expect.objectContaining({ kind: 'steps', message: '重试约 US$0.134。图片的模型已改为「pro」' })])
      expect(asked).not.toHaveBeenCalled()
    })

    it('stops at a step that cannot run, with its reason, keeping the outputs made before it', async () => {
      const { run, runs, image } = await edited([step('a'), step('b', BLOCKED)])
      await run()
      expect(runs()).toEqual([expect.objectContaining({ state: 'failed', message: expect.stringContaining('尚未涂抹需要重绘的区域') })])
      expect(Object.keys(image()?.outputs ?? {})).toEqual(['a'])
    })

    it('names on a failed run the step it was asked to go up to, or once that is removed, the one it stopped on', async () => {
      const [stops, pressed, after] = [step('a', BLOCKED), step('b'), step('c')]
      const { session, id, idle } = await edited([stops, pressed, after])
      session.runSteps(id, undefined, { how: { until: 'b' } })
      await idle()
      const asked = session.runs.states()
      expect(session.execute({ command: 'image.setSteps', args: { id, steps: [stops, after] } }, undefined)).toMatchObject({ ok: true })
      expect([asked, session.runs.states()]).toMatchObject([
        [{ state: 'failed', until: 'b', step: { id: 'a' } }],
        [{ state: 'failed', until: 'a', step: { id: 'a' } }],
      ])
    })

    it('names on a failed run the step it stopped on, the picture that step read and its call as it ran', async () => {
      const blocked = step('b', BLOCKED)
      const { run, runs, image } = await edited([step('a'), blocked])
      await run()
      const read = image()?.outputs['a']?.asset
      expect(runs()).toEqual([expect.objectContaining({ state: 'failed', step: { id: 'b', input: read, call: callOf(blocked) } })])
    })

    it('keeps on a failed run what the platform said and the request its step ended on', async () => {
      const lost = new RunFailure('连接中断', { detail: 'EOF occurred', request: 'r1' })
      const { run, runs } = await edited([step('a')], {}, { ...backends, steps: stepsOf(() => Promise.reject(lost)) })
      await run()
      expect(runs()).toMatchObject([{ message: '连接中断', detail: 'EOF occurred', request: 'r1', step: { id: 'a' } }])
    })

    it('still names the step a failed run stopped on after a restart', async () => {
      const blocked = step('b', BLOCKED)
      const { session: first, run, image } = await edited([step('a'), blocked])
      await run()
      const read = image()?.outputs['a']?.asset
      await first.close(true)
      const { session, runs } = await open()
      session.resume()
      expect(runs()).toEqual([
        expect.objectContaining({ state: 'failed', kind: 'steps', step: { id: 'b', input: read, call: callOf(blocked) } }),
      ])
    })

    it.each(['its runner was ending, its picture made', 'its steps ran'])(
      'keeps the picture a run made and leaves its steps out of date, not interrupted, after the app closed as %s',
      async (when) => {
        let reached = () => {}
        const held = new Promise<void>((resolve) => (reached = resolve))
        /** Holds the run until the app closes, whose cancel ends it. */
        const hold = (signal: AbortSignal) => {
          reached()
          return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))))
        }
        const using: SessionBackends =
          when === 'its steps ran'
            ? { ...backends, steps: { ...stepsOf(), run: (_, hooks) => hold(hooks.signal) } }
            : {
                ...backends,
                // As a platform's request is marked taken after its picture is stored.
                runner: (assetPath) => ({
                  generate: async (job, hooks) => {
                    await backends.runner(assetPath).generate(job, hooks)
                    await hold(hooks.signal)
                  },
                }),
              }
        const first = await open(APP_NODE_TYPES, using)
        const id = first.create({ ...params({ count: 1 }), steps: [step('a')] })
        first.session.generate([id])
        await held
        await first.session.close(true)
        const { session, runs } = await open()
        session.resume()
        const p = readImage(session.bus.document.nodes[id])
        expect([p?.results.length, p && stepChain(p).map((l) => l.fresh), runs()]).toEqual([1, [false], []])
      },
    )

    describe('when the picture is made again', () => {
      it('runs its steps out of date on the new picture in the same run, ending on their output', async () => {
        const { session, id, idle, image } = await edited([step('a')])
        session.generate([id])
        await idle()
        const made = image()?.results[image()!.current]?.asset
        expect(edits).toEqual([`a<${made}`])
        expect(shownResult(image()!)?.asset).toBe(image()?.outputs['a']?.asset)
      })

      it('stops at the first step that cannot run, as a failed run of steps that keeps the new picture', async () => {
        const blocked = step('b', BLOCKED)
        const { session, id, idle, runs, image } = await edited([step('a'), blocked])
        session.generate([id])
        await idle()
        expect(image()?.results).toHaveLength(2)
        const read = image()?.outputs['a']?.asset
        expect(runs()).toEqual([
          expect.objectContaining({ state: 'failed', kind: 'steps', step: { id: 'b', input: read, call: callOf(blocked) } }),
        ])
      })

      it('counts only the steps before the first that cannot run, after the picture as its first pass, runs them, and fails on that one with its reason', async () => {
        const blocked = step('d', BLOCKED)
        let shown: RunState[] = []
        const steps = stepsOf()
        const watched: SessionBackends = {
          ...backends,
          steps: { ...steps, run: (job, hooks) => ((shown = session.runs.states()), steps.run(job, hooks)) },
        }
        const { session, id, idle, runs, image } = await edited([step('a'), step('b'), step('c'), blocked], {}, watched)
        session.generate([id])
        await idle()
        expect(shown).toEqual([
          expect.objectContaining({ state: 'running', kind: 'steps', step: { id: 'a', index: 0, count: 3, base: true } }),
        ])
        expect(Object.keys(image()?.outputs ?? {})).toEqual(['a', 'b', 'c'])
        const read = image()?.outputs['c']?.asset
        expect(runs()).toEqual([
          expect.objectContaining({
            kind: 'steps',
            message: '尚未涂抹需要重绘的区域',
            step: { id: 'd', input: read, call: callOf(blocked) },
          }),
        ])
      })

      it('shows as a run of steps while its steps are being checked, so the budget gate does not weigh the stored picture again', async () => {
        let release = () => {}
        let checking = false
        const steps = stepsOf()
        const held: SessionBackends = {
          ...backends,
          steps: {
            ...steps,
            check: async (job) => {
              checking = true
              await new Promise<void>((resolve) => (release = resolve))
              return steps.check(job)
            },
          },
        }
        const { session, id, idle } = await edited([step('a')], {}, held)
        session.generate([id])
        await vi.waitUntil(() => checking)
        const shown = session.runs.states()
        release()
        await idle()
        expect(shown).toEqual([expect.objectContaining({ state: 'running', kind: 'steps' })])
      })

      it('is refused by the budget gate before the picture is made when its priced steps take it past the budget', async () => {
        const { session, id, idle, image } = await edited([step('u', PAID)], { model: 'moss-image-sft' })
        const ask = vi.fn(async () => ({ action: 'decline' }) as const)
        const spend = new SpendGate({ session: () => session, budget: () => yuan(0.4), ask, warn: (m) => expect.fail(m) })
        await expect(spend.run({ actor: 'user', kind: 'generate', nodes: [id] })).rejects.toMatchObject({ code: 'refused' })
        await idle()
        expect([ask.mock.calls.length, image()?.results.length, edits]).toEqual([1, 1, []])
      })

      it.each([
        ['what the picture cost', 'cloud', 0.25, 0.55],
        ['the picture’s own call at a price nobody knows', 'open', 0.25, 0.5],
        ['the picture’s part of it when it cost more than that', 'cloud', 0.1, 0.5],
      ])('hands the steps what the budget gate approved for the run less %s, so the person is asked once', async (_, model, each, left) => {
        price = each
        const { session, id, idle, image } = await edited([step('u', PAID)], { model })
        const ask = vi.fn(async () => ({ action: 'accept', values: {} }) as const)
        const spend = new SpendGate({ session: () => session, budget: () => yuan(0.4), ask, warn: (m) => expect.fail(m) })
        await spend.run(pressed(id, model === 'open' ? undefined : each))
        await idle()
        // Weighed at `each` for the picture of `cloud` and ¥0.5 for the step; the picture cost ¥0.2.
        expect([ask.mock.calls.length, weighed, image()?.outputs['u']?.made.step.kind]).toEqual([
          1,
          { cost: [yuan(left)], unpriced: [] },
          PAID,
        ])
      })

      it('weighs it as its steps still to run once the picture is stored, so another run within the budget is not asked about', async () => {
        const stalling: SessionBackends = {
          ...backends,
          steps: { ...stepsOf(), run: (_, hooks) => new Promise((_, reject) => hooks.signal.addEventListener('abort', reject)) },
        }
        const { session, id, create } = await edited([step('u', PAID)], { model: 'cloud' }, stalling)
        const other = create(params({ count: 1, model: 'cloud' }))
        const ask = vi.fn(async () => ({ action: 'decline' }) as const)
        const spend = new SpendGate({ session: () => session, budget: () => yuan(1.2), ask, warn: (m) => expect.fail(m) })
        await spend.run(pressed(id, 0.25))
        await vi.waitUntil(() => session.runs.states().some((r) => r.node === id && r.kind === 'steps'))
        // ¥0.4 spent on two pictures, ¥0.5 to come for the step and ¥0.25 for the other picture: within ¥1.2, unless the
        // stored picture is weighed again at ¥0.25.
        await spend.run(pressed(other, 0.25))
        expect(ask).not.toHaveBeenCalled()
      })

      it('does not add the new picture twice when the app quits during its steps and the run is picked up', async () => {
        const editing = Promise.withResolvers<void>()
        const stalling: SessionBackends = {
          ...backends,
          steps: {
            ...stepsOf(),
            run: (_, hooks) =>
              new Promise((_, reject) => {
                hooks.signal.addEventListener('abort', reject)
                editing.resolve()
              }),
          },
        }
        const first = await edited([step('a')], {}, stalling)
        first.session.generate([first.id])
        await editing.promise
        expect(first.image()?.results).toHaveLength(2)
        await first.session.close(true)
        const { session, idle } = await open()
        session.resume()
        await idle()
        expect(readImage(session.bus.document.nodes[first.id])?.results).toHaveLength(2)
      })
    })

    it('runs a video’s steps on the video and shows the video a step makes, with its length, rate and poster', async () => {
      const read: StepInput[] = []
      const trim: MakeStep = async (s, input) => {
        read.push(input)
        const poster = join(dir, 'poster.png')
        await writeFile(poster, picture())
        return {
          made: { outputs: [{ path: await mp4('cut.mp4', 48), kind: 'video', width: 96, height: 64, duration: 4, fps: 24, poster }] },
          spent: [],
        }
      }
      const { session, create, idle } = await open(APP_NODE_TYPES, { ...backends, steps: stepsOf(trim) })
      const clip = await session.project.putFile(await mp4('clip.mp4', 96))
      const video = { kind: 'video' as const, asset: clip, width: 96, height: 64, duration: 4, fps: 24 }
      const id = create({ ...params({ output: 'video' }), results: [video] })
      session.execute({ command: 'image.setSteps', args: { id, steps: [step('a')] } }, undefined)
      session.runSteps(id)
      await idle()
      expect(read).toEqual([video])
      const p = readImage(session.bus.document.nodes[id])!
      expect(p.outputs['a']).toMatchObject({ kind: 'video', asset: expect.stringMatching(/\.mp4$/), duration: 2, fps: 24 })
      expect(p.outputs['a']?.poster).toMatch(/\.png$/)
      expect(shownResult(p)).toBe(p.outputs['a'])
    })
  })

  it("selecting an object, on the model the person chose, stores the segment task's output as a gray mask the picture's size", async () => {
    let asked: { on?: string | undefined; model?: string | undefined; media?: string[]; points?: JobState } = {}
    // The backend answers at half size, in colour, its left half white and its right half white but transparent.
    const segment: SessionBackends['task'] = async (call, out) => {
      asked = { on: call.on, model: call.model, media: call.media ?? [], points: call.params?.['points'] ?? null }
      const file = join(out, 'mask.png')
      const rgba = Buffer.alloc(20 * 15 * 4, 255)
      for (let y = 0; y < 15; y++) for (let x = 10; x < 20; x++) rgba[(y * 20 + x) * 4 + 3] = 0
      await sharp(rgba, { raw: { width: 20, height: 15, channels: 4 } })
        .png()
        .toFile(file)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 20, height: 15 }] }
    }
    const { session } = await open(APP_NODE_TYPES, { ...backends, task: segment })
    const asset = await photo(session)
    const mask = await session.selectObject(
      asset,
      [
        { x: 0.25, y: 0.5, include: true },
        { x: 0.75, y: 0.5, include: false },
      ],
      (spend) => spend.spend(),
      undefined,
      { on: 'fal', model: 'cloud:fal:sam', prices: [] },
    )
    expect(asked).toEqual({
      on: 'fal',
      model: 'cloud:fal:sam',
      media: [session.project.assetPath(asset)],
      points: [
        { x: 10, y: 15, include: true },
        { x: 30, y: 15, include: false },
      ],
    })
    const file = session.project.assetPath(mask as string)!
    expect(await sharp(file).metadata()).toMatchObject({ width: 40, height: 30, channels: 1 })
    const data = await sharp(file).toColourspace('b-w').raw().toBuffer()
    expect([data[15 * 40 + 5], data[15 * 40 + 35]]).toEqual([255, 0])
  })

  it.each([
    ['puts what it cost in the ledger once the person agrees', 'accept', yuan(0.6), 1, [yuan(0.6)]],
    ['puts its estimate in the ledger once they agree, when the model does not say what it cost', 'accept', undefined, 1, [yuan(0.5)]],
    ['selects nothing when they decline', 'decline', yuan(0.6), 0, []],
  ] as const)('a selection on a model that charges past the budget asks first, and %s', async (_, answer, cost, selects, spent) => {
    const segment = vi.fn<SessionBackends['task']>(async (_call, out) => {
      const file = join(out, 'mask.png')
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#fff' } })
        .png()
        .toFile(file)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 40, height: 30 }], ...(cost ? { cost } : {}) }
    })
    const priced = { ...backends, task: segment, checkTask: async () => ({ ok: true as const, cost: yuan(0.5) }) }
    const { session } = await open(APP_NODE_TYPES, priced)
    const ask = vi.fn(async () => (answer === 'accept' ? { action: answer, values: {} } : { action: answer }))
    const spend = new SpendGate({ session: () => session, budget: () => yuan(0.4), ask, warn: (m) => expect.fail(m) })
    const selected = session.selectObject(
      await photo(session),
      [{ x: 0.5, y: 0.5, include: true }],
      (s) => spend.run({ ...s, actor: 'user' }),
      undefined,
    )
    expect(
      await selected.then(
        () => 'mask',
        (error: { code: string }) => error.code,
      ),
    ).toBe(selects ? 'mask' : 'refused')
    expect([ask.mock.calls.length, segment.mock.calls.length]).toEqual([1, selects])
    expect(spend.spent(OWNER)).toEqual(spent)
  })

  it('a selection an agent has a platform make at a price nobody knows waits for the person’s yes', async () => {
    const task = vi.fn<SessionBackends['task']>()
    const checkTask = async () => ({ ok: true, unpriced: [{ ...OPEN, task: 'segment' }] })
    const { session } = await open(APP_NODE_TYPES, { ...backends, task, checkTask })
    const ask = vi.fn(async () => ({ action: 'decline' as const }))
    const spend = new SpendGate({ session: () => session, budget: () => null, ask, warn: (m) => expect.fail(m) })
    const pay = (s: Spend) => spend.run({ ...s, actor: 'external:a' })
    const point = { x: 0.5, y: 0.5, include: true }
    const selected = session.selectObject(await photo(session), [point], pay, undefined, { on: 'fal', model: 'open', prices: [] })
    await expect(selected).rejects.toMatchObject({ code: 'refused' })
    expect([ask.mock.calls.length, task.mock.calls.length]).toEqual([1, 0])
  })

  it.each<[string, Actor, number | null, number, 'start' | 'crash', boolean, string]>([
    ['an agent with nothing to spend at the app’s start', 'agent:a', null, 3, 'start', true, '预计花费 US$1.80。'],
    ['an agent with nothing to spend at the app’s start', 'agent:a', null, 3, 'start', false, 'fal 启动中，请稍后再试'],
    [
      'the person right after it crashed, with a budget that has no room for it',
      ...(['user', 0.5, 1, 'crash', true, '生成后，本项目的花费预计达到 US$0.60，超出预算 US$0.50。'] as const),
    ],
    ['the person right after it crashed, with a budget', 'user', 0.5, 1, 'crash', false, 'fal 启动中，请稍后再试'],
  ])('orders nothing unweighed from a platform still starting: %s', async (_, actor, budget, pictures, since, comes, told) => {
    const engines = await RequestFolders.create()
    const real = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      engines,
    )
    const generate = vi.fn(() => Promise.reject(new Error('nothing was to be ordered')))
    const cost = { amount: 0.6, currency: 'USD' }
    const check = async () => ({ ok: true, cost })
    real.attach([{ id: 'fal', name: 'fal', plugin: 'f', version: '1.0.0' }], { check, generate } as unknown as BackendCalls)
    const paint = { id: 'paint', name: 'Paint', tiers: ['high'], capabilities: ['text-to-image' as const], prices: [perRun(cost)] }
    const up = () => real.catalog('fal', { ...nothing(''), ready: true, cloud: true, models: [paint] })
    if (since === 'crash') {
      up()
      real.restarting('fal')
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, {
      ...backends,
      runner: (assetPath) => real.runner(assetPath),
      check: (job, assetPath) => real.check(job, assetPath),
      listed: (job) => real.listed(job),
      unpriced: (job) => real.unpriced(job),
      priceable: (asked, signal) => real.priceable(asked, signal),
      blocked: (recipe, account) => real.blocked(recipe, account),
    })
    const asked: string[] = []
    const spend = new SpendGate({
      session: () => session,
      budget: () => (budget === null ? null : { amount: budget, currency: 'USD' }),
      ask: async ({ message }) => (asked.push(message ?? ''), { action: 'decline' }),
      warn: (m) => expect.fail(m),
    })
    const nodes = Array.from({ length: pictures }, () => create(params({ model: 'cloud:fal:paint', count: 1 })))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const prices = Object.fromEntries(nodes.map((id) => [id, { cost }]))
    const refused = spend.run({ actor, kind: 'generate', nodes, prices }).then(
      () => 'started',
      (error: Error) => error.message,
    )
    await vi.advanceTimersByTimeAsync(1_000)
    const early = asked.length + session.runs.states().length
    if (comes) up()
    else await vi.advanceTimersByTimeAsync(30_000)
    const why = await refused
    await idle()
    expect({ early, asked, why, ordered: generate.mock.calls.length }).toEqual({
      early: 0,
      ...(comes ? { asked: [told], why: '未生成：没有同意这笔花费' } : { asked: [], why: told }),
      ordered: 0,
    })
    await engines.close()
  })

  const cents = (n: number): Price => ({ amount: n / 100, currency: 'USD', tier: 'standard', per: 'run' })
  describe.each([
    ['still starting at the click', true],
    ['there already', false],
  ])('a selection on a platform %s', (_, starting) => {
    it.each<[string, Price[], number | null, string | undefined, Price[]?, number?]>([
      ['at the price the person agreed to is paid', [cents(4)], null, undefined],
      ['at that price is weighed first with a budget', [cents(4)], 1, undefined],
      ['at less than that is paid', [cents(9)], null, undefined],
      ['that had no price then is refused with the one it has', [], null, '重试约 US$0.04。运行前未显示「fal」的价格'],
      ['at 2 % more than that is paid', [cents(3.95)], null, undefined],
      ['that asks more by now is refused with its price', [cents(3)], null, '重试约 US$0.04。「fal」的价格已更改'],
      ['that asks more is refused with a budget too, which has room for it', [cents(3)], 1, '重试约 US$0.04。「fal」的价格已更改'],
      ['that asks more is refused past the budget too, with no question first', [cents(3)], 0.01, '重试约 US$0.04。「fal」的价格已更改'],
      ['that has no price any more is refused', [cents(3)], null, '重试约 US$0.04。「fal」的价格已更改', []],
      ['whose check alone names a price is refused with it', [], null, '重试约 US$0.04。运行前未显示「fal」的价格', []],
      [
        'whose check alone names a price is paid once the person agreed to that',
        [perRun({ amount: 0.04, currency: 'USD' })],
        1,
        undefined,
        [],
      ],
      ['that no check names a price of any more is refused', [cents(4)], null, '重试按其价格计费。「fal」现在价格未知', [], 0],
      ['at a price nobody knew then or now is paid', [], null, undefined, [], 0],
    ])('%s', async (_, agreed, budget, refused, prices = [cents(4)], told = 4) => {
      const engines = await RequestFolders.create()
      const real = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        engines,
      )
      const generate = vi.fn(async (_backend: string, { dir: out }: GenerateRequest) => {
        const file = join(out, 'mask.png')
        await sharp({ create: { width: 40, height: 30, channels: 3, background: '#fff' } })
          .png()
          .toFile(file)
        return { outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: 40, height: 30 }] }
      })
      const cost = told ? { cost: { amount: told / 100, currency: 'USD' } } : {}
      const check = async () => ({ ok: true, ...cost })
      real.attach([{ id: 'fal', name: 'fal', plugin: 'f', version: '1.0.0' }], { check, generate } as unknown as BackendCalls)
      const sam = { id: 'sam', name: 'SAM', tiers: ['standard'], capabilities: ['segment' as const], prices }
      /** What `waits`, on which the platform says what it runs. */
      const started = <T>(waits: Promise<T>): Promise<T> => {
        real.catalog('fal', { ...nothing(''), ready: true, cloud: true, models: [sam] })
        return waits
      }
      if (!starting) await started(Promise.resolve())
      const { session } = await open(APP_NODE_TYPES, {
        ...backends,
        task: (call, out, signal, pay) => started(real.task(call, out, signal, () => {}, pay)),
        checkTask: (call) => real.checkTask(call),
        priceable: (asked, signal) => started(real.priceable(asked, signal)),
      })
      const spend = new SpendGate({
        session: () => session,
        budget: () => (budget === null ? null : { amount: budget, currency: 'USD' }),
        ask: () => expect.fail('nothing was to be asked'),
        warn: (m) => expect.fail(m),
      })
      const place = { on: 'fal', model: 'cloud:fal:sam', prices: agreed }
      const pay = (s: Spend) => spend.run({ ...s, actor: 'user' })
      const selected = await session.selectObject(await photo(session), [{ x: 0.5, y: 0.5, include: true }], pay, undefined, place)
      const answer = typeof selected === 'string' ? undefined : selected
      const held = refused === undefined ? undefined : { why: refused, ...cost }
      expect([answer, generate.mock.calls.length]).toEqual([held, held ? 0 : 1])
      await engines.close()
    })
  })

  /** The model that selects here, and its engine. */
  const SAM = { model: 'sam', on: 'onnx' }

  it.each([
    ['an engine of this machine that charges nothing is asked, on the model that will answer', { ok: true, here: SAM }, [SAM]],
    ['one whose price comes to nothing is too', { ok: true, cost: yuan(0), here: SAM }, [SAM]],
    ['a platform or a remote machine is not', { ok: true }, []],
    ['nor is a model with a price', { ok: true, cost: yuan(0.5), here: SAM }, []],
  ])('of a look at a picture before the first click, %s', async (_, checked, places) => {
    const task = vi.fn<SessionBackends['task']>(async () => ({ outputs: [] }))
    const { session } = await open(APP_NODE_TYPES, { ...backends, task, checkTask: async () => checked })
    const mask = await session.selectObject(await photo(session), [], () => expect.fail('nothing was to be paid'), undefined)
    expect({ mask, asked: task.mock.calls.map(([{ model, on, params }]) => ({ model, on, params })) }).toEqual({
      mask: null,
      asked: places.map((place) => ({ ...place, params: { points: [] } })),
    })
  })

  it.each([
    ['ends that person’s one before it, whose answer nobody waits for', 'ann', [true, false]],
    ['leaves another person’s alone', 'bob', [false, false]],
  ])('a look at a picture %s', async (_, second, ended) => {
    const looks: AbortSignal[] = []
    let answer = () => {}
    const task: SessionBackends['task'] = (_call, _dir, signal) => {
      looks.push(signal!)
      if (looks.length > 1) return Promise.resolve({ outputs: [] })
      return new Promise((resolve, reject) => {
        answer = () => resolve({ outputs: [] })
        signal!.addEventListener('abort', () => reject(new Error('cancelled')))
      })
    }
    const { session } = await open(APP_NODE_TYPES, { ...backends, task, checkTask: async () => ({ ok: true, here: SAM }) })
    const asset = await photo(session)
    const look = (id: string) => session.selectObject(asset, [], () => expect.fail('nothing was to be paid'), { id, name: id })
    const first = look('ann')
    await vi.waitFor(() => expect(looks).toHaveLength(1))
    expect(await look(second)).toBeNull()
    expect(looks.map((signal) => signal.aborted)).toEqual(ended)
    answer()
    expect(await first).toBeNull()
  })

  it('saves every change to the project folder', async () => {
    const { session, create } = await open()
    const id = create(params())
    await session.flush()
    expect((await Project.open(dir, 'p', '0.1.0')).document.nodes[id]?.type).toBe(IMAGE)
  })
})

describe('a layout input that is a photo', () => {
  /** `backends` with an engine that reads depth: the files it read, and the layout each run was sent. */
  function reading() {
    const read: string[] = []
    const sent: (string | undefined)[] = []
    const using: SessionBackends = {
      ...backends,
      task: async (call, out) => {
        read.push(...(call.media ?? []))
        const file = join(out, 'depth.png')
        await sharp({ create: { width: 20, height: 15, channels: 3, background: '#888' } })
          .png()
          .toFile(file)
        return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 20, height: 15 }] }
      },
      checkTask: async () => ({ ok: true }),
      runner: (assetPath) => ({
        generate: (job, hooks) => {
          sent.push(job.inputs.find((i) => i.role === 'control')?.asset)
          return backends.runner(assetPath).generate(job, hooks)
        },
      }),
    }
    return { using, read, sent }
  }

  /** A picture whose layout input is a photo, by the asset of that, which its recipe takes for what `control` says. */
  async function laidOut({ session, create }: Awaited<ReturnType<typeof open>>, control: Partial<Recipe['control']> = { from: 'picture' }) {
    const asset = await photo(session)
    const source = create({ ...params(), results: [{ asset, width: 40, height: 30 }] })
    const id = create(params({ count: 1, control: { ...params().recipe!.control, ...control } }))
    session.execute(
      { command: 'edge.connect', args: { from: { node: source, port: 'image' }, to: { node: id, port: 'control' } } },
      undefined,
    )
    return { asset, source, id }
  }

  it('redraws a control source at output size after restart, keeping the original picture in history', async () => {
    const { using, sent } = reading()
    const first = await open(APP_NODE_TYPES, using)
    const asset = await photo(first.session)
    const drawing = { kind: 'scribble' as const, strokes: [{ points: [{ x: 0.5, y: 0.5 }], diameter: 0.1, erase: false }] }
    const source = first.create({ ...params(), results: [{ asset, width: 40, height: 30, drawing }] })
    const id = first.create(
      params({ count: 1, width: 256, height: 128, control: { ...params().recipe!.control, kind: 'scribble', from: 'map' } }),
    )
    first.session.execute(
      { command: 'edge.connect', args: { from: { node: source, port: 'image' }, to: { node: id, port: 'control' } } },
      undefined,
    )
    await first.session.flush()
    const { session, idle } = await open(APP_NODE_TYPES, using)
    session.generate([id])
    await idle()
    const map = sharp(session.project.assetPath(sent[0]!)!)
    expect(await map.metadata()).toMatchObject({ width: 256, height: 128 })
    const pixels = await map.removeAlpha().raw().toBuffer()
    expect([pixels[0], pixels[(64 * 256 + 128) * 3]]).toEqual([0, 255])
    expect(readImage(session.bus.document.nodes[id])?.results[0]?.made?.inputs).toMatchObject([{ asset, node: source }])
    expect(freshness(session.bus.document, id)).toBe('fresh')
  })
  it('is followed by its depth, read once for every run there is, after a restart too, while the result names the photo', async () => {
    const { using, read, sent } = reading()
    const first = await open(APP_NODE_TYPES, using)
    const { asset, id } = await laidOut(first)
    first.session.generate([id])
    await first.idle()
    await first.session.flush()
    const { session, idle } = await open(APP_NODE_TYPES, using)
    session.generate([id])
    await idle()
    const map = await session.depthMap(asset, undefined)
    expect(await sharp(session.project.assetPath(map)!).metadata()).toMatchObject({ width: 40, height: 30, channels: 1 })
    expect({ read, sent, fresh: freshness(session.bus.document, id) }).toEqual({
      read: [session.project.assetPath(asset)],
      sent: [map, map],
      fresh: 'fresh',
    })
  })

  it.each<[string, Partial<Recipe['control']>]>([
    ['in a recipe from before, which does not say what it is', {}],
    ['said to be a map', { from: 'map' }],
    ['for another kind of control', { from: 'picture', kind: 'color' }],
  ])('is sent as it is %s', async (_, control) => {
    const { using, read, sent } = reading()
    const opened = await open(APP_NODE_TYPES, using)
    const { asset, id } = await laidOut(opened, control)
    opened.session.generate([id])
    await opened.idle()
    expect({ read, sent }).toEqual({ read: [], sent: [asset] })
  })

  it('keeps its picture from running, and says why, while no engine can read its depth, unless that was read before', async () => {
    const reason = '没有能生成深度图的模型：在「引擎与平台」中安装引擎'
    const { using } = reading()
    let able = false
    const opened = await open(APP_NODE_TYPES, {
      ...using,
      checkTask: async () => (able ? { ok: true } : { ok: false, reason }),
      task: (...asked) => (able ? using.task(...asked) : Promise.reject(new Error(reason))),
    })
    const { session, idle, runs } = opened
    const { asset, id } = await laidOut(opened)
    const refused = await session.check(id, undefined)
    session.generate([id])
    await idle()
    expect([refused, runs()]).toEqual([{ ok: false, reason }, [{ node: id, state: 'failed', kind: 'generate', message: reason }]])
    able = true
    await session.depthMap(asset, undefined)
    able = false
    expect(await session.check(id, undefined)).toMatchObject({ ok: true })
  })

  it('has a run say that its depth is being read, and end at once when it is stopped meanwhile', async () => {
    const opened = await open(APP_NODE_TYPES, { ...reading().using, task: () => new Promise(() => undefined) })
    const { id } = await laidOut(opened)
    opened.session.generate([id])
    await vi.waitFor(() => expect(opened.reported.flat()).toContainEqual(expect.objectContaining({ phase: '生成深度图' })))
    opened.session.runs.cancel(id)
    await opened.idle()
    expect(opened.runs()).toEqual([])
  })

  it('has its depth read once for two who ask together, and again when the file of the map is gone', async () => {
    const { using, read } = reading()
    const { session } = await open(APP_NODE_TYPES, using)
    const asset = await photo(session)
    const [map, same] = await Promise.all([session.depthMap(asset, undefined), session.depthMap(asset, undefined)])
    expect([same, read.length]).toEqual([map, 1])
    await rm(session.project.assetPath(map)!)
    expect([await session.depthMap(asset, undefined), read.length]).toEqual([map, 2])
  })

  it('has the file of its depth map count as used for as long as the photo is', async () => {
    const opened = await open(APP_NODE_TYPES, reading().using)
    const { session } = opened
    const { asset, source } = await laidOut(opened)
    const map = await session.depthMap(asset, undefined)
    const unused = async () => (await session.unusedFiles([])).map((f) => f.name).sort()
    const before = await unused()
    session.execute({ command: 'node.delete', args: { ids: [source] } }, undefined)
    expect([before, await unused()]).toEqual([[], [asset, map].sort()])
  })
})

describe('Session.pipeline', () => {
  it('of a result tells what made it, its recipe and the pictures it was made from, rather than what the card runs now', async () => {
    const asked: Parameters<SessionBackends['pipeline']>[0][] = []
    const { session, create } = await open(undefined, {
      ...backends,
      pipeline: async (job) => {
        asked.push(job)
        return { request: {} as never, models: [] }
      },
    })
    const inputs = [{ role: 'reference' as const, node: 'gone', asset: `${'a'.repeat(64)}.png` }]
    const made = { recipe: params({ prompt: '海边' }).recipe!, inputs, seed: 3 }
    const id = create({ ...params({ count: 1 }), results: [{ asset: `${'b'.repeat(64)}.png`, width: 96, height: 64, made }] })
    await session.pipeline(id, undefined, 0)
    await session.pipeline(id, undefined)
    expect(asked.map((job) => [job.recipe.prompt, job.inputs])).toEqual([
      ['海边', inputs],
      ['雾中灯塔', []],
    ])
  })
})

describe('Session.fillRefs', () => {
  const file = (name: string, sha256: string, kind: ModelEntry['kind']): ModelEntry => ({
    id: `sha256:${sha256}`,
    sha256,
    path: `/models/${name}.safetensors`,
    copies: [],
    kind,
    format: 'safetensors',
    size: 1,
    modified: 0,
    downloaded: true,
    source: {},
    card: { name },
  })
  const downloaded = [file('base', 'b'.repeat(64), 'model'), file('ink', 'c'.repeat(64), 'lora'), file('grain', 'd'.repeat(64), 'lora')]
  const none = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  const choice = (id: string, name: string) => ({ id, name, file: `/models/${name}.safetensors` })
  /** What the backend offers: model `other` while it is `up`, and the downloaded files once they have `landed`. */
  const offering = (landed: boolean, up = true): Offering => ({
    capabilities: ['text-to-image'],
    ...none,
    models: [
      ...(up ? [{ id: 'local:other', name: 'Other', tiers: [], backend: 'local' }] : []),
      ...(landed ? [{ ...choice('local:base', 'base'), tiers: [], backend: 'local' }] : []),
    ],
    backends: [{ id: 'local', offers: { ...none, loras: landed ? [choice('lora:ink', 'ink'), choice('lora:grain', 'grain')] : [] } }],
  })
  /** A Civitai example's models, by the names it gave them and the hashes of the files queued for them. */
  const refs: ModelRef[] = [
    { kind: 'model', name: 'V5.1 (VAE)', sha256: 'b'.repeat(64) },
    { kind: 'lora', name: 'Ink Wash', sha256: 'c'.repeat(64), strength: 0.7 },
    { kind: 'lora', name: 'Film Grain', sha256: 'd'.repeat(64), strength: 0.4 },
  ]

  it('puts the downloaded model and LoRAs in place once a backend offers them, as no step to undo', async () => {
    const { session, create } = await open()
    const id = create(params({ model: 'V5.1 (VAE)', refs }))
    const history = session.history()
    session.fillRefs(offering(false), [])
    expect(readImage(session.bus.document.nodes[id])?.recipe?.model).toBe('V5.1 (VAE)')
    session.fillRefs(offering(true), downloaded)
    expect(readImage(session.bus.document.nodes[id])?.recipe).toMatchObject({
      model: 'local:base',
      loras: [
        { id: 'lora:ink', strength: 0.7 },
        { id: 'lora:grain', strength: 0.4 },
      ],
      refs: [],
    })
    expect(session.history()).toEqual(history)
  })

  it("keeps a recipe's field values its model's once the model's ref is put in place", async () => {
    // An exported recipe names a workflow model whose file has no hash by its name alone, and its values' model with it.
    const workflow = { id: 'workflow:/home/b/flows/山水.json', name: '山水', tiers: [], backend: 'local' }
    const { session, create } = await open()
    const id = create(
      params({
        model: '山水',
        refs: [{ kind: 'model', name: '山水' }],
        plugins: { comfyui: { '6.text': '远山' } },
        modelFields: { comfyui: { '6.text': { model: '山水', title: '正向提示词' } } },
      }),
    )
    session.fillRefs({ capabilities: ['text-to-image'], ...none, models: [workflow], backends: [{ id: 'local', offers: none }] }, [])
    const recipe = readImage(session.bus.document.nodes[id])?.recipe
    expect(recipe?.model).toBe(workflow.id)
    expect(recipe && currentValues(recipe)).toEqual({ comfyui: { '6.text': '远山' } })
  })

  it('keeps a model picked while the files downloaded, and adds only the LoRAs the recipe lacks', async () => {
    const { session, create } = await open()
    const id = create(params({ model: 'V5.1 (VAE)', refs }))
    session.execute(
      {
        command: 'image.setRecipe',
        args: { id, recipe: { model: 'local:other', loras: [{ id: 'lora:ink', strength: 1 }] } },
      },
      undefined,
    )
    session.fillRefs(offering(true), downloaded)
    expect(readImage(session.bus.document.nodes[id])?.recipe).toMatchObject({
      model: 'local:other',
      loras: [
        { id: 'lora:ink', strength: 1 },
        { id: 'lora:grain', strength: 0.4 },
      ],
    })
  })

  it('keeps a model picked while the files downloaded once no backend offers it any more', async () => {
    const { session, create } = await open()
    const id = create(params({ model: 'V5.1 (VAE)', refs }))
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { model: 'local:other' } } }, undefined)
    session.fillRefs(offering(true), downloaded)
    session.fillRefs(offering(true, false), downloaded)
    expect(readImage(session.bus.document.nodes[id])?.recipe?.model).toBe('local:other')
  })

  it('puts in place the folder a shared recipe lists as its model in another format', async () => {
    const folder = '/models/sdxl-diffusers'
    const diffusers: ModelEntry = { ...file('sdxl-diffusers', 'f'.repeat(64), 'model'), path: folder, format: 'folder' }
    const { session, create } = await open()
    const checkpoint = { kind: 'model' as const, name: 'SDXL base', sha256: 'a'.repeat(64), family: 'sdxl' }
    const id = create(params({ model: `sha256:${'a'.repeat(64)}`, refs: [{ ...checkpoint, alternates: [diffusers.id] }] }))
    const runs: Offering = {
      capabilities: ['text-to-image'],
      ...none,
      models: [{ id: diffusers.id, name: 'sdxl-diffusers', file: folder, tiers: [], backend: 'local' }],
    }
    session.fillRefs(runs, [diffusers])
    expect(readImage(session.bus.document.nodes[id])?.recipe).toMatchObject({ model: diffusers.id, refs: [] })
  })

  it('names a step model and a ControlNet an export named by their files’ names as the choices here, once every backend has reported', async () => {
    const u2net = '/models/rembg/u2net.onnx'
    const depth = 'path:/models/cn/depth.safetensors'
    const field = { type: 'model', title: '模型', task: 'remove-background' }
    let starting = true
    const { session, create } = await open(APP_NODE_TYPES, {
      ...backends,
      starting: () => starting,
      steps: {
        ...stepsOf(),
        contribution: () => ({ name: '抠图', needs: ['upscale'], settings: { model: field } }) as unknown as EditStepContribution,
      },
    })
    const here: Offering = {
      capabilities: ['text-to-image'],
      ...none,
      models: [
        { ...choice('local:base', 'base'), tiers: [], backend: 'local' },
        { id: u2net, name: 'U2Net', tiers: [], backend: 'local', capabilities: ['remove-background'] },
      ],
      backends: [{ id: 'local', offers: { ...none, controls: [{ id: depth, name: 'Depth', kinds: ['depth'] }] } }],
    }
    const { recipe, ...rest } = params({ model: 'local:base' })
    if (!recipe) throw new Error('no recipe')
    const id = create({
      ...rest,
      recipe: { ...recipe, control: { ...recipe.control, adapter: 'depth' } },
      steps: [{ id: 's', on: true, kind: FREE, version: 1, settings: { model: 'u2net.onnx' } }],
    })
    const named = () => {
      const p = readImage(session.bus.document.nodes[id])
      return [p?.steps[0]?.settings['model'], p?.recipe?.control.adapter]
    }
    session.fillRefs(here, downloaded)
    expect(named()).toEqual(['u2net.onnx', 'depth'])
    starting = false
    session.fillRefs(here, downloaded)
    expect(named()).toEqual([u2net, depth])
  })

  it('leaves a picture without refs as it is, though a backend offers a model of its name', async () => {
    const { session, create } = await open()
    const id = create(params({ model: 'base' }))
    session.fillRefs(offering(true), downloaded)
    expect(readImage(session.bus.document.nodes[id])?.recipe?.model).toBe('base')
  })
})

describe('Session.renameModels', () => {
  const SDXL = `sha256:${'a'.repeat(64)}`
  const VAE = `sha256:${'b'.repeat(64)}`
  const DEPTH = `sha256:${'d'.repeat(64)}`
  /** The ids recipes name models, LoRAs, VAEs and ControlNets by now, for the ids a backend once gave them. */
  const now = new Map([
    ['model sdxl.safetensors', SDXL],
    ['lora ink.safetensors', 'sha256:ink'],
    ['vae /models/vae/clear.safetensors', VAE],
    ['control /models/controlnet/depth.safetensors', DEPTH],
  ])
  const renaming: SessionBackends = { ...backends, current: (kind, id) => now.get(`${kind} ${id}`) }
  const made = `${'c'.repeat(64)}.png`

  it('names each picture’s models by their ids now, in its recipe and its results, so it stays current, as no step to undo', async () => {
    const { session, create } = await open(APP_NODE_TYPES, renaming)
    const { recipe, ...rest } = params({ model: 'sdxl.safetensors', loras: [{ id: 'ink.safetensors', strength: 0.5 }] })
    if (!recipe) throw new Error('no recipe')
    const provenance = {
      app: '0.1.0',
      backend: { id: 'comfyui', plugin: 'comfyui', version: '1.0.0' },
      models: [
        { kind: 'model' as const, id: 'sdxl.safetensors', name: 'SDXL' },
        { kind: 'lora' as const, id: 'ink.safetensors', name: 'Ink' },
        { kind: 'vae' as const, id: 'clear', name: '清透' },
      ],
    }
    const id = create({
      ...rest,
      recipe,
      results: [{ asset: made, width: 96, height: 64, made: { recipe, inputs: [], seed: 7, provenance } }],
    })
    const history = session.history()
    session.renameModels()
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.recipe).toMatchObject({ model: SDXL, loras: [{ id: 'sha256:ink', strength: 0.5 }] })
    expect(p?.results[0]?.made?.recipe).toEqual(p?.recipe)
    // The model it was made with is found by the recipe's id, to name it and its plugin when no backend offers it.
    expect(p?.results[0]?.made?.provenance?.models.map((m) => m.id)).toEqual([SDXL, 'sha256:ink', 'clear'])
    expect(freshness(session.bus.document, id)).toBe('fresh')
    expect(session.history()).toEqual(history)
  })

  it('names a picture’s VAE and ControlNet by their ids now, in its recipe and the provenance of its results', async () => {
    const { session, create } = await open(APP_NODE_TYPES, renaming)
    const { recipe: base, ...rest } = params({ model: SDXL, vae: '/models/vae/clear.safetensors' })
    if (!base) throw new Error('no recipe')
    const recipe = { ...base, control: { ...base.control, adapter: '/models/controlnet/depth.safetensors' } }
    const provenance = {
      app: '0.1.0',
      backend: { id: 'moss', plugin: 'moss', version: '1.0.0' },
      models: [
        { kind: 'vae' as const, id: '/models/vae/clear.safetensors', name: '清透' },
        { kind: 'control' as const, id: '/models/controlnet/depth.safetensors', name: '深度' },
      ],
    }
    const id = create({
      ...rest,
      recipe,
      results: [{ asset: made, width: 96, height: 64, made: { recipe, inputs: [], seed: 7, provenance } }],
    })
    session.renameModels()
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.recipe).toMatchObject({ vae: VAE, control: { adapter: DEPTH } })
    expect(p?.results[0]?.made?.recipe).toEqual(p?.recipe)
    expect(p?.results[0]?.made?.provenance?.models.map((m) => m.id)).toEqual([VAE, DEPTH])
  })

  it('opens a stored picture and video with the steps and CFG they were saved with, whatever their model suggests now', async () => {
    const requests = await RequestFolders.create()
    const own = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    own.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    const lists = { vaes: [], loras: [], samplers: ['euler'], schedulers: [], controls: [] }
    const file = { id: 'old', name: 'Old', tiers: [], file: '/m/old', family: 'sdxl' }
    own.catalog('local', { ready: true, capabilities: ['text-to-image', 'text-to-video'], ...lists, models: [file] })
    own.libraryModels([
      {
        ...{ id: SDXL, sha256: 'a'.repeat(64), path: '/m/old', copies: [], kind: 'model', format: 'safetensors' },
        ...{ size: 1, modified: 0, downloaded: false, source: {}, card: { name: 'Old' } },
      },
    ])
    own.modelFamilies([{ id: 'sdxl', samplingDefaults: { steps: 40, cfg: 5 } }])
    expect(own.info(OWNER).models[0]).toMatchObject({ id: SDXL, samplingDefaults: { steps: 40, cfg: 5 } })
    const using: SessionBackends = { ...backends, current: (kind, id) => own.current(kind, id) }
    const first = await open(APP_NODE_TYPES, using)
    const saved = (['image', 'video'] as const).map((output) => {
      const p = params({ model: 'old', output, steps: 30, cfg: 3 })
      return { id: first.create(p), recipe: p.recipe }
    })
    await first.session.close()
    const { session } = await open(APP_NODE_TYPES, using)
    session.renameModels()
    for (const { id, recipe } of saved) expect(readImage(session.bus.document.nodes[id])?.recipe).toEqual({ ...recipe, model: SDXL })
  })

  it('leaves an id no backend has as it was, so the picture shows the model it needs', async () => {
    const { session, create } = await open(APP_NODE_TYPES, renaming)
    const id = create(params({ model: 'gone.safetensors' }))
    const before = session.bus.document
    session.renameModels()
    expect(readImage(session.bus.document.nodes[id])?.recipe?.model).toBe('gone.safetensors')
    expect(session.bus.document).toBe(before)
  })

  it.each([
    ['names by its id now a model', 'sdxl.safetensors', SDXL],
    ['leaves as it was a model no backend has', 'gone.safetensors', 'gone.safetensors'],
  ])('%s that an edit step and its output name, keeping the output current', async (_, model, renamed) => {
    const field = { type: 'model', title: '模型', task: 'upscale' }
    const steps = {
      ...stepsOf(),
      contribution: () => ({ name: '放大', needs: ['upscale'], settings: { model: field } }) as unknown as EditStepContribution,
    }
    const { session, create } = await open(APP_NODE_TYPES, { ...renaming, steps })
    const { recipe, ...rest } = params()
    if (!recipe) throw new Error('no recipe')
    const call = { kind: PAID, version: 1, settings: { model } }
    const id = create({
      ...rest,
      recipe,
      results: [{ asset: made, width: 96, height: 64, made: { recipe, inputs: [], seed: 7 } }],
      steps: [{ id: 's', on: true, ...call }],
      outputs: { s: { asset: `${'d'.repeat(64)}.png`, width: 96, height: 64, made: { input: made, step: call } } },
    })
    session.renameModels()
    const p = readImage(session.bus.document.nodes[id])!
    expect(p.steps[0]?.settings['model']).toBe(renamed)
    expect(p.outputs['s']?.made.step.settings['model']).toBe(renamed)
    expect(stepChain(p).map((l) => l.fresh)).toEqual([true])
  })

  it.each(['steps', 'generate'] as const)('a run (%s) makes each step once whose model has its former id again', async (kind) => {
    const field = { type: 'model', title: '模型', task: 'upscale' }
    const contribution = () => ({ name: '放大', needs: [], settings: { model: field } }) as unknown as EditStepContribution
    const { session, create, idle } = await open(APP_NODE_TYPES, { ...renaming, steps: { ...stepsOf(), contribution } })
    const steps = ['a', 'b'].map((id) => ({ id, on: true, kind: PAID, version: 1, settings: { model: 'sdxl.safetensors' } }))
    // As an undo brings back a card deleted before the ids were brought up to date.
    const id = create({ ...params({ count: 1 }), results: [{ asset: await photo(session), width: 96, height: 64 }], steps })
    if (kind === 'steps') session.runSteps(id)
    else session.generate([id])
    await idle()
    session.runSteps(id)
    await idle()
    expect(edits.map((e) => e.split('<')[0])).toEqual(['a', 'b'])
  })

  it('keeps a result current whose model’s id changed while it ran', async () => {
    const OLD = 'path:/models/sdxl.safetensors'
    const ids = new Map<string, string>()
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    let release!: () => void
    const hashed = new Promise<void>((resolve) => (release = resolve))
    const using: SessionBackends = {
      ...backends,
      current: (kind, id) => ids.get(`${kind} ${id}`),
      runner: (assetPath) => ({
        generate: async (job, hooks) => {
          started()
          await hashed
          await backends.runner(assetPath).generate(job, hooks)
        },
      }),
    }
    const { session, create, idle } = await open(APP_NODE_TYPES, using)
    const id = create(params({ model: OLD, count: 1 }))
    session.generate([id])
    await running
    ids.set(`model ${OLD}`, SDXL)
    session.renameModels()
    release()
    await idle()
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.results[0]?.made?.recipe.model).toBe(SDXL)
    expect(freshness(session.bus.document, id)).toBe('fresh')
  })
  describe('ids that hold a path', () => {
    /** Where the server's owner, or the person who imported the project, keeps their files. */
    const ROOT = '/home/owner-7f3a/picreation'
    const H = 'e'.repeat(64)
    const V = 'f'.repeat(64)
    /** `p` with a result made with its recipe, whose provenance lists the VAE at `ROOT` with hash `V`. */
    const madeWithVae = (p: ImageParams): ImageParams => {
      const provenance = {
        app: '0.1.0',
        backend: { id: 'moss', plugin: 'moss', version: '1.0.0' },
        models: [{ kind: 'vae' as const, id: `${ROOT}/v.safetensors`, name: 'v', sha256: V }],
      }
      return { ...p, results: [{ asset: made, width: 96, height: 64, made: { recipe: p.recipe!, inputs: [], seed: 7, provenance } }] }
    }
    const lora = `path:${ROOT}/l.safetensors`
    const holding: [string, ImageParams, (p: ImageParams) => unknown, unknown][] = [
      [
        'a model by the hash a ref of its file’s name has',
        params({ model: `path:${ROOT}/m.safetensors`, refs: [{ kind: 'model', name: 'm', sha256: H }] }),
        (p) => p.recipe?.model,
        `sha256:${H}`,
      ],
      [
        'a LoRA no hash is known of by a ref of its file’s name alone',
        params({ loras: [{ id: lora, strength: 0.5 }] }),
        (p) => [p.recipe?.loras, p.recipe?.refs],
        [[], [{ kind: 'lora', name: 'l', strength: 0.5 }]],
      ],
      [
        'a VAE by the hash a result made with it lists, there too',
        madeWithVae(params({ vae: `${ROOT}/v.safetensors` })),
        (p) => [p.recipe?.vae, p.results[0]?.made?.provenance?.models[0]?.id],
        [`sha256:${V}`, `sha256:${V}`],
      ],
      [
        'a workflow by its file’s name, with a ref of that name',
        params({ model: `workflow:${ROOT}/flows/a.json` }),
        (p) => [p.recipe?.model, p.recipe?.refs],
        ['a', [{ kind: 'model', name: 'a' }]],
      ],
      [
        'a folder model by the folder’s whole name, dots and all',
        params({ model: `path:${ROOT}/FLUX.1-dev` }),
        (p) => p.recipe?.model,
        'FLUX.1-dev',
      ],
      [
        'a grid cell’s LoRA axis by the LoRA’s file’s name',
        { ...params({ loras: [{ id: lora, strength: 1 }] }), gridAxes: [{ kind: 'lora', id: lora }] },
        (p) => p.gridAxes,
        [{ kind: 'lora', id: 'l' }],
      ],
    ]

    it.each(holding)('names on a server’s kernel %s, so the project file holds no path', async (_, picture, read, named) => {
      const { session, create } = await open(APP_NODE_TYPES, backends, true)
      const id = create(picture)
      session.renameModels()
      await session.flush()
      expect(read(readImage(session.bus.document.nodes[id])!)).toEqual(named)
      expect(await readFile(join(dir, 'project.json'), 'utf8')).not.toContain(ROOT)
    })

    it.each(holding)('keeps on a single-user kernel %s as it was', async (_, picture) => {
      const { session, create } = await open(APP_NODE_TYPES, backends)
      create(picture)
      const before = session.bus.document
      session.renameModels()
      expect(session.bus.document).toBe(before)
    })

    it('names on a server’s kernel an id that holds a path only once every backend has reported', async () => {
      let starting = true
      const { session, create } = await open(APP_NODE_TYPES, { ...backends, starting: () => starting }, true)
      const model = `path:${ROOT}/m.safetensors`
      const id = create(params({ model }))
      const named = () => readImage(session.bus.document.nodes[id])!.recipe?.model
      session.renameModels()
      const whileStarting = named()
      starting = false
      session.renameModels()
      expect([whileStarting, named()]).toEqual([model, 'm'])
    })

    it('names a grid cell by its LoRA axis while the LoRA waits as a ref, and once a backend offers it, by the id it takes', async () => {
      const { session, create } = await open(APP_NODE_TYPES, backends, true)
      const id = create({ ...params({ loras: [{ id: lora, strength: 0.5 }] }), gridAxes: [{ kind: 'lora', id: lora }] })
      session.renameModels()
      const offering: Offering = {
        capabilities: ['text-to-image'],
        models: [{ id: 'moss-image-sft', name: 'MOSS', tiers: ['high'] }],
        vaes: [],
        loras: [{ id: 'lora:l', name: 'l', file: '/models/l.safetensors' }],
        samplers: [],
        schedulers: [],
        controls: [],
      }
      const names = { model: () => 'MOSS', lora: () => '线稿' }
      const named = () => {
        const p = readImage(session.bus.document.nodes[id])!
        return { name: cellName(p.recipe!, p.gridAxes!, offering, names), loras: p.recipe?.loras, axes: p.gridAxes }
      }
      const waiting = named()
      session.fillRefs(offering, [])
      expect({ waiting: waiting.name, offered: named() }).toEqual({
        waiting: '线稿 0.5',
        offered: { name: '线稿 0.5', loras: [{ id: 'lora:l', strength: 0.5 }], axes: [{ kind: 'lora', id: 'lora:l' }] },
      })
    })

    it('has a picture on a server lack, by its name, a LoRA no hash is known of', async () => {
      const { session, create } = await open(APP_NODE_TYPES, backends, true)
      const id = create(params({ loras: [{ id: lora, strength: 0.5 }] }))
      session.renameModels()
      const offering: Offering = {
        capabilities: ['text-to-image'],
        models: [{ id: 'moss-image-sft', name: 'MOSS', tiers: ['high'] }],
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls: [],
      }
      const ready = readiness(readImage(session.bus.document.nodes[id])!.recipe!, offering, [], [])
      expect(
        ready && 'needs' in ready ? ready.needs.map((n) => ('ref' in n ? `${n.kind} ${n.ref.name}` : JSON.stringify(n))) : ready,
      ).toEqual(['lora l'])
    })
  })
})

describe('a card of a shot, made with the people and places of the shot', () => {
  const file = (digit: string) => `${digit.repeat(64)}.png`
  const LIN = { name: '林夏', kind: 'character', notes: '短发，灰色风衣', avoid: '眼镜', pictures: [file('a')] }
  const DOCK = { name: '旧码头', kind: 'place', notes: '', avoid: '', pictures: [file('b')] }
  type Setting = typeof LIN
  const refs = (settings: Record<string, Setting>, version = 'v1') =>
    Object.keys(settings).map((entityId) => ({ entityId, revisionId: version }))

  /** A session whose backend offers the requested model with `able` and `limits`, with the requests it was sent. */
  async function shoot(
    able: string[] = ['text-to-image', 'text-to-video', 'references'],
    imageInputs: object = {},
    settings: Record<string, Setting> = { lin: LIN, dock: DOCK },
    own: Partial<Recipe> = { prompt: '' },
    submit?: (hooks: GenerateHooks) => Promise<void>,
  ) {
    const sent: GenerateRequest[] = []
    const checked: Job[] = []
    const model = {
      id: own.model ?? 'm',
      name: 'M',
      capabilities: able,
      tiers: [],
      imageInputs,
      ...(able.includes('image-to-video') && { creative: { motion: { mode: 'prompt' } } }),
    }
    const cloud = { ...model, id: 'cloud', name: 'Cloud', capabilities: ['text-to-image', 'references'] }
    const using: SessionBackends = {
      ...backends,
      offering: (account) => ({ models: account && model.id !== cloud.id ? [model, cloud] : [model], backends: [] }) as unknown as Offering,
      // The clip is priced per request; the image model charges by the pictures it receives.
      check: async (job) => {
        checked.push(job)
        return { ok: true, cost: yuan(job.recipe.output === 'video' && job.recipe.model === 'cloud' ? price : job.inputs.length) }
      },
      runner: (assetPath) => {
        const { generate, ...rest } = backends.runner(assetPath)
        return {
          ...rest,
          generate: async (job, hooks) => {
            sent.push(requestFor(job, 0, { controls: [] }, (asset) => asset, dir))
            if (submit) await submit(hooks)
            return generate(job, hooks)
          },
        }
      },
    }
    const opened = await open(undefined, using)
    const { session, create, idle } = opened
    const record = (id: string, type: string, params: object) => ({ id: filmId(type as 'shot', ...id.split('/')), params })
    const save = (...put: object[]) => {
      const outcome = session.execute({ command: 'film.save', args: { put, remove: [] } }, pageOf('a'))
      if (!outcome.ok) throw new Error(outcome.message)
    }
    const entity = (id: string, { name, kind, notes, avoid, pictures }: Setting, version = 'v1') => {
      const references = pictures.map((asset) => ({ asset, kind: 'image', name }))
      const revisions = [{ id: version, created: 1, notes, avoid, references, variant: '' }]
      return record(id, 'entity', { name, kind, revisions, current: version, created: 1 })
    }
    const empty = { number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
    save(
      record('episode-1', 'story', { title: '', script: '', shots: [{ id: 's1', action: '她走下舷梯', ...empty }] }),
      ...Object.entries(settings).map(([id, setting]) => entity(id, setting)),
      record('episode-1/s1', 'shot', { references: refs(settings) }),
    )
    const id = create({ ...params({ count: 1, model: 'm', tier: '', ...own }), shotId: 's1' })
    const at = () => readImage(session.bus.document.nodes[id])!
    const run = async () => {
      session.generate([id])
      await idle()
      return sent.at(-1)
    }
    const put = (args: object, command = 'image.setCast') => {
      const outcome = session.execute({ command, args: { id, ...args } }, undefined)
      if (!outcome.ok) throw new Error(outcome.message)
    }
    const fresh = () => freshness(session.bus.document, id)
    return { ...opened, id, at, run, put, fresh, save, entity, record, checked, using }
  }

  async function clipOrder(settings: Record<string, Setting> = {}, submit?: (hooks: GenerateHooks) => Promise<void>) {
    const shot = await shoot(
      ['image-to-video', 'references'],
      {},
      settings,
      { output: 'video', model: 'cloud', duration: 5, fps: 24, prompt: '' },
      submit,
    )
    const { session, id, create, save, record } = shot
    const results = [file('a'), file('b')].map((asset) => ({ asset, width: 96, height: 64 }))
    const node = create({ ...params(), recipe: null, shotId: 's1', results })
    save(record('episode-1/s1', 'shot', { references: refs(settings), card: id }))
    const connected = session.execute(
      { command: 'edge.connect', args: { from: { node, port: 'image' }, to: { node: id, port: 'first' } } },
      undefined,
    )
    if (!connected.ok) throw new Error(connected.message)
    const job = session.job(id, undefined)
    if (typeof job === 'string') throw new Error(job)
    const quote = await session.checkNew(job.recipe, [{ node, role: 'first' }], undefined, { shotId: 's1' })
    const start = (on = 'fal') => {
      const told = shownPriceSchema.parse({
        cost: quote.cost,
        video: { shot: 's1', first: { node, asset: file('a') }, on, key: quote.videoKey },
      })
      session.generate([id], undefined, { prices: { [id]: told } })
    }
    return { ...shot, node, start }
  }

  it.each([
    ['first frame', '镜头画面已更改'],
    ['location', '运行位置已更改'],
    ['length', '视频参数已更改'],
    ['model field', '视频参数已更改'],
    ['motion', '视频参数已更改'],
    ['prompt', '视频参数已更改'],
    ['negative', '视频参数已更改'],
    ['setting removed', '视频参数已更改'],
    ['setting picture replaced', '视频参数已更改'],
    ['slight price increase', '运行前显示的是 ¥0.25'],
    ['source attached', null],
    ['same price', null],
    ['discount', null],
  ] as const)('checks the terms of a queued storyboard video before it can charge for a clip: %s', async (change, refusal) => {
    const { session, id, create, idle, at, node, put, save, entity, start } = await clipOrder(
      change.startsWith('setting') ? { dock: DOCK } : {},
    )
    // A collaborator can edit the card before the kernel admits it or later, while another picture holds its lane.
    if (change === 'length') put({ recipe: { duration: 3 } }, 'image.setRecipe')
    if (change === 'model field') put({ recipe: { plugins: { workflow: { fast: true } } } }, 'image.setRecipe')
    if (change === 'setting removed') put({ entityId: 'dock' }, 'image.takeSettingOff')
    if (change === 'source attached')
      put({ recipe: { source: { model: 'cloud', plugin: 'flow', asset: `${'c'.repeat(64)}.json` } } }, 'image.setRecipe')
    session.generate([create(params({ count: 1 }))])
    start(change === 'location' ? 'another' : 'fal')
    if (change === 'prompt') put({ recipe: { prompt: '换到山顶' } }, 'image.setRecipe')
    if (change === 'negative') put({ recipe: { negative: '雨' } }, 'image.setRecipe')
    if (change === 'motion') {
      const motion = {
        subject: '纸船',
        points: [
          { x: 0, y: 0.8, t: 0 },
          { x: 0.8, y: 0.2, t: 1 },
        ],
      }
      put({ recipe: { creation: { motion } } }, 'image.setRecipe')
    }
    if (change === 'setting picture replaced') save(entity('dock', { ...DOCK, pictures: [file('c')] }))
    if (change === 'first frame') session.execute({ command: 'image.setCurrent', args: { id: node, index: 1 } }, undefined)
    if (change === 'slight price increase') price = 0.251
    if (change === 'discount') price = 0.2
    await idle()
    expect(at().results.length).toBe(refusal ? 0 : 1)
    expect(session.ledger.total()).toEqual(refusal ? [] : [yuan(0.2)])
    const failures = session.runs.states()
    expect(failures).toMatchObject(refusal ? [{ node: id, state: 'failed' }] : [])
    expect(at().results[0]?.made?.inputs).toEqual(refusal ? undefined : [{ role: 'first', node, asset: file('a') }])
    if (!refusal) return
    expect(failures[0]).toMatchObject({ message: expect.stringContaining(refusal) })
  })

  /** Quit with just the worker's key on disk. On return the model defaults to a different machine. */
  async function heldClip(waitForLane = false, accepted = false) {
    const uploading = Promise.withResolvers<void>()
    const { id, node, start, session, using } = await clipOrder({ dock: DOCK }, async (hooks) => {
      await hooks.submitted(0, { machine: 'remote', key: 'clip' })
      return new Promise<never>((_, reject) => {
        hooks.signal.addEventListener('abort', () => reject(hooks.signal.reason), { once: true })
        uploading.resolve()
      })
    })
    start()
    await uploading.promise
    await session.close(true)
    const lookups: string[] = []
    const cancelled: JobState[] = []
    class Worker {
      readonly #cancelled = cancelled

      async cancelMachine(_: string, state: JobState) {
        this.#cancelled.push(state)
      }

      async generate(job: Job, hooks: GenerateHooks) {
        const { state, machine } = hooks.from ?? {}
        if (machine?.collect) {
          lookups.push((state as { key: string }).key)
          if (!accepted) throw new Unsubmitted('远程机器尚未接收视频任务')
          hooks.progress({ fraction: 0.6, phase: '取回视频' })
          const file = await mp4('collected.mp4', 12)
          return hooks.made(0, {
            outputs: [{ kind: 'video', file, mime: 'video/mp4', width: 16, height: 16, duration: 0.5, fps: 24 }],
            cost: yuan(0.2),
          })
        }
        hooks.verifyVideo?.(job, 'fal')
        await backends.runner(() => null).generate(job, hooks)
      }
    }
    const original = { id: 'fal', plugin: 'test.original', version: '1' }
    const other = { id: 'another', plugin: 'test.other', machine: 'another', version: '2' }
    const remote: SessionBackends = {
      ...using,
      laneOf: () => laneAt(other),
      provenance: (_, sentTo) => ({ app: '1', backend: sentTo === original.id ? original : other, models: [] }),
      runner: () =>
        gpuRunner(new Worker(), {
          model: () => ({ cloud: false, machine: other.machine }),
          settings: () => [],
          gpu: () => ({ pressure: 'ok', devices: [], holders: [], others: [] }),
        }),
    }
    const reopen = async (hold = false) => {
      const next = await open(APP_NODE_TYPES, remote)
      const progress: RunState[] = []
      // The UI coalesces short progress reports; capture the queue's reports before they are throttled.
      const stop = next.session.runs.listen((runs) => progress.push(...runs))
      next.session.runs.hold(hold)
      next.session.resume()
      await next.session.runs.settled()
      stop()
      return { ...next, progress }
    }
    return { ...(await reopen(waitForLane)), id, node, lookups, cancelled, reopen }
  }

  it('schedules and credits the worker that accepted a clip, not the model’s new machine', async () => {
    const { id, session, progress, lookups } = await heldClip(false, true)
    expect(lookups).toEqual(['clip'])
    const running = progress.filter((run) => run.node === id && run.state === 'running')
    expect(running).toContainEqual(expect.objectContaining({ lane: { id: 'machine:remote', slots: 1 }, machine: 'remote' }))
    expect(running.every((run) => run.lane?.id === 'machine:remote')).toBe(true)
    expect(readImage(session.bus.document.nodes[id])?.results).toMatchObject([
      { kind: 'video', made: { provenance: { backend: { id: 'fal', plugin: 'test.original', version: '1' } } } },
    ])
    expect(session.ledger.total()).toEqual([yuan(0.2)])
  })

  it.each([
    ['same terms', null],
    ['first frame', '镜头画面已更改'],
    ['model field', '视频参数已更改'],
    ['setting', '视频参数已更改'],
    ['higher price', '运行前显示的是 ¥0.25'],
  ] as const)(
    'holds a machine clip with just a key across restarts, then checks the explicit continuation: %s',
    async (change, refusal) => {
      const first = await heldClip()
      const { id, node, lookups } = first
      const paused = [{ node: id, state: 'queued', paused: true, lane: { id: 'machine:remote', slots: 1 } }]
      expect(first.runs()).toMatchObject(paused)
      await first.session.close(true)
      const { session, runs, idle } = await first.reopen()
      expect(lookups).toEqual(['clip'])
      expect(runs()).toMatchObject(paused)
      expect(session.ledger.total()).toEqual([])
      if (change === 'first frame') session.execute({ command: 'image.setCurrent', args: { id: node, index: 1 } }, undefined)
      if (change === 'model field')
        session.execute({ command: 'image.setRecipe', args: { id, recipe: { plugins: { workflow: { fast: true } } } } }, undefined)
      if (change === 'setting') session.execute({ command: 'image.takeSettingOff', args: { id, entityId: 'dock' } }, undefined)
      if (change === 'higher price') price = 0.251
      session.continueRuns([id], undefined)
      await idle()
      const failures = runs()
      expect(failures).toMatchObject(refusal ? [{ node: id, state: 'failed' }] : [])
      expect(readImage(session.bus.document.nodes[id])?.results.length).toBe(refusal ? 0 : 1)
      expect(session.ledger.total()).toEqual(refusal ? [] : [yuan(0.2)])
      if (!refusal) return
      expect(failures[0]).toMatchObject({ message: expect.stringContaining(refusal) })
    },
  )

  it.each(['before lookup', 'after an empty lookup', 'after a second restart'])('cancels a retained machine key %s', async (when) => {
    const queued = when === 'before lookup'
    const { id, session, reopen, lookups, cancelled } = await heldClip(queued)
    let current = session
    if (when === 'after a second restart') {
      await current.close(true)
      current = (await reopen()).session
    }
    current.runs.cancel(id)
    await current.close(true)
    const after = await reopen()
    expect(cancelled).toEqual([{ machine: 'remote', key: 'clip' }])
    expect(lookups).toEqual(queued ? [] : ['clip'])
    expect([after.runs(), after.session.ledger.total()]).toEqual([[], []])
    expect(readImage(after.session.bus.document.nodes[id])?.results).toEqual([])
  })

  it.each(['refused', 'unanswered', 'accepted'] as const)('allows a provider retry only after a definite refusal (%s)', async (status) => {
    const { session, id, at, start, idle } = await clipOrder({}, async (hooks) => {
      const call = hooks.paid!(0, { backend: 'fal', plugin: 'test.fal', platform: 'fal' })
      await call.sending(yuan(0.25))
      if (status === 'refused') call.ended()
      if (status === 'accepted') await call.submitted({ job: 1 })
      try {
        await call.sending(yuan(0.25))
        await call.submitted({ job: 2 })
      } catch (error) {
        throw call.failed(error, error)
      }
    })
    start()
    await idle()
    expect(at().results.length).toBe(status === 'refused' ? 1 : 0)
    expect(session.ledger.total()).toEqual(status === 'refused' ? [yuan(0.2)] : [])
    const pending = status === 'refused' ? [] : [{ node: id, status: status === 'accepted' ? 'lost' : 'unknown' }]
    expect(session.openRequests(OWNER)).toMatchObject(pending)
  })

  it('sends their pictures, what they look like and what they are to be without', async () => {
    const { run, at, fresh } = await shoot()
    const { prompt, negative, references } = (await run())!
    expect({ prompt, negative, references }).toEqual({
      prompt: '她走下舷梯。林夏：短发，灰色风衣。',
      negative: '眼镜',
      references: [file('a'), file('b')],
    })
    expect(at().results[0]?.made).toMatchObject({
      inputs: [
        { role: 'reference', node: 'entity/lin', asset: file('a') },
        { role: 'reference', node: 'entity/dock', asset: file('b') },
      ],
      cast: [{ entityId: 'lin', revisionId: 'v1' }, { entityId: 'dock' }],
    })
    expect(fresh()).toBe('fresh')
  })

  it('takes them along with a prompt of its own, which says nothing twice', async () => {
    const own = { prompt: '雨夜，林夏：短发，灰色风衣', negative: '模糊' }
    const { run, put } = await shoot(undefined, {}, undefined, own)
    expect(await run()).toMatchObject({ prompt: own.prompt, negative: '模糊，眼镜', references: [file('a'), file('b')] })
    put({ recipe: { prompt: '雨夜' } }, 'image.setRecipe')
    expect(await run()).toMatchObject({ prompt: '雨夜。林夏：短发，灰色风衣。', negative: '模糊，眼镜' })
  })

  it('leaves out one taken off this card, in its words too, and has it back with one undo', async () => {
    const { run, put, fresh, session } = await shoot()
    await run()
    put({ castOut: ['lin'] })
    expect(fresh()).toBe('stale-both')
    session.bus.undo({ actor: 'user' })
    expect(fresh()).toBe('fresh')
    put({ castOut: ['lin'] })
    expect(await run()).toMatchObject({ prompt: '她走下舷梯', negative: '', references: [file('b')] })
  })

  it.each<[string, string[], object, Partial<Recipe>, string[] | undefined]>([
    ['as many as the model takes, people first', ['text-to-image', 'references'], { maxImages: 1 }, {}, [file('a')]],
    ['none to a model that takes no pictures to go by', ['text-to-image'], {}, {}, undefined],
    ['none to a video model that takes a first frame alone', ['text-to-video', 'image-to-video'], {}, { output: 'video' }, undefined],
  ])('sends %s, and what they look like all the same', async (_, able, limits, own, references) => {
    const { run } = await shoot(able, limits, { dock: DOCK, lin: LIN }, { prompt: '', ...own })
    const request = await run()
    expect([request?.references, request?.prompt]).toEqual([references, '她走下舷梯。林夏：短发，灰色风衣。'])
  })

  it('sends a picture once that a line brings already, or that two of them share, and leaves its place to another', async () => {
    const { run, session, create, id, at, checked } = await shoot(undefined, { maxImages: 2 }, { lin: LIN, twin: LIN, dock: DOCK })
    expect((await run())?.references).toEqual([file('a'), file('b')])
    const from = create({ ...params(), results: [{ asset: file('a'), width: 8, height: 8 }] })
    session.execute(
      { command: 'edge.connect', args: { from: { node: from, port: 'image' }, to: { node: id, port: 'reference' } } },
      undefined,
    )
    expect((await run())?.references).toEqual([file('a'), file('b')])
    await session.checkNew(at().recipe!, [{ role: 'reference', node: from }], undefined, { shotId: 's1' })
    expect(checked.at(-1)?.inputs.map(({ asset }) => asset)).toEqual([file('a'), file('b')])
  })

  it('leaves out each of two taken off before the page heard of the first', async () => {
    const { put, at } = await shoot()
    for (const entityId of ['lin', 'dock', 'lin']) put({ entityId }, 'image.takeSettingOff')
    expect(at().castOut).toEqual(['lin', 'dock'])
  })

  it('is priced with their pictures, also on another model and before its card is there', async () => {
    const { session, id, put, at } = await shoot()
    const cost = async (recipe?: Recipe) => (await session.check(id, undefined, recipe)).cost?.amount
    expect(await cost()).toBe(2)
    const recipe = at().recipe!
    expect(await cost({ ...recipe, model: 'other' })).toBe(0)
    expect((await session.checkNew(recipe, [], undefined, { shotId: 's1', castOut: ['dock'] })).cost?.amount).toBe(1)
    put({ castOut: ['lin', 'dock'] })
    expect(await cost()).toBe(0)
  })

  it('budgets the settings each planned grid picture takes on its model, even when the source model takes none', async () => {
    const { session, id, at, put } = await shoot(['text-to-image'])
    const document = session.bus.document
    const planned = { ...at().recipe!, model: 'cloud', count: 3 }
    put({ castOut: ['dock'] })
    const estimate = await session.estimate(id, 'generate', 'a', planned, undefined, undefined, undefined, document)
    expect(estimate.cost).toEqual([yuan(6)])
  })

  it('is out of date once one of them has another picture', async () => {
    const { run, fresh, save, entity } = await shoot()
    await run()
    save(entity('lin', { ...LIN, pictures: [file('c')] }))
    expect(fresh()).toBe('stale-inputs')
    expect((await run())?.references).toEqual([file('c'), file('b')])
    expect(fresh()).toBe('fresh')
  })

  it.each<[string, string[], string]>([
    ['out of date once another of her pictures is the main one', ['c', 'a', 'd'], 'stale-inputs'],
    ['as it was while only the order of the others changes', ['a', 'd', 'c'], 'fresh'],
  ])('is %s', async (_, pictures, want) => {
    const { run, fresh, save, entity } = await shoot(undefined, {}, { lin: { ...LIN, pictures: ['a', 'c', 'd'].map(file) } })
    await run()
    save(entity('lin', { ...LIN, pictures: pictures.map(file) }))
    expect(fresh()).toBe(want)
  })

  it('goes on to the newest version of each of two settings of its own, pressed before the page heard of the first', async () => {
    const { put, at, save, entity } = await shoot()
    put({ cast: refs({ lin: LIN, dock: DOCK }) })
    save(entity('lin', LIN, 'v2'), entity('dock', DOCK, 'v2'))
    for (const entityId of ['lin', 'dock']) put({ entityId }, 'image.updateSetting')
    expect(at().cast?.map(({ revisionId }) => revisionId)).toEqual(['v2', 'v2'])
  })

  it('leaves a result made before cards took them as it was', async () => {
    const { run, put, at, fresh } = await shoot(undefined, {}, undefined, { prompt: '雨夜' })
    await run()
    const [result] = at().results
    const { cast: _cast, ownNegative: _negative, ...made } = result!.made!
    const old = { ...made, recipe: { ...made.recipe, prompt: '雨夜', negative: '' }, inputs: [] }
    put({ params: { results: [{ ...result, made: old }] } }, 'node.setParams')
    expect(fresh()).toBe('fresh')
  })

  it('gives back who an older result was made with, once the shot has others', async () => {
    const { run, put, at, fresh, save, record, session, id } = await shoot()
    await run()
    save(record('episode-1/s1', 'shot', { references: refs({ dock: DOCK }) }))
    expect(fresh()).toBe('stale-both')
    const made = at().results[0]!.made!
    const doc = session.bus.document
    put({ recipe: ownRecipe(doc, id, made), cast: ownCast(doc, id, made) }, 'image.setRecipe')
    expect(fresh()).toBe('fresh')
    // With those of its shot again, it goes on following that.
    save(record('episode-1/s1', 'shot', { references: refs({ lin: LIN, dock: DOCK }) }))
    expect(ownCast(session.bus.document, id, made)).toEqual({})
  })
})
