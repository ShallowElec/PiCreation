import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Cost } from '@picreation/plugin-api'
import type { RunState } from './shared/api'
import { freshness, IMAGE, projectCost, readImage, shownResult, type ImageParams } from './shared/image'
import { editOf, newEdit, outputSize, type Step } from './shared/steps'
import { engineLimits, redrawPlan } from './redraw'
import type { SessionBackends } from './session'
import { APP_NODE_TYPES } from './appManifest'
import { KeptRuns } from './keptRuns'
import { Ledger, type LedgerEntry } from './ledger'
import { NodeTypes, type NodeTypeDef } from './nodeTypes'
import { Grants } from './permissions'
import { Project } from './project'
import { Session } from './session'
import { Ask } from './ask'
import type { AskRequest } from './shared/ask'
import { SpendGate, type SpendOptions } from './spend'

/** Each edit the backend ran, as `step<input asset`. */
let edits: string[] = []
/** Each engine call of an edit step the backend was asked about, as `kind width×height`. */
let checked: string[] = []
const yuan = (amount: number) => ({ amount, currency: 'CNY' })
const usd = (amount: number) => ({ amount, currency: 'USD' })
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
const picture = () => Uint8Array.of(0x89, 0x50, 0x4e, 0x47, Math.random() * 255, Math.random() * 255)

/**
 * A backend that makes each picture at once, as bytes the project takes for a PNG, and refuses more than 4 MP. An
 * upscale costs ¥0.5, as on a cloud model, and so does each engine call of an edit step it is asked about. An edit
 * step redraws all of its output, in tiles past the default engine limits. Model `cloud` has a price: a check says
 * ¥0.25 a picture, and each picture then costs ¥0.2.
 */
const backends: SessionBackends = {
  runner: () => ({
    edit: async ({ step, input }) => {
      edits.push(`${step.id}<${input.asset}`)
      return { bytes: picture(), width: input.width, height: input.height, ...(step.kind === 'upscale' ? { cost: yuan(0.5) } : {}) }
    },
    passes: async ({ step, input }) => {
      const plan = redrawPlan(outputSize(editOf(step), input), null, engineLimits())
      if (typeof plan === 'string') throw new Error(plan)
      return plan
    },
    generate: async (job, hooks) => {
      const { width, height, count, seed } = job.recipe
      if (width * height > 4e6) throw new Error('显存不足')
      for (let i = hooks.from?.index ?? 0; i < count; i++) {
        const file = join(dir, `made-${i}.png`)
        await writeFile(file, Uint8Array.of(0x89, 0x50, 0x4e, 0x47, i, Math.random() * 255))
        await hooks.made(i, {
          outputs: [{ kind: 'image', file, mime: 'image/png', width, height }],
          seed: (seed ?? 0) + i,
          ...(job.recipe.model === 'cloud' ? { cost: yuan(0.2) } : {}),
        })
      }
    },
  }),
  check: async () => ({ ok: true, cost: yuan(0.25) }),
  priced: (model) => model === 'cloud',
  checkEdit: async (_recipe, step, size) => {
    checked.push(`${step.kind} ${size.width}×${size.height}`)
    return { ok: true, cost: yuan(0.5) }
  },
  newRecipe: () => params().recipe!,
  provenance: () => undefined,
  pipeline: () => Promise.reject(new Error('no session test asks for a pipeline')),
  embed: async () => undefined,
}

let dir: string
const sessions: Session[] = []
beforeEach(async () => {
  edits = []
  checked = []
  dir = await mkdtemp(join(tmpdir(), 'picreation-session-'))
})
afterEach(async () => {
  vi.useRealTimers()
  // Saves still in flight would write into the folder while it is removed.
  await Promise.all(sessions.splice(0).map((s) => s.flush()))
  await rm(dir, { recursive: true, force: true })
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

async function open(types: NodeTypeDef[] = APP_NODE_TYPES, using = backends) {
  let ids = 0
  let runs: RunState[] = []
  /** Every list of runs the session reported, oldest first. */
  const reported: RunState[][] = []
  /** What calls to language models cost, as the session told the pages each time. */
  const llm: Cost[][] = []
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
      llmSpent: (total) => llm.push(total),
      error: (e) => {
        throw e
      },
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
  )
  sessions.push(session)
  const create = (p: ImageParams) => {
    const outcome = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params: p } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  /** Resolves once no run is queued or running. */
  const idle = () => (busy() ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve())
  return { session, create, idle, runs: () => runs, reported, grants, llm }
}

describe('Session', () => {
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
    session.runs.start([id])
    await idle()
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.results.map((r) => [r.width, r.height, r.made?.seed])).toEqual([
      [96, 64, 7],
      [96, 64, 8],
    ])
    expect(p?.current).toBe(0)
    expect(freshness(session.bus.document, id)).toBe('fresh')
  })

  it('has the finished run forgotten on disk once a flush returns', async () => {
    const { session, create, idle } = await open()
    session.runs.start([create(params())])
    await idle()
    await session.flush()
    expect((await KeptRuns.open(join(dir, 'runs.json'), () => undefined)).list()).toEqual([])
  })

  it('keeps a finished run when undo takes back the edit made before it', async () => {
    const { session, create, idle } = await open()
    const id = create(params())
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { steps: 8 } } })
    session.runs.start([id])
    await idle()
    session.bus.undo({ actor: 'user' })
    const p = readImage(session.bus.document.nodes[id])
    expect(p?.recipe?.steps).toBe(4)
    expect(p?.results).toHaveLength(2)
  })

  it('changes only the recipe fields it is given, so an edit from an older copy keeps the newer ones', async () => {
    const { session, create } = await open()
    const id = create(params())
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { prompt: '新描述' } } })
    session.execute({ command: 'image.setRecipe', args: { id, recipe: { tier: 'turbo' } } })
    expect(readImage(session.bus.document.nodes[id])?.recipe).toMatchObject({ prompt: '新描述', tier: 'turbo' })
  })

  it('likes the results of several pictures as one step that one undo takes back', async () => {
    const { session, create, idle } = await open()
    const [a, b] = [create(params()), create(params())]
    session.runs.start([a, b])
    await idle()
    session.execute({
      command: 'image.like',
      args: {
        items: [
          { id: a, index: 0 },
          { id: b, index: 1 },
        ],
        liked: true,
      },
    })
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
    const outcome = session.execute({
      command: 'canvas.paste',
      args: {
        nodes: ['a', 'b'].map((key) => ({ key, type: IMAGE, position: { x: 0, y: 0 }, params: params() })),
        edges: ['a', 'b'].map((to) => ({ from: source, to, port: 'init', fromPort: 'image' })),
      },
    })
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
    const connected = session.execute({
      command: 'edge.connect',
      args: { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } },
    })
    const edge = (connected.ok && (connected.result as { id: string }).id) || ''
    session.execute({ command: 'edge.rewire', args: { id: edge, to: { node: c, port: 'init' } } })
    expect(session.bus.document.edges[edge]?.to).toEqual({ node: c, port: 'init' })
    session.bus.undo({ actor: 'user' })
    expect(session.bus.document.edges[edge]?.to).toEqual({ node: b, port: 'reference' })
  })

  it.each([
    ['a seed too large to store', 'image.setRecipe', (id: string) => ({ id, recipe: { seed: 1e17 } })],
    ['a picture with no size', 'node.setParams', (id: string) => ({ id, params: { size: 0 } })],
  ])('refuses %s instead of hiding the picture', async (_, command, args) => {
    const { session, create } = await open()
    const id = create(params())
    const outcome = session.execute({ command, args: args(id) })
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('图的参数不对') })
    expect(readImage(session.bus.document.nodes[id])).not.toBeNull()
  })

  it("refuses an agent's picture params as it refuses the person's", async () => {
    const { session, create } = await open()
    const id = create(params())
    const outcome = session.bus.execute({ command: 'node.setParams', args: { id, params: { size: 0 } }, actor: 'agent:a' })
    expect(outcome).toMatchObject({ ok: false, code: 'invalid_args', message: expect.stringContaining('图的参数不对') })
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
    first.execute({ command: 'node.create', args: { type: box.type, position: { x: 0, y: 0 }, params: { n: 3 } } })
    await first.flush()
    const second = (await open([...APP_NODE_TYPES, box])).session
    const [raised] = Object.values(second.bus.document.nodes)
    expect(raised).toMatchObject({ params: { count: 3 }, version: 2 })
    // A move saves the project; opened again, its nodes are at their types' versions and are not raised a second time.
    second.execute({ command: 'node.move', args: { moves: [{ id: raised!.id, position: { x: 9, y: 0 } }] } })
    await second.flush()
    expect(Object.values((await open([...APP_NODE_TYPES, box])).session.bus.document.nodes)).toMatchObject([{ params: { count: 3 } }])
  })

  it.each([
    ['nothing for a model with no price', {}, undefined, []],
    ['the check of a priced model times the pictures it makes', { model: 'cloud' }, undefined, [yuan(0.5)]],
    ['a picture about to be added with its own recipe', {}, { model: 'cloud', count: 3 }, [yuan(0.75)]],
    ['nothing for a picture that cannot run', { model: 'cloud', prompt: ' ' }, undefined, []],
  ])('estimates for the budget %s', async (_, own, planned, expected) => {
    const { session, create } = await open()
    const id = create(params(own))
    expect(await session.estimate(id, 'generate', planned && { ...params().recipe!, ...planned })).toEqual(expected)
  })

  describe('through the spend gate', () => {
    /** A session with a ¥0.4 budget, whose gate asks with `ask`, and a priced picture of two that costs ¥0.5. */
    async function gated(ask: SpendOptions['ask']) {
      const opened = await open()
      const spend = new SpendGate({ session: () => opened.session, budget: () => yuan(0.4), ask })
      return { ...opened, spend, id: opened.create(params({ model: 'cloud' })) }
    }

    it.each([
      ['declined', async () => ({ action: 'decline' }) as const],
      ['not answered in time', async () => ({ action: 'timeout' }) as const],
      ['asked with no page connected', (request: AskRequest) => new Ask({ present: () => false, emit: () => undefined }).ask(request)],
    ])('enqueues nothing for a run past the budget %s', async (_, ask) => {
      const { session, spend, id } = await gated(ask)
      await expect(spend.run({ actor: 'user', kind: 'generate', nodes: [id] })).rejects.toMatchObject({ code: 'refused' })
      expect(session.runs.states()).toEqual([])
    })

    const made = {
      at: expect.any(Number),
      actor: 'agent:a',
      turn: 't',
      kind: 'run',
      title: '生成「灯塔」',
      cost: [yuan(0.2)],
      estimated: false,
    }
    it.each([
      ['to the agent and turn that started it, a picture at a time', 'agent:a', [made, made]],
      ['to no one when the person started it, as the picture records it', 'user', []],
    ] as const)('puts what a run spent down in the ledger %s', async (_, actor, entries) => {
      const { session, spend, id, idle } = await gated(async () => ({ action: 'accept', values: {} }))
      await spend.run({ actor, turn: 't', kind: 'generate', nodes: [id] })
      await idle()
      expect(session.ledger.turn('t').entries).toEqual(entries.map((e) => ({ ...e, targets: [id] })))
    })

    it('counts what calls to language models cost in what the project spent, and what an agent’s run spent once', async () => {
      const { session, spend, id, idle } = await gated(async () => ({ action: 'accept', values: {} }))
      await spend.run({ actor: 'agent:a', kind: 'generate', nodes: [id] })
      await idle()
      await session.ledger.add(llmCall(0.01))
      expect(spend.spent()).toEqual([yuan(0.4), usd(0.01)])
    })

    it('enqueues a run past the budget once the person agrees, asking once', async () => {
      const ask = vi.fn(async () => ({ action: 'accept', values: {} }) as const)
      const { session, spend, id, idle } = await gated(ask)
      await spend.run({ actor: 'user', kind: 'generate', nodes: [id] })
      expect(session.runs.states()).toMatchObject([{ node: id }])
      expect(ask).toHaveBeenCalledTimes(1)
      await idle()
    })
  })

  it('shows about what a priced run will cost once it is queued, then what it has spent as each picture comes', async () => {
    const { session, create, idle, reported } = await open()
    session.runs.start([create(params({ model: 'cloud' }))])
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
    await idle()
    const costs = reported.flatMap((list) => list.flatMap((r) => (r.state !== 'failed' && r.cost ? [r.cost.amount] : [])))
    expect(costs.filter((c, i) => c !== costs[i - 1])).toEqual(expected)
  })

  it('charges an agent for a run kept from before a restart only with what it spends after, as the rest was charged before', async () => {
    const recipe = { ...params({ model: 'cloud' }).recipe!, count: 2 }
    const result = { asset: `${'0'.repeat(64)}.png`, width: 96, height: 64, made: { recipe, inputs: [], seed: 7, cost: yuan(0.2) } }
    const kept = await KeptRuns.open(join(dir, 'runs.json'), () => undefined)
    await kept.set({ job: { node: 'gone', recipe, inputs: [] }, results: [result], index: 1, origin: { actor: 'agent:a', turn: 't' } })
    const { session, idle } = await open()
    session.resume()
    await idle()
    expect(session.ledger.turn('t').total).toEqual([yuan(0.2)])
  })

  it('charges an agent once for each picture of a run the app quit in the middle of', async () => {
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
    first.session.runs.start([id], 'generate', { actor: 'agent:a', turn: 't' })
    await vi.waitUntil(() => first.runs().some((r) => r.state === 'running' && r.cost?.amount === 0.2))
    expect(first.session.charged(id)).toEqual([yuan(0.2)])
    await first.session.close(true)
    quitting = false
    const { session, idle } = await open()
    session.resume()
    await idle()
    expect(session.ledger.turn('t').total).toEqual([yuan(0.4)])
  })

  it('tells the pages what calls to language models cost each time one is recorded', async () => {
    const { session, llm } = await open()
    await session.ledger.add(llmCall(0.01))
    await session.ledger.add(llmCall(0.02))
    expect(llm).toEqual([[usd(0.01)], [usd(0.03)]])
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
    session.runs.start([create(params())])
    await vi.waitUntil(() => progress)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    progress?.({ fraction: 0.5 })
    const before = reported.length
    const closed = session.close()
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    expect(reported).toHaveLength(before)
    await closed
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
    session.runs.start([id])
    await idle()
    const results = readImage(session.bus.document.nodes[id])?.results ?? []
    expect(results.map((r) => [r.made?.at, r.made?.ms, r.made?.provenance])).toEqual([
      [5600, 600, provenance],
      [6000, 400, provenance],
    ])
    expect(made).toHaveBeenCalledWith(expect.objectContaining({ node: id, recipe: params().recipe }))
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
    session.runs.start([id])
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

  it('reports a run the backend refuses as failed with its reason', async () => {
    const { session, create, idle, runs } = await open()
    const id = create(params({ width: 4096, height: 4096 }))
    session.runs.start([id])
    await idle()
    expect(runs()).toEqual([{ node: id, state: 'failed', message: expect.stringContaining('显存不足') }])
    expect(readImage(session.bus.document.nodes[id])?.results).toEqual([])
  })

  describe('edit steps', () => {
    const adjust = (id: string, brightness = 0): Step => ({ id, on: true, ...newEdit('adjust'), brightness }) as Step

    /** A made picture with `steps`, of the size `recipe` says, and a function that runs them and waits. */
    async function edited(steps: Step[], recipe: Partial<ImageParams['recipe'] & object> = {}) {
      const opened = await open()
      const id = opened.create(params({ count: 1, ...recipe }))
      opened.session.runs.start([id])
      await opened.idle()
      opened.session.execute({ command: 'image.setSteps', args: { id, steps } })
      const run = async () => {
        opened.session.runSteps(id)
        await opened.idle()
      }
      const image = () => readImage(opened.session.bus.document.nodes[id])
      return { ...opened, id, run, image }
    }

    it('replaces the steps as one edit that undo takes back', async () => {
      const { session, image } = await edited([adjust('a')])
      expect(image()?.steps.map((s) => s.id)).toEqual(['a'])
      session.bus.undo({ actor: 'user' })
      expect(image()?.steps).toEqual([])
    })

    it('refuses steps that are not steps, as for any picture params', async () => {
      const { session, id } = await edited([])
      const outcome = session.execute({ command: 'image.setSteps', args: { id, steps: [{ id: 'x', on: true, kind: 'blur' }] } })
      expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('图的参数不对') })
    })

    it('runs only the steps out of date, each reading the output of the one before', async () => {
      const { session, id, run, image } = await edited([adjust('a'), adjust('b')])
      const made = image()?.results[0]?.asset
      await run()
      const a = image()?.outputs['a']?.asset
      expect(edits).toEqual([`a<${made}`, `b<${a}`])
      session.execute({ command: 'image.setSteps', args: { id, steps: [adjust('a'), adjust('b', 0.5)] } })
      await run()
      expect(edits.slice(2)).toEqual([`b<${a}`])
      expect(shownResult(image()!)?.asset).toBe(image()?.outputs['b']?.asset)
    })

    it('records on each output when it was stored', async () => {
      const { run, image } = await edited([adjust('a')])
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(5000)
      await run()
      expect(image()?.outputs['a']?.made.at).toBe(5000)
    })

    it('makes a picture fed by this one out of date when a step makes a new output', async () => {
      const { session, create, idle, id, run } = await edited([adjust('a')])
      const fed = create(params({ count: 1 }))
      session.execute({ command: 'edge.connect', args: { from: { node: id, port: 'image' }, to: { node: fed, port: 'init' } } })
      session.runs.start([fed])
      await idle()
      expect(freshness(session.bus.document, fed)).toBe('fresh')
      await run()
      expect(freshness(session.bus.document, fed)).toBe('stale-inputs')
    })

    it('records what each step cost, which the project’s spend counts while the picture has the step', async () => {
      const upscale = { id: 'u', on: true, ...newEdit('upscale') } as Step
      const { session, id, run } = await edited([adjust('a'), upscale])
      await run()
      expect(projectCost(session.bus.document)).toEqual([yuan(0.5)])
      session.execute({ command: 'image.setSteps', args: { id, steps: [adjust('a')] } })
      expect(projectCost(session.bus.document)).toEqual([])
    })

    it('puts what an agent’s edit steps spent down in the ledger to it', async () => {
      const { session, id, idle } = await edited([adjust('a'), { id: 'u', on: true, ...newEdit('upscale') } as Step])
      session.runSteps(id, { actor: 'agent:a', turn: 't' })
      await idle()
      expect(session.ledger.turn('t').entries).toMatchObject([{ kind: 'run', title: '放大「灯塔」', targets: [id], cost: [yuan(0.5)] }])
    })

    it('has the ledger read after closing hold what an agent’s edit step spent while the project closed', async () => {
      const runner = backends.runner(() => null)
      // An engine call that comes back, paid for, only once it has been cancelled, and a turn of the event loop later.
      const late: SessionBackends['runner'] = () => ({
        ...runner,
        edit: async (job, signal, progress) => {
          await new Promise((resolve) => signal.addEventListener('abort', resolve))
          await new Promise(setImmediate)
          return runner.edit(job, signal, progress)
        },
      })
      const slow: SessionBackends = { ...backends, runner: late }
      const { session, create, idle, runs } = await open(APP_NODE_TYPES, slow)
      const id = create(params({ count: 1 }))
      session.runs.start([id])
      await idle()
      session.execute({ command: 'image.setSteps', args: { id, steps: [{ id: 'u', on: true, ...newEdit('upscale') }] } })
      await session.flush()
      session.runSteps(id, { actor: 'agent:a', turn: 't' })
      await vi.waitUntil(() => runs().some((r) => r.state === 'running'))
      await session.close()
      const reopened = await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), () => undefined)
      expect(reopened.turn('t').total).toEqual([yuan(0.5)])
    })

    it('estimates the steps out of date by each engine call they would make, at the size each would draw', async () => {
      const steps = [
        { ...adjust('a'), crop: { x: 0, y: 0, w: 0.5, h: 1 }, rotate: 90 },
        { id: 'i', on: true, ...newEdit('inpaint'), mask: `${'0'.repeat(64)}.png` },
        { id: 'o', on: true, ...newEdit('outpaint'), pad: { left: 0, top: 0, right: 10, bottom: 0 } },
        { id: 'u', on: true, ...newEdit('upscale') },
      ] as Step[]
      const { session, id } = await edited(steps, { width: 100, height: 70 })
      // 100×70 cropped to 50×70 and turned to 70×50, which the inpaint draws at 80×64 on the engine's grid of 16 and
      // cuts back; the outpaint extends it to 80×50 and keeps the grid's padding, 80×64; upscaled twice. The adjust
      // needs no engine.
      expect(await session.stepsCost(id)).toEqual([yuan(0.5), yuan(0.5), yuan(0.5)])
      expect(checked).toEqual(['inpaint 80×64', 'outpaint 80×64', 'upscale 160×128'])
    })

    it('estimates an upscale past the engine limit as one engine call per tile', async () => {
      const { session, id } = await edited([{ id: 'u', on: true, ...newEdit('upscale'), factor: 4 } as Step], { width: 2000, height: 2000 })
      // 8000×8000 in tiles of 1024 that overlap by 128: 9 by 9, each checked at the same size once.
      expect(await session.stepsCost(id)).toEqual([yuan(0.5 * 81)])
      expect(checked).toEqual(['upscale 1024×1024'])
    })

    it('estimates nothing from the first step that cannot run, since the run stops there', async () => {
      const blocked = { id: 'i', on: true, ...newEdit('inpaint') } as Step
      const { session, id } = await edited([blocked, { id: 'u', on: true, ...newEdit('upscale') } as Step])
      expect(await session.stepsCost(id)).toEqual([])
    })

    it.each([
      ['as their engine calls for a priced model', 'cloud', [yuan(0.5)]],
      ['nothing for a model with no price, without asking its backend', 'moss-image-sft', []],
    ])('estimates the steps for the budget %s', async (_, model, expected) => {
      const { session, id } = await edited([{ id: 'u', on: true, ...newEdit('upscale') } as Step], { model })
      checked = []
      expect(await session.estimate(id, 'steps')).toEqual(expected)
      expect(checked).toHaveLength(expected.length)
    })

    it('stops at a step that cannot run, with its reason, keeping the outputs made before it', async () => {
      const inpaint: Step = { id: 'b', on: true, ...newEdit('inpaint') } as Step
      const { run, runs, image } = await edited([adjust('a'), inpaint])
      await run()
      expect(runs()).toEqual([expect.objectContaining({ state: 'failed', message: expect.stringContaining('尚未涂抹需要重绘的区域') })])
      expect(Object.keys(image()?.outputs ?? {})).toEqual(['a'])
    })
  })

  it('saves every change to the project folder', async () => {
    const { session, create } = await open()
    const id = create(params())
    await session.flush()
    expect((await Project.open(dir, 'p', '0.1.0')).document.nodes[id]?.type).toBe(IMAGE)
  })
})
