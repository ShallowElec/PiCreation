import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import type { BackendCatalog, GenerateRequest } from '@picreation/plugin-api'
import type { BackendCalls } from '../backend'
import { recipe as defaults, shot } from '../fakeFilm'
import { replying } from '../fixtures/decided'
import { createKernel, type Kernel } from '../kernel'
import { emptyEpisode, filmEdit, readFilm } from '../shared/film'
import { addFindings } from '../shared/filmReview'
import { storedCut } from '../shared/followCut'
import { currentInputs, readImage, shownResult } from '../shared/image'
import { shotShows } from '../shared/shots'
import type { BackendInfo } from '../shared/api'
import { boardClips, emptyCut, type Cut } from '../shared/timeline'
import * as registration from '../routes/studioBatch'
import { voiceCards } from '../tools/cutVoice'
import {
  batchDisclosure,
  batchEstimate,
  batchGenerators,
  generateShot,
  newShotDraft,
  regenerate,
  regenerationEstimate,
  type GenerationCheckpoint,
} from './studioGeneration'

const yuan = (amount: number) => ({ currency: 'CNY', amount })
const board = shot('wave', { number: '1', action: '浪尖的白沫', duration: '2s' })
const episode = emptyEpisode('one', '春潮')
episode.story.shots = [board]
const fresh = () => new AbortController().signal
const unchanged = () => undefined

/** A real session, queue, spend gate, plugin process and ledger. Only the repository's demo plugin is installed. */
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-studio-generation-'))
  const plugins = join(root, 'plugins')
  await mkdir(plugins)
  await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(plugins, 'fake-backend'))
  vi.stubEnv('PICREATION_MOCK_STEP_MS', '0')
  const registered = vi.spyOn(registration, 'studioBatchRoutes')
  let kernel: Kernel | undefined
  onTestFinished(async () => {
    await kernel?.close()
    registered.mockRestore()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  const start = async () => {
    await kernel?.close()
    kernel = await createKernel({
      dataDir: join(root, 'data'),
      projectsDir: join(root, 'projects'),
      builtInPlugins: plugins,
      fakeBackend: true,
      version: '1.2.3',
    })
    const parts = registered.mock.calls.at(-1)![0]
    const session = parts.current()
    await vi.waitFor(() => expect(parts.backends.info('owner').models.some((m) => m.id === 'fake-video')).toBe(true), { timeout: 5000 })
    const models = batchGenerators(parts, session, {})
    const video = models.find((m) => m.name.includes('演示视频'))!.id
    const image = models.find((m) => m.name.includes('MOSS-Image SFT'))!.id
    const quote = (generator = video) => batchEstimate(parts, session, {}, episode, board, generator)
    const saved: GenerationCheckpoint[] = []
    const checkpoint = async (state: GenerationCheckpoint) => {
      saved.push(state)
    }
    const run = (fingerprint: string, prior?: GenerationCheckpoint, signal = fresh()) =>
      generateShot(parts, session, {}, episode, board, video, yuan(0.5), signal, unchanged, checkpoint, prior, fingerprint)
    return { parts, session, kernel, video, image, run, quote, saved, checkpoint, start }
  }
  return start()
}

it('starts a shot it generates with the steps and CFG of its model, not of the usual one', () => {
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  const model = (id: string, samplingDefaults?: { steps?: number; cfg?: number }) => ({
    ...{ id, name: id, backend: 'local', tiers: ['high'], capabilities: ['text-to-image' as const] },
    ...(samplingDefaults && { samplingDefaults }),
  })
  const models = [model('turbo', { steps: 4, cfg: 1 }), model('sdxl', { cfg: 5 })]
  const info: BackendInfo = { models, backends: [{ id: 'local', name: '本地', plugin: 'p', ready: true, offers }], runsOn: {} }
  const usual = { model: 'turbo', tier: 'high', width: 1024, height: 1024, count: 1 }
  const draft = newShotDraft({ nodes: {}, edges: {} }, episode, board, info, usual, { model: models[1]!, output: 'image' })
  expect(draft.job.recipe).toMatchObject({ model: 'sdxl', steps: 30, cfg: 5 })
})

it(
  'makes one independent video, journals it before submission and collects the same paid result after reopening',
  { timeout: 15000 },
  async () => {
    const first = await project()
    const { cost, description, disclosure, fingerprint } = await first.quote()
    expect(cost).toEqual([yuan(0.5)])
    expect(description).toContain('演示视频')
    expect(description).not.toContain(board.action)
    expect(disclosure).toContain(board.action)
    const result = await first.run(fingerprint)
    expect(result).toMatchObject({ source: { kind: 'video', duration: 2 }, spent: cost })
    expect(first.saved.map((s) => [s.phase, s.node])).toEqual([
      ['prepared', result.node],
      ['queued', result.node],
    ])
    expect(shotShows(first.session.bus.document, board.id)).toBeUndefined()
    const next = await first.start()
    const noQuote = vi.spyOn(next.parts.backends, 'check').mockRejectedValue(new Error('Offline'))
    expect(await batchDisclosure(next.parts, next.session, {}, episode, board, next.video, first.saved.at(-1), fingerprint)).toContain(
      '不重新提交',
    )
    expect(await next.run(fingerprint, first.saved.at(-1))).toEqual(result)
    noQuote.mockRestore()
    expect(next.session.ledger.total()).toEqual(cost)
    expect(next.session.bus.rev).toBe(0)
  },
)

it('refuses stale scope, unknown prices, another currency and an insufficient remaining allowance before creating a card', async () => {
  const { parts, session, video, checkpoint, quote } = await project()
  const { fingerprint } = await quote()
  const attempt = (amount: number, currency = 'CNY', action = board.action) =>
    generateShot(
      parts,
      session,
      {},
      episode,
      { ...board, action },
      video,
      { currency, amount },
      fresh(),
      unchanged,
      checkpoint,
      undefined,
      fingerprint,
    )
  await expect(attempt(0.49)).rejects.toThrow('额度')
  await expect(attempt(2, 'USD')).rejects.toThrow('币种')
  await expect(attempt(1, 'CNY', '另一段未经确认的描述')).rejects.toThrow('重新确认')
  const check = vi.spyOn(parts.backends, 'check').mockResolvedValueOnce({ ok: true })
  await expect(attempt(1)).rejects.toThrow('固定价格')
  check.mockRestore()
  expect(session.bus.rev).toBe(0)
  expect(session.ledger.total()).toEqual([])
})

it('stops at dispatch even if a real quote rose by less than the normal canvas leeway', async () => {
  const { parts, session, run, quote, saved } = await project()
  // The public estimates saw 0.495. The unmodified fake backend still asks for 0.50 at actual dispatch.
  const check = vi.spyOn(parts.backends, 'check').mockResolvedValue({ ok: true, cost: yuan(0.495) })
  const { fingerprint } = await quote()
  await expect(run(fingerprint)).rejects.toThrow('额度')
  check.mockRestore()
  expect(readImage(session.bus.document.nodes[saved.at(-1)!.node])?.results).toEqual([])
  expect(session.ledger.total()).toEqual([])
})

it('checks a supposedly free engine again when the real order could cost money', async () => {
  const { parts, session, checkpoint } = await project()
  const generated = vi.fn<BackendCalls['generate']>()
  const calls: BackendCalls = {
    check: async (_, request) => (request.prompt === board.action ? { ok: true, cost: yuan(3) } : { ok: true }),
    generate: generated,
    describe: async () => null,
    balance: async () => null,
    libraryCall: async () => {
      throw new Error('Unexpected installation')
    },
  }
  parts.backends.declare({ id: 'free@fixture', machine: 'fixture', name: '测试机', plugin: 'test.free', version: '1' }, calls, {
    ready: true,
    models: [{ id: 'free', name: '免费画面', tiers: ['high'] }],
    capabilities: ['text-to-image'],
    controls: [],
    loras: [],
    vaes: [],
    samplers: [],
    schedulers: [],
  })
  const generator = batchGenerators(parts, session, {}).find((g) => g.name.includes('免费画面'))!.id
  const approved = await batchEstimate(parts, session, {}, episode, board, generator)
  expect(approved.cost).toEqual([])
  await expect(
    generateShot(parts, session, {}, episode, board, generator, yuan(0), fresh(), unchanged, checkpoint, undefined, approved.fingerprint),
  ).rejects.toThrow('额度')
  expect(generated).not.toHaveBeenCalled()
  expect(session.ledger.total()).toEqual([])
})

it('does not spend the original quote again when only a discount fit the project budget', async () => {
  const { kernel, parts, session, video, quote, checkpoint } = await project()
  await kernel.savePreferences({ budget: yuan(0.4) })
  const { fingerprint } = await quote()
  const discounted = async (state: GenerationCheckpoint) => {
    await checkpoint(state)
    if (state.phase === 'queued') vi.spyOn(parts.backends, 'check').mockResolvedValue({ ok: true, cost: yuan(0.4) })
  }
  // Only the spend gate sees a discount. The demo plugin still asks for 0.50 at dispatch.
  await expect(
    generateShot(parts, session, {}, episode, board, video, yuan(0.5), fresh(), unchanged, discounted, undefined, fingerprint),
  ).rejects.toThrow('额度')
  expect(session.ledger.total()).toEqual([])
})

it.each([false, true])(
  'keeps remote planning anonymous and journals unanswered charges even when the plugin retries: %s',
  async (retry) => {
    const { parts, session, image, quote, checkpoint, saved } = await project()
    const still = await generateShot(
      parts,
      session,
      {},
      episode,
      board,
      image,
      yuan(0),
      fresh(),
      unchanged,
      checkpoint,
      undefined,
      (await quote(image)).fingerprint,
    )
    const target = { ...board, imageIds: [still.node] }
    const checks: GenerateRequest[] = []
    const sent: GenerateRequest[] = []
    let price = 0.505
    let finalQuote = 0.5
    // A local stand-in for the remote check/sending boundary; nothing leaves the process.
    const calls: BackendCalls = {
      check: async (_, request) => {
        checks.push(request)
        return { ok: true, cost: yuan(request.prompt === board.action ? finalQuote : 0.5) }
      },
      async generate(_, request, call) {
        if (!call.paid) throw new Error('Missing payment journal')
        await call.paid.sending(yuan(price))
        sent.push(request)
        if (retry) {
          await call.paid.sending(yuan(price))
          sent.push(request)
        }
        throw new Error('Connection closed before job id')
      },
      describe: async () => null,
      balance: async () => null,
      libraryCall: async () => {
        throw new Error('Unexpected installation')
      },
    }
    parts.backends.declare({ id: 'test@fixture', machine: 'fixture', name: '测试机', plugin: 'test.studio', version: '1.0.0' }, calls, {
      ready: true,
      cloud: true,
      models: [{ id: 'picture', name: '测试图像', tiers: ['high'], prices: [{ tier: 'high', per: 'run', ...yuan(0.5) }] }],
      capabilities: ['text-to-image', 'references'],
      controls: [],
      loras: [],
      vaes: [],
      samplers: [],
      schedulers: [],
    })
    const generator = batchGenerators(parts, session, {}).find((g) => g.name.includes('测试图像'))!.id
    const approved = await batchEstimate(parts, session, {}, episode, target, generator)
    expect(checks[0]?.prompt).not.toContain(board.action)
    expect(checks[0]?.references).toEqual(['input.png'])
    expect(JSON.stringify(checks)).not.toContain(still.source.asset)
    const submit = (prior?: GenerationCheckpoint) =>
      generateShot(parts, session, {}, episode, target, generator, yuan(0.5), fresh(), unchanged, checkpoint, prior, approved.fingerprint)
    await expect(submit()).rejects.toThrow('额度')
    expect(sent).toEqual([])
    finalQuote = 0.4
    price = 0.45
    await expect(submit()).rejects.toThrow('额度')
    expect(sent).toEqual([])
    price = finalQuote
    await expect(submit()).rejects.toThrow()
    const pending = saved.at(-1)!
    expect(session.openRequests('owner')).toMatchObject([{ node: pending.node, status: 'unknown' }])
    await expect(submit(pending)).rejects.toThrow('不能重复提交')
    await expect(submit()).rejects.toThrow('不能重复提交')
    expect(sent.map((r) => r.prompt)).toEqual([board.action])
  },
)

it.each(['check', 'sending'] as const)(
  'holds a restarted reading to its anonymous quote at %s',
  async (rise) => {
    const first = await project()
    const cue = { id: 'line', speaker: '岚', text: '仅限已批准的配音稿', start: 0, frames: 24 }
    const sent: string[] = []
    const checked: string[] = []
    const calls: BackendCalls = {
      check: async (_, request) => {
        checked.push(request.prompt)
        return { ok: true, cost: yuan(request.prompt === cue.text && rise === 'check' ? 3 : 1) }
      },
      async generate(_, request, call) {
        if (!call.paid) throw new Error('Missing payment journal')
        await call.paid.sending(yuan(3))
        sent.push(request.prompt)
        throw new Error('Order sent')
      },
      describe: async () => null,
      balance: async () => null,
      libraryCall: async () => {
        throw new Error('Unexpected installation')
      },
    }
    const register = ({ parts }: typeof first) => {
      parts.backends.declare({ id: 'reading@fixture', machine: 'fixture', name: '测试机', plugin: 'test.reader', version: '1' }, calls, {
        ready: true,
        cloud: true,
        models: [{ id: 'reader', name: '配音', tiers: ['high'], prices: [{ tier: 'high', per: 'run', ...yuan(1) }] }],
        capabilities: ['text-to-speech'],
        controls: [],
        loras: [],
        vaes: [],
        samplers: [],
        schedulers: [],
      })
    }
    register(first)
    const info = first.parts.backends.info('owner')
    const model = info.models.find((m) => m.backend === 'reading@fixture')!.id
    const { params } = voiceCards(info, emptyCut('cut'), [cue], { model, lines: [{ cue: cue.id }] }).candidates[0]!
    const created = await first.kernel.execute({ command: 'node.create', args: { type: 'image', position: { x: 0, y: 0 }, params } })
    if (!created.ok) throw new Error(created.message)
    const node = Object.values(first.session.bus.document.nodes).find((n) => n.type === 'image')!.id
    const estimate = await first.session.estimate(node, 'generate', 'owner')
    expect(estimate.cost).toEqual([yuan(1)])
    first.session.runs.hold(true)
    first.session.generate([node], { actor: 'agent:a', account: 'owner' }, { weighed: new Map([[node, estimate]]) })
    await first.session.flush()
    const next = await first.start()
    register(next)
    expect(next.session.runs.states()).toMatchObject([{ node, paused: true }])
    expect(checked).not.toContain(cue.text)
    next.session.continueRuns([node], 'owner')
    await vi.waitFor(() =>
      expect(next.session.runs.states()).toMatchObject([{ node, state: 'failed', message: expect.stringContaining('额度') }]),
    )
    expect(checked).toContain(cue.text)
    expect(sent).toEqual([])
    expect(next.session.ledger.total()).toEqual([])
  },
  15000,
)

it('discloses only active designs to the person and requires new approval if the engine changes layout support', async () => {
  const { kernel, parts, session, checkpoint } = await project()
  const checked: GenerateRequest[] = []
  const calls: BackendCalls = {
    check: async (_, request) => {
      checked.push(request)
      return { ok: true, cost: yuan(0.5) }
    },
    generate: async () => {
      throw new Error('Unexpected submission')
    },
    describe: async () => null,
    balance: async () => null,
    libraryCall: async () => {
      throw new Error('Unexpected installation')
    },
  }
  const backend = { id: 'layout@fixture', machine: 'fixture', name: '测试机', plugin: 'test.layout', version: '1.0.0' }
  const model = { id: 'layout', name: '测试排版', tiers: ['high'] }
  const catalog: BackendCatalog = {
    ready: true,
    cloud: true,
    models: [{ ...model, creative: { layout: { modes: ['generate'] } } }],
    capabilities: ['text-to-image'],
    controls: [],
    loras: [],
    vaes: [],
    samplers: [],
    schedulers: [],
  }
  parts.backends.declare(backend, calls, catalog)
  const box = { label: 'text', caption: '标题', text: '海风', bbox: [0.1, 0.1, 0.8, 0.3] }
  const creation = { regions: [box, { ...box, hidden: true, text: '未公开的草稿' }] }
  const chosen = parts.backends.info('owner').models.find((m) => m.backend === backend.id)!
  const english = [
    { of: board.action, text: 'foam on the waves' },
    { of: '杂色', text: 'color noise' },
  ]
  const recipe = { ...defaults, model: chosen.id, prompt: board.action, negative: '杂色', english, creation }
  const params = { name: '开场', shotId: board.id, recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const result = await kernel.execute({ command: 'node.create', args: { type: 'image', position: { x: 0, y: 0 }, params } })
  if (!result.ok) throw new Error(result.message)
  const approved = await batchEstimate(parts, session, {}, episode, board)
  expect(checked[0]?.prompt).toBe('画面')
  expect(checked[0]?.creation).toBeUndefined()
  expect(approved.disclosure).toContain('海风')
  expect(approved.disclosure).toContain('提示词：foam on the waves')
  expect(approved.disclosure).toContain('负面提示词：color noise')
  expect(approved.disclosure).not.toContain('杂色')
  expect(approved.disclosure).not.toContain('未公开的草稿')
  expect(approved.description).not.toContain('海风')
  parts.backends.catalog(backend.id, { ...catalog, models: [model] })
  await expect(
    generateShot(parts, session, {}, episode, board, undefined, yuan(0.5), fresh(), unchanged, checkpoint, undefined, approved.fingerprint),
  ).rejects.toThrow('重新确认')

  // A capability can also change during the journal write, before the budget gate prices the new card.
  const plain = await batchEstimate(parts, session, {}, episode, board)
  const enableLayout = async (state: GenerationCheckpoint) => {
    await checkpoint(state)
    if (state.phase === 'queued') parts.backends.catalog(backend.id, catalog)
  }
  await expect(
    generateShot(parts, session, {}, episode, board, undefined, yuan(0.5), fresh(), unchanged, enableLayout, undefined, plain.fingerprint),
  ).rejects.toThrow('重新确认')
  expect(checked.every((request) => !request.creation)).toBe(true)
  expect(session.ledger.total()).toEqual([])
})

it('does not mistake a missing queue record after the last checkpoint for permission to order again', async () => {
  const { parts, session, quote, video, run, saved, checkpoint } = await project()
  const { fingerprint } = await quote()
  const crash = async (state: GenerationCheckpoint) => {
    await checkpoint(state)
    if (state.phase === 'queued') throw new Error('interrupted')
  }
  await expect(
    generateShot(parts, session, {}, episode, board, video, yuan(0.5), fresh(), unchanged, crash, undefined, fingerprint),
  ).rejects.toThrow('interrupted')
  const rev = session.bus.rev
  await expect(run(fingerprint, saved.at(-1))).rejects.toThrow('不能重复提交')
  expect(session.bus.rev).toBe(rev)
  expect(session.ledger.total()).toEqual([])
})

it('does not bypass the project budget; a rejected press remains unsent and explicitly resumable', async () => {
  const { kernel, session, quote, run, saved } = await project()
  await kernel.savePreferences({ budget: yuan(0.1) })
  const { fingerprint } = await quote()
  await expect(run(fingerprint)).rejects.toThrow('确认')
  const prior = saved.at(-1)!
  expect(prior.phase).toBe('prepared')
  expect(session.ledger.total()).toEqual([])
  await kernel.savePreferences({ budget: yuan(1) })
  expect((await run(fingerprint, prior)).node).toBe(prior.node)
  expect(session.ledger.total()).toEqual([yuan(0.5)])
})

it('leaves an unsent take held across two restarts and spends once on explicit resume', { timeout: 20000 }, async () => {
  const first = await project()
  const { fingerprint } = await first.quote()
  const { runs } = first.session
  runs.hold(true)
  const queued = new Promise<void>((resolve) => {
    const off = runs.listen(() => {
      if (!runs.states().some((run) => run.state === 'queued')) return
      off()
      resolve()
    })
  })
  const pending = first.run(fingerprint).catch((e: unknown) => e)
  await queued
  await first.session.flush()
  const state = first.saved.at(-1)!
  const second = await first.start()
  await pending
  expect(second.session.runs.states()).toMatchObject([{ node: state.node, paused: true }])
  const third = await second.start()
  expect(third.session.runs.states()).toMatchObject([{ node: state.node, paused: true }])
  expect(third.session.ledger.total()).toEqual([])
  expect(await batchDisclosure(third.parts, third.session, {}, episode, board, third.video, state, fingerprint)).toContain(board.action)
  expect((await third.run(fingerprint, state)).node).toEqual(state.node)
  expect(third.session.ledger.total()).toEqual([yuan(0.5)])
})

it('reuses the same unsent card after a queue cancellation but never replays a queued checkpoint without proof', async () => {
  const { session, run, quote, saved, parts, video } = await project()
  const { fingerprint } = await quote()
  const controller = new AbortController()
  session.runs.hold(true)
  const off = session.runs.listen(() => {
    if (session.runs.states().some((r) => r.state === 'queued')) {
      off()
      controller.abort(new Error('cancelled'))
    }
  })
  await expect(run(fingerprint, undefined, controller.signal)).rejects.toThrow('cancelled')
  session.runs.hold(false)
  expect(session.runs.states()).toEqual([])
  expect(session.ledger.total()).toEqual([])
  const queued = saved.find((state) => state.phase === 'queued')!
  await expect(run(fingerprint, queued)).rejects.toThrow('不能重复提交')
  const prior = saved.at(-1)!
  expect(prior).toMatchObject({ node: queued.node, phase: 'prepared' })
  expect(await batchDisclosure(parts, session, {}, episode, board, video, prior, fingerprint)).toContain(board.action)
  expect((await run(fingerprint, prior)).node).toBe(queued.node)
  expect(session.ledger.total()).toEqual([yuan(0.5)])
})

/** The saved episode, planned as a batch that makes its one video. */
async function planned({ kernel, session, video, parts }: Awaited<ReturnType<typeof project>>) {
  const { nodes } = session.bus.document
  const { film } = readFilm(nodes)
  const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, { ...film, episodes: [episode] }, nodes, 1) })
  if (!saved.ok) throw new Error(saved.message)
  const spec = { episodeIds: [episode.id], assemble: true, generate: true, generator: video, cap: yuan(0.5), rounds: 0, export: false }
  const { documentId } = session
  // Only the planning probe is needed: pause before either dispatch or rendering.
  vi.spyOn(parts, 'ffmpeg').mockResolvedValue({ path: 'ffmpeg', encoders: ['libx264'] })
  const plan = await kernel.studioBatchPlan(documentId, session.bus.rev, spec)
  expect(plan.blockers).toEqual([])
  await kernel.studioBatchDisclosure(documentId, plan.id, plan.confirmation)
  return { documentId, plan, spec }
}

it('persists an unsent batch pause across two restarts and allows a newly confirmed plan for the same shot', async () => {
  const first = await project()
  const { kernel, session } = first
  const { runs } = session
  const { documentId, plan, spec } = await planned(first)
  runs.hold(true)
  const off = runs.listen((states) => {
    if (!states.some((r) => r.state === 'queued')) return
    off()
    void kernel.studioBatchStop(documentId, plan.id, false)
  })
  expect(await kernel.studioBatchRun(documentId, plan.id, plan.confirmation)).toMatchObject({ state: 'paused', spent: [] })
  const next = await (await first.start()).start()
  const id = next.session.documentId
  const paused = (await next.kernel.studioBatchStatus(id)).batch!
  expect(paused.state).toBe('paused')
  expect((await next.kernel.studioBatchDisclosure(id, plan.id, paused.confirmation))[0]?.text).toContain(board.action)
  await next.kernel.studioBatchStop(id, plan.id, true)
  vi.spyOn(next.parts, 'ffmpeg').mockResolvedValue({ path: 'ffmpeg', encoders: ['libx264'] })
  const replacement = await next.kernel.studioBatchPlan(id, next.session.bus.rev, spec)
  expect(replacement.blockers).toEqual([])
  expect((await next.kernel.studioBatchDisclosure(id, replacement.id, replacement.confirmation))[0]?.text).toContain(board.action)
  expect(next.session.ledger.total()).toEqual([])
})

it('sends no picture of a batch whose project changed while the gate was asking', async () => {
  const at = await project()
  const { kernel, session } = at
  const { documentId, plan } = await planned(at)
  const order = at.parts.spend.run.bind(at.parts.spend)
  vi.spyOn(at.parts.spend, 'run').mockImplementationOnce(async (...args) => {
    const { nodes } = session.bus.document
    const { film } = readFilm(nodes)
    const edit = filmEdit(film, { ...film, episodes: [{ ...film.episodes[0]!, name: '夏潮' }] }, nodes, 1)
    expect((await kernel.execute({ command: 'film.save', args: edit })).ok).toBe(true)
    return order(...args)
  })
  expect(await kernel.studioBatchRun(documentId, plan.id, plan.confirmation)).toMatchObject({ state: 'paused', spent: [] })
  expect(session.ledger.total()).toEqual([])
})

it('reports the first paid repair candidate when the next shot is repriced', async () => {
  const { kernel, session, parts, run, quote } = await project()
  const original = await run((await quote()).fingerprint)
  const initial = session.ledger.total()[0]!.amount
  const story = { ...episode.story, shots: [board, shot('second')] }
  const clips = boardClips(story.shots.map(({ id }) => ({ id, frames: 4 }))).map((clip) => ({
    ...clip,
    name: clip.id,
    source: original.source,
    inFrame: 0,
  }))
  const cut = { ...emptyCut(episode.activeCut), width: 96, height: 64, fps: 8, clips }
  const stored = storedCut(cut)
  let review = 0
  const reviewed = addFindings(
    { ...episode, story, cuts: [stored] },
    cut,
    clips.map(({ id }, i) => ({ code: 'anatomy', item: id, frame: i * 4, text: 'Check the shape' })),
    () => `review-${++review}`,
    1,
  )
  const { nodes } = session.bus.document
  const { film } = readFilm(nodes)
  const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, { ...film, episodes: [reviewed] }, nodes, 1) })
  if (!saved.ok) throw new Error(saved.message)
  const ids = reviewed.reviews.map(({ id }) => id)
  const operation = { type: 'repairLoop' as const, rounds: 1, ids, generate: true, cap: yuan(1) }
  const request = { documentId: session.documentId, episodeId: episode.id, cut: stored, rev: saved.rev, operation }
  const before = readFilm(session.bus.document.nodes).film
  const { approval } = await kernel.productionPlan(request)
  const check = parts.backends.check.bind(parts.backends)
  vi.spyOn(parts.backends, 'check').mockImplementation(async (...args) =>
    session.ledger.total()[0]!.amount > initial ? { ok: true, cost: yuan(0.6) } : check(...args),
  )
  const result = kernel.produceFilm({ ...request, approval: approval! }, 'repair')
  await expect(result).rejects.toThrow('制作计划、生成位置或素材已变')
  await expect(result).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('已生成的候选保留在画布上') })
  expect(session.ledger.total()).toEqual([yuan(initial + 0.5)])
  const after = session.bus.document.nodes
  const candidates = Object.values(after)
    .flatMap((node) => readImage(node) ?? [])
    .filter((card) => card.from === original.node)
  expect(candidates).toHaveLength(1)
  expect(shownResult(candidates[0]!)?.asset).toBeDefined()
  expect(readFilm(after).film).toEqual(before)
})

it.each(['approve', 'decline', 'cancel', 'change'])(
  'keeps a paid repair on the original candidate in automatic mode: %s',
  async (action) => {
    const { parts, session, kernel, run, quote } = await project()
    const original = await run((await quote()).fingerprint)
    const cut: Cut = {
      ...emptyCut('primary'),
      clips: [{ ...boardClips([{ id: board.id, frames: 24 }])[0]!, name: '浪', inFrame: 0, source: original.source }],
    }
    const plan = await regenerationEstimate(parts, session, {}, cut, board.id)
    const stop = new AbortController()
    const still = vi.fn()
    const turn = 'repair'
    parts.tools.register({
      name: 'test_repair',
      title: '修复镜头',
      description: 'Generate one approved candidate.',
      source: 'builtin',
      does: [],
      effect: 'run',
      input: z.object({}),
      async run(_, tool) {
        const candidate = await regenerate(parts, session, {}, cut, board.id, yuan(0.5), stop.signal, still, plan.fingerprint, tool)
        return { text: candidate.node }
      },
    })
    const repair = parts.dispatcher.call(
      'test_repair',
      {},
      { actor: 'agent:builtin', turn, account: 'owner', signal: fresh(), progress: () => undefined },
      { audience: 'builtin', tier: 'run', mode: 'auto' },
    )
    await vi.waitFor(() => expect(session.questions!.pending()).toHaveLength(1))
    const { id, node, lines } = session.questions!.pending()[0]!
    expect(node).toBeDefined()
    expect(session.ledger.turn(turn).total).toEqual([])
    if (action === 'change')
      still.mockImplementation(() => {
        throw new Error('剪辑已变更')
      })
    if (action === 'cancel') stop.abort()
    else await kernel.answerQuestion(id, replying(lines, action !== 'decline'))
    const result = await repair
    expect(result).toMatchObject(action === 'approve' ? { text: node } : { isError: true })
    expect(session.questions!.pending()).toEqual([])
    const candidates = Object.values(session.bus.document.nodes).filter((n) => readImage(n)?.from === original.node)
    expect(candidates.map((n) => n.id)).toEqual([node])
    expect(readImage(candidates[0])?.results).toHaveLength(action === 'approve' ? 1 : 0)
    expect(session.ledger.turn(turn).total).toEqual(action === 'approve' ? [yuan(0.5)] : [])
  },
)

it('regenerates a single fresh take without changing its live card, reference image or following shot', async () => {
  const { kernel, parts, session, quote, image, checkpoint } = await project()
  const { fingerprint } = await quote(image)
  const still = await generateShot(
    parts,
    session,
    {},
    episode,
    board,
    image,
    yuan(0),
    fresh(),
    unchanged,
    checkpoint,
    undefined,
    fingerprint,
  )
  expect(still.spent).toEqual([])
  const card = readImage(session.bus.document.nodes[still.node])!
  const video = shot('second', { ...board, id: 'second', imageIds: [still.node] })
  const generator = batchGenerators(parts, session, {}).find((c) => c.name.includes('演示视频'))!.id
  const approved = await batchEstimate(parts, session, {}, episode, video, generator)
  const original = await generateShot(
    parts,
    session,
    {},
    episode,
    video,
    generator,
    yuan(0.5),
    fresh(),
    unchanged,
    checkpoint,
    undefined,
    approved.fingerprint,
  )
  const recipe = readImage(session.bus.document.nodes[original.node])!.recipe!
  const edit = await kernel.execute({
    command: 'node.setParams',
    args: { id: original.node, params: { shotId: video.id, recipe: { ...recipe, count: 4, seed: 17 } } },
  })
  if (!edit.ok) throw new Error(edit.message)
  const before = session.bus.document
  const cut: Cut = {
    ...emptyCut('primary'),
    clips: [
      {
        id: 'wave',
        shotId: video.id,
        source: original.source,
        follows: true,
        name: '浪',
        speed: 1,
        inFrame: 0,
        frames: 24,
        volume: 1,
        fit: 'cover',
        transition: 'cut',
        transitionFrames: 0,
      },
    ],
  }
  const plan = await regenerationEstimate(parts, session, {}, cut, 'wave')
  expect(plan.cost).toEqual([yuan(0.5)])
  const candidate = await regenerate(parts, session, {}, cut, 'wave', yuan(0.5), fresh(), unchanged, plan.fingerprint)
  expect(candidate.spent).toEqual(plan.cost)
  const after = session.bus.document
  expect(readImage(after.nodes[candidate.node])).toMatchObject({ from: original.node, recipe: { seed: null, count: 1 } })
  expect(currentInputs(after, candidate.node)).toEqual([{ role: 'first', node: still.node, asset: still.source.asset }])
  expect(readImage(after.nodes[still.node])).toEqual(card)
  expect(after.nodes[original.node]).toEqual(before.nodes[original.node])
  expect(shotShows(after, video.id)).toEqual(shotShows(before, video.id))
  await expect(regenerationEstimate(parts, session, {}, { ...cut, locked: ['picture'] }, 'wave')).rejects.toThrow('锁定')
})
