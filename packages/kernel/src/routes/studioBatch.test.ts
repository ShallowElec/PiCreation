import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall } from '@picreation/agent/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { OWNER } from '../auth'
import { shot } from '../fakeFilm'
import { journalFile } from '../film/batchJournal'
import { assessFilm } from '../filmAcceptance'
import { createKernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import { Project } from '../project'
import type { Principal } from '../shared/auth'
import { editCut } from '../shared/editCut'
import { emptyEpisode, filmEdit, readFilm, type Episode } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { NOTHING_OFFERED, readImage } from '../shared/image'
import { shotShows } from '../shared/shots'
import type { BatchPlan, BatchSpec, BatchStatus } from '../shared/studioBatch'
import { boardClips, emptyCut } from '../shared/timeline'
import * as registration from './studioBatch'

const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))
const local = { assemble: true, generate: false, rounds: 0, export: false }
const account: Principal = {
  id: 'author',
  name: 'Author',
  kind: 'owner',
  scopes: ['view', 'own', 'edit', 'run'],
  createdAt: 0,
  expiresAt: null,
}
const use = (name: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })

/** Only the demo plugin is installed. Its local, simulated provider exercises the real queue and ledger. */
async function project(models = false) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-batch-'))
  const plugins = join(root, 'plugins')
  await mkdir(plugins)
  if (models) {
    await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(plugins, 'fake-backend'))
    vi.stubEnv('PICREATION_MOCK_STEP_MS', '0')
  }
  let agentReport = ''
  const start = () =>
    createKernel({
      dataDir: join(root, 'data'),
      projectsDir: join(root, 'projects'),
      builtInPlugins: plugins,
      version: '1.2.3',
      fakeBackend: models,
      ...(bin && { ffmpeg: bin }),
      agentModels: () =>
        fauxAgentModels(
          models
            ? [
                use('studio_batch_status', {}),
                ({ messages }) => {
                  const last = messages.at(-1)
                  if (last?.role !== 'toolResult' || last.content[0]?.type !== 'text') throw new Error('Expected a batch status report')
                  agentReport = last.content[0].text
                  return use('run_studio_batch', {})
                },
                fauxAssistantMessage('结束'),
              ]
            : [
                use('studio_batch_status', {}),
                use('plan_studio_batch', { ...local, episodes: [{ number: 1 }, { number: 2 }] }),
                use('run_studio_batch', {}),
                fauxAssistantMessage('结束'),
              ],
        ),
    })
  let kernel = await start()
  onTestFinished(async () => {
    vi.restoreAllMocks()
    await kernel.close()
    if (models) vi.unstubAllEnvs()
    await rm(root, { force: true, recursive: true })
  })
  const target = async () => (await kernel.session()).documentId
  const film = async () => readFilm((await kernel.session()).document.nodes).film
  const status = async () => kernel.studioBatchStatus(await target())
  return {
    root,
    get kernel() {
      return kernel
    },
    get agentReport() {
      return agentReport
    },
    film,
    target,
    status,
    async restart() {
      await kernel.close()
      kernel = await start()
      return (await status()).batch!
    },
    async save(episodes: Episode[]) {
      const {
        document: { nodes },
      } = await kernel.session()
      const { film } = readFilm(nodes)
      const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, { ...film, episodes }, nodes, 1) })
      if (!saved.ok) throw new Error(saved.message)
    },
    async plan(spec: Partial<BatchSpec> = {}) {
      const { documentId, rev } = await kernel.session()
      return kernel.studioBatchPlan(documentId, rev, { ...local, episodeIds: (await film()).episodes.map((e) => e.id), ...spec })
    },
    async run(plan: BatchPlan) {
      return kernel.studioBatchRun(await target(), plan.id, plan.confirmation)
    },
  }
}

function scripts() {
  const a = emptyEpisode('episode-1', '开场')
  a.story.script = '场景：海岸\n灯塔亮起。\n船离开。'
  const b = emptyEpisode('second', '归航')
  b.story.script = '潮退。'
  return [a, b]
}

it('pauses between episodes, survives two restarts, then finishes exactly once on fresh confirmation', async () => {
  const p = await project()
  await p.save(scripts())
  const plan = await p.plan()
  expect(plan.blockers).toEqual([])
  const id = await p.target()
  await expect(p.run({ ...plan, confirmation: 'not-approved' })).rejects.toMatchObject({ code: 'conflict' })
  expect((await p.film()).episodes[0]!.story.shots).toEqual([])
  const stopped = Promise.withResolvers<BatchPlan>()
  const off = p.kernel.on('filmJob', (job) => {
    if (job.kind !== 'production' || job.progress < 50 || job.state !== 'running') return
    off()
    void p.kernel.studioBatchStop(id, plan.id, false).then(stopped.resolve, stopped.reject)
  })
  const run = p.run(plan)
  await expect(p.run(plan)).rejects.toMatchObject({ code: 'conflict' })
  const paused = await run
  expect(paused.state, paused.error).toBe('paused')
  expect(await stopped.promise).toEqual(paused)
  const [first, second] = (await p.film()).episodes
  expect(first!.story.shots).toMatchObject([{ scene: '海岸', source: '灯塔亮起。', anchor: { start: 6, end: 11 } }, { source: '船离开。' }])
  expect(first!.cuts[0]!.clips.map((clip) => clip.shotId)).toEqual(first!.story.shots.map((s) => s.id))
  expect(first!.reviews.some((r) => r.finding?.code === 'missing')).toBe(true)
  expect(second!.story.shots).toEqual([])
  const once = await p.restart()
  const twice = await p.restart()
  expect([once.state, twice.state]).toEqual(['paused', 'paused'])
  expect((await p.film()).episodes[1]!.story.shots).toEqual([])
  await expect(p.run(once)).rejects.toMatchObject({ code: 'conflict' })
  await expect(p.kernel.studioBatchRun(id, plan.id, twice.confirmation)).rejects.toMatchObject({ code: 'conflict' })
  const done = await p.run(twice)
  expect(done.state, done.error).toBe('done')
  expect((await p.film()).episodes).toMatchObject([first!, { story: { shots: [{ source: '潮退。' }] } }])
  await expect(p.run(twice)).rejects.toMatchObject({ code: 'conflict' })
})

it('isolates owners, allows local-only editing without run, and rejects stale plans and missing recipes', async () => {
  const p = await project()
  await p.save(scripts())
  const id = await p.target()
  const by = { principal: { ...account, account: 'one', scopes: ['own', 'edit'] as Principal['scopes'] } }
  const rev = (await p.kernel.session()).rev
  const spec = { ...local, episodeIds: ['episode-1'] }
  await p.kernel.dispatch('studioBatchPlan', [id, rev, spec], by)
  const status = (await p.kernel.dispatch('studioBatchStatus', [id], by)) as BatchStatus
  expect(status.generators).toEqual([])
  expect((await p.status()).batch).toBeUndefined()
  await expect(p.kernel.dispatch('studioBatchPlan', [id, rev, { ...spec, rounds: 1 }], by)).rejects.toMatchObject({ code: 'forbidden' })
  await expect(p.kernel.dispatch('studioBatchStatus', [id], { principal: { ...account, scopes: ['edit', 'run'] } })).rejects.toMatchObject({
    code: 'forbidden',
  })
  const blocked = await p.plan({ generate: true, cap: { amount: 0, currency: 'CNY' } })
  expect(blocked.blockers.join(' ')).toContain('参数')
  await expect(p.run(blocked)).rejects.toMatchObject({ code: 'refused' })
  const plan = await p.plan()
  const changed = scripts()
  changed[0]!.story.script = '另一部剧本。'
  await p.save(changed)
  await expect(p.run(plan)).rejects.toMatchObject({ code: 'conflict' })
  await expect(p.kernel.studioBatchStop(id, plan.id, true)).resolves.toMatchObject({ state: 'cancelled' })
  expect((await p.restart()).state).toBe('cancelled')
  expect((await p.film()).episodes[0]!.story.shots).toEqual([])
})

it('keeps locked tracks untouched and abandons unstarted work when cancelled during a save', async () => {
  const p = await project()
  const episodes = scripts()
  episodes[0]!.cuts[0]!.locked = ['picture']
  await p.save(episodes)
  const blocked = await p.plan()
  expect(blocked.blockers.join(' ')).toContain('锁定')
  await expect(p.run(blocked)).rejects.toMatchObject({ code: 'refused' })
  expect((await p.film()).episodes[0]!.story.shots).toEqual([])
  await p.save(scripts())
  const ready = await p.plan()
  const id = await p.target()
  const off = p.kernel.on('update', ({ broadcast }) => {
    if (broadcast.command !== 'film.save') return
    off()
    void p.kernel.studioBatchStop(id, ready.id, true)
  })
  const cancelled = await p.run(ready)
  expect(cancelled.state, cancelled.error).toBe('cancelled')
  const after = await p.restart()
  await expect(p.run(after)).rejects.toMatchObject({ code: 'conflict' })
  const [first, second] = (await p.film()).episodes
  expect(first!.story.shots.map((s) => s.action)).toEqual(['灯塔亮起。', '船离开。'])
  expect(second!.story.shots).toEqual([])
})

it.skipIf(!bin)(
  'measures a bad cut, applies only a verified local repair and preserves the unselected version',
  { timeout: 15000 },
  async () => {
    const p = await project()
    const ep = emptyEpisode('episode-1', '光线')
    const sharp = await loadSharp()
    const clips = await Promise.all(
      ['#aaaaaa', '#555555'].map(async (background, i) => {
        const bytes = await sharp({ create: { width: 96, height: 64, channels: 3, background } })
          .png()
          .toBuffer()
        const id = `shot-${i}`
        const source = { kind: 'image' as const, name: id, asset: await p.kernel.importImage(bytes) }
        return {
          id,
          shotId: id,
          name: id,
          source,
          inFrame: 0,
          frames: 16,
          speed: 1,
          volume: 1,
          fit: 'cover' as const,
          transition: 'cut' as const,
          transitionFrames: 0,
        }
      }),
    )
    ep.story.shots = clips.map((clip) => shot(clip.id))
    const version = { ...emptyCut('v2', '校色'), width: 96, height: 64, fps: 10, clips }
    ep.cuts.push(version)
    await p.save([ep])
    const plan = await p.plan({ assemble: false, cutIds: ['v2'], rounds: 1 })
    expect(plan.blockers).toEqual([])
    const result = await p.run(plan)
    expect(result.state, result.error).toBe('done')
    const [saved] = (await p.film()).episodes
    expect(saved!.cuts[0]).toEqual(ep.cuts[0])
    expect(saved!.cuts[1]?.clips[1]?.grade?.exposure, JSON.stringify(result.steps)).toBeGreaterThan(0)
    expect(saved!.reviews.find((r) => r.finding?.code === 'light')).toMatchObject({ cutId: 'v2', status: 'changed' })
  },
)

it.each(['decline', 'accept'] as const)('shows every episode before agent automation and respects %s', async (action) => {
  const p = await project()
  await p.save(scripts())
  const by = { client: 'studio', principal: account }
  p.kernel.connect(by.client, account)
  const { turn } = (await p.kernel.dispatch('agentPrompt', ['批量制作'], by)) as { turn: string }
  await expect.poll(async () => (await p.kernel.session()).asks.length).toBe(1)
  const [ask] = (await p.kernel.session()).asks
  const list = ask!.details?.find((detail) => detail.type === 'steps')
  expect(list?.steps.map((step) => step.text).join(' ')).toMatch(/开场.*审查.*归航.*审查/u)
  const other = { ...by, principal: { ...account, id: 'another-device' } }
  await expect(p.kernel.dispatch('session', [], other)).resolves.toMatchObject({ asks: [] })
  await expect(p.kernel.dispatch('answerAsk', [ask!.id, { action: 'accept', values: {} }], other)).rejects.toMatchObject({
    code: 'refused',
  })
  expect((await p.film()).episodes[0]!.story.shots).toEqual([])
  await p.kernel.dispatch('answerAsk', [ask!.id, action === 'accept' ? { action, values: {} } : { action }], by)
  await expect
    .poll(async () => (await p.kernel.agentState()).receipts.find((r) => r.turn === turn))
    .toMatchObject({ outcome: action === 'accept' ? 'done' : 'error' })
  expect((await p.film()).episodes.map((e) => e.story.shots.length)).toEqual(action === 'accept' ? [2, 1] : [0, 0])
  expect((await p.kernel.undoTurn(turn)).ok).toBe(action === 'accept')
  expect((await p.film()).episodes.map((e) => e.story.shots)).toEqual([[], []])
})

it.skipIf(!bin)('discloses the exact script-derived request only to the approving person, never the model or a declined run', async () => {
  const p = await project(true)
  const [ep] = scripts()
  ep!.story.script = '蓝色海湾静悄悄。'
  await p.save([ep!])
  const video = async () => (await p.status()).generators.find((g) => g.name.includes('演示视频'))
  await expect.poll(video, { timeout: 5000 }).toBeDefined()
  const plan = await p.plan({ generate: true, generator: (await video())!.id, cap: { amount: 1, currency: 'CNY' } })
  expect(plan.blockers).toEqual([])
  const by = { client: 'approval', principal: account }
  p.kernel.connect(by.client, account)
  const { turn } = (await p.kernel.dispatch('agentPrompt', ['继续这个计划'], by)) as { turn: string }
  await expect.poll(async () => (await p.kernel.session()).asks.length).toBe(1)
  const [ask] = (await p.kernel.session()).asks
  expect(ask!.details?.some((d) => d.type === 'text' && d.text.includes('蓝色海湾静悄悄'))).toBe(true)
  expect(p.agentReport).toContain('generate')
  expect(p.agentReport).not.toContain('蓝色海湾静悄悄')
  for (const missing of ['own', 'run']) {
    const principal = { ...account, scopes: account.scopes.filter((scope) => scope !== missing) }
    await expect(p.kernel.dispatch('session', [], { ...by, principal })).resolves.toMatchObject({ asks: [] })
    await expect(p.kernel.dispatch('answerAsk', [ask!.id, { action: 'accept', values: {} }], { ...by, principal })).rejects.toMatchObject({
      code: 'refused',
    })
  }
  await p.kernel.dispatch('answerAsk', [ask!.id, { action: 'decline' }], by)
  await expect.poll(async () => (await p.kernel.agentState()).receipts.find((r) => r.turn === turn)).toMatchObject({ outcome: 'error' })
  expect((await p.film()).episodes[0]!.story.shots).toEqual([])
  expect((await p.status()).batch?.state).toBe('planned')
})

it.skipIf(!bin)(
  'recovers the project-save/journal gap without repeating a demo charge, then renders and inspects the approved cut',
  { timeout: 20000 },
  async () => {
    const registered = vi.spyOn(registration, 'studioBatchRoutes')
    const p = await project(true)
    const ep = emptyEpisode('episode-1', '潮汐')
    ep.story.script = '镜号\t画面\t时长\n1\t海浪\t2s'
    ep.cuts = [{ ...emptyCut('cut-1'), width: 96, height: 64, fps: 8 }]
    await p.save([ep])
    const video = async () => (await p.status()).generators.find((g) => g.name.includes('演示视频'))
    await expect.poll(video, { timeout: 5000 }).toBeDefined()
    const generator = (await video())!.id
    const generate = { generate: true, export: true, generator }
    const low = await p.plan({ ...generate, cap: { amount: 0.49, currency: 'CNY' } })
    expect(low.cost).toEqual([{ amount: 0.5, currency: 'CNY' }])
    await expect(p.run(low)).rejects.toMatchObject({ code: 'refused' })
    const plan = await p.plan({ ...generate, cap: { amount: 0.5, currency: 'CNY' } })
    expect(plan.blockers).toEqual([])
    const id = await p.target()
    await expect(p.run(plan)).rejects.toThrow('发送内容')
    const disclosure = await p.kernel.studioBatchDisclosure(id, plan.id, plan.confirmation)
    expect(disclosure[0]?.text).toContain('海浪')
    expect(JSON.stringify(await p.status())).not.toContain('海浪')
    await expect(p.kernel.dispatch('studioBatchRun', [id, plan.id, plan.confirmation], { client: 'another-page' })).rejects.toThrow(
      '发送内容',
    )
    const file = await journalFile(join(p.root, 'data'), (await p.kernel.session()).project.dir, OWNER)
    expect(await readFile(file, 'utf8')).not.toContain('海浪')
    // A hard exit here leaves the old journal and the new project. Replay those exact bytes into the next real kernel.
    let interrupted: Buffer | undefined
    const save = Project.prototype.save
    const spy = vi.spyOn(Project.prototype, 'save').mockImplementation(async function (this: Project, document) {
      await save.call(this, document)
      const first = readFilm(document.nodes).film.episodes[0]!.story.shots[0]
      if (interrupted || !first || !shotShows(document, first.id)) return
      interrupted = await readFile(file)
      void p.kernel.studioBatchStop(id, plan.id, false)
    })
    const paused = await p.run(plan)
    expect(paused.state, paused.error).toBe('paused')
    expect(interrupted, paused.error).toBeDefined()
    spy.mockRestore()
    await writeFile(file, interrupted!)
    await p.restart()
    const recovered = await p.restart()
    expect(recovered).toMatchObject({ state: 'paused', spent: low.cost, blockers: [] })
    expect(recovered.steps.find((step) => step.kind === 'generate')?.state).toBe('done')
    const done = await p.run(recovered)
    expect(done.state, done.error).toBe('done')
    expect(done.spent).toEqual(low.cost)
    const { document } = await p.kernel.session()
    const cards = Object.values(document.nodes).flatMap((node) => readImage(node) ?? [])
    const [finished] = (await p.film()).episodes
    expect(cards).toMatchObject([{ shotId: finished!.story.shots[0]!.id, results: [{ kind: 'video' }] }])
    const cut = followCut(document, finished!, finished!.cuts[0]!, NOTHING_OFFERED)
    const [output] = finished!.exports
    expect(output).toMatchObject({ frames: 16, fps: 8, video: { kind: 'video', width: 96, height: 64 } })
    expect(cut.clips[0]?.source?.asset).toBe(cards[0]!.results[0]!.asset)
    for (const source of [output!.video, ...output!.stills]) expect(existsSync(p.kernel.assetPath(source.asset)!)).toBe(true)
    const session = registered.mock.calls.at(-1)![0].current()
    expect(await assessFilm(session, {})).toMatchObject({ delivered: true, delivery: { exportId: output!.id } })
    const changed = editCut(cut, { type: 'replaceTake', clip: cut.clips[0]!.id, source: output!.stills[0]! })
    await p.save([{ ...finished!, cuts: [storedCut(changed)] }])
    expect((await assessFilm(session, {})).reason).toContain('成片与当前剪辑或镜头版本不一致')
  },
)

it('keeps the embedded caption evidence of an agent batch export after reopening', async () => {
  const registered = vi.spyOn(registration, 'studioBatchRoutes')
  const p = await project(true)
  const ep = emptyEpisode('episode-1', 'Opening')
  ep.story.shots = [shot('sea')]
  const sharp = await loadSharp()
  const bytes = await sharp({ create: { width: 96, height: 64, channels: 3, background: '#aaaaaa' } })
    .png()
    .toBuffer()
  const source = { kind: 'image' as const, name: 'sea', asset: await p.kernel.importImage(bytes) }
  const clips = [{ ...boardClips([{ id: 'sea', frames: 8 }])[0]!, source }]
  const captions = [{ id: 'cue', start: 0, frames: 6, text: 'Sea' }]
  ep.cuts = [{ ...emptyCut(ep.activeCut), width: 96, height: 64, fps: 8, clips, captions }]
  await p.save([ep])
  expect((await p.plan({ assemble: false, export: true })).blockers).toEqual([])
  const by = { client: 'approval', principal: account }
  p.kernel.connect(by.client, account)
  const { turn } = (await p.kernel.dispatch('agentPrompt', ['继续这个计划'], by)) as { turn: string }
  await expect.poll(async () => (await p.kernel.session()).asks.length).toBe(1)
  const [ask] = (await p.kernel.session()).asks
  const ended = Promise.withResolvers<void>()
  const off = p.kernel.on(
    'agent',
    ({ receipts }) => {
      if (receipts.some((entry) => entry.turn === turn)) ended.resolve()
    },
    account,
  )
  await p.kernel.dispatch('answerAsk', [ask!.id, { action: 'accept', values: {} }], by)
  await ended.promise
  off()
  expect((await p.restart()).state).toBe('done')
  const session = registered.mock.calls.at(-1)![0].current()
  expect(await assessFilm(session, { captions: true })).toMatchObject({ delivered: true, captions: 1 })
})
