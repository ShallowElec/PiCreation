import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { expect, it, onTestFinished, vi } from 'vitest'
import { file, shot } from '../fakeFilm'
import { replying } from '../fixtures/decided'
import { createKernel } from '../kernel'
import type { Principal } from '../shared/auth'
import { refOf } from '../shared/creationMedia'
import { filmEdit, readFilm, replaceEpisode, type Episode } from '../shared/film'
import { followCut } from '../shared/followCut'
import { castOf, IMAGE, readImage, runRecipe } from '../shared/image'
import { boardClips, emptyCut, playedCut } from '../shared/timeline'

const page = {
  client: 'author',
  principal: {
    id: 'owner',
    name: 'Owner',
    kind: 'owner',
    scopes: ['view', 'edit', 'run', 'own'],
    createdAt: 0,
    expiresAt: null,
  } satisfies Principal,
}
const use = (name: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
const visuals = (args: NonNullable<Parameters<typeof fauxToolCall>[1]>) => use('prepare_cut_visuals', args)
const video = { model: 'fake-video', output: 'video', apply: true }
const read = () => use('read_cut', {})
type Target = { documentId: string; episodeId: string; cutId: string; rev: number }
const target = (text: string) => {
  const { documentId, rev, episodeId, cutId } = JSON.parse(text) as Target
  return { documentId, rev, episodeId, cutId }
}
type Report = Target & { shots: { shotId: string; state: string; matches?: { ref: string }[] }[]; items: string[] }
const report = (text: string) => JSON.parse(text) as Report
const preview = (text: string) => visuals(target(text))
type Step = (text: string) => ReturnType<typeof use>

/** Run the real dispatcher, consent, queue and project writes. The demo video engine charges only simulated CNY. */
async function project(steps: Step[], models = false) {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-visuals-'))
  const plugins = join(dir, 'plugins')
  await mkdir(plugins)
  if (models) {
    await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(plugins, 'fake-backend'))
    vi.stubEnv('PICREATION_MOCK_STEP_MS', '0')
  }
  const logs: { name: string; text: string; error: boolean; images: boolean }[] = []
  const answer: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role === 'user' && logs.at(-1)?.name === 'propose_plan') return steps.shift()!('')
    if (last?.role !== 'toolResult' || last.content[0]?.type !== 'text') throw new Error('Missing tool result')
    const { text } = last.content[0]
    logs.push({ name: last.toolName, text, error: !!last.isError, images: last.content.some((p) => p.type === 'image') })
    if (last.toolName === 'propose_plan' && text.includes('Not done yet')) return fauxAssistantMessage('等待授权')
    return steps.shift()?.(text) ?? fauxAssistantMessage('清单已核对')
  }
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    builtInPlugins: plugins,
    version: '1.2.3',
    fakeBackend: models,
    agentModels: () => fauxAgentModels([read(), ...Array.from({ length: steps.length + 2 }, () => answer)]),
  })
  onTestFinished(async () => {
    await kernel.close()
    if (models) vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })
  kernel.connect(page.client, page.principal)
  if (models)
    await expect.poll(async () => (await kernel.session()).backend.models.some((m) => m.id === 'fake-video'), { timeout: 5000 }).toBe(true)
  return {
    kernel,
    logs,
    reports: () => logs.filter((r) => r.name === 'prepare_cut_visuals' && !r.error).map((r) => report(r.text)),
    async image(background: string) {
      const bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background } })
        .png()
        .toBuffer()
      return { asset: await kernel.importImage(bytes), width: 64, height: 64 }
    },
    async card(params: object) {
      const outcome = await kernel.execute({
        command: 'node.create',
        args: { type: IMAGE, position: { x: 0, y: 0 }, params: { current: 0, recipe: null, size: 256, ...params } },
      })
      if (!outcome.ok) throw new Error(outcome.message)
      return (outcome.result as { id: string }).id
    },
    async save(change: Partial<Episode>) {
      const {
        document: { nodes },
      } = await kernel.session()
      const { film } = readFilm(nodes)
      const next = replaceEpisode(film, { ...film.episodes[0]!, ...change })
      const outcome = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
      if (!outcome.ok) throw new Error(outcome.message)
    },
    async view() {
      const { document, backend } = await kernel.session()
      const episode = readFilm(document.nodes).film.episodes[0]!
      const cuts = episode.cuts.map((stored) => followCut(document, episode, stored, backend))
      const cards = Object.values(document.nodes).filter((n) => n.type === IMAGE)
      return { document, episode, cuts, cards, backend }
    },
    async start() {
      const { turn } = (await kernel.dispatch('agentPrompt', ['准备并核对分镜画面'], page)) as { turn: string }
      const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
      let continued = false
      return {
        turn,
        async approval() {
          await expect.poll(receipt, { timeout: 5000 }).toBeDefined()
          const { questions, runs } = await kernel.session()
          expect(questions, JSON.stringify(logs)).toMatchObject([{ summary: '只生成缺失画面', lines: [{ effect: 'run' }] }])
          expect(runs).toEqual([])
          const [plan] = questions
          return async () => {
            await kernel.dispatch('answerQuestion', [plan!.id, replying(plan!.lines, true)], page)
            continued = true
          }
        },
        async finish() {
          await expect
            .poll(async () => (await kernel.agentState()).receipts[0], { timeout: 5000 })
            .toMatchObject({ outcome: 'done', ...(continued ? { turn: expect.not.stringMatching(turn) } : { reply: '清单已核对' }) })
          expect(steps).toEqual([])
        },
      }
    },
  }
}

function generate(): Step[] {
  let items: string[]
  return [
    (text) => {
      items = report(text).items
      return use('propose_plan', { summary: '只生成缺失画面', lines: [{ tool: 'generate', args: { items }, why: '制作候选视频' }] })
    },
    () => use('generate', { items }),
    (text) => use('wait_for_run', { runs: text.match(/\br\d+\b/g) ?? [], timeout_s: 10 }),
    read,
  ]
}

it(
  'previews a script, keeps anchored dialogue and foley, and undoes the board without losing later approved results',
  { timeout: 10000 },
  async () => {
    const p = await project(
      [
        preview,
        (text) => visuals({ ...target(text), ...video }),
        (text) => visuals({ ...target(text), apply: true }),
        ...generate(),
        (text) => visuals({ ...target(text), ...video }),
      ],
      true,
    )
    const script = '场景：雨夜车站\n父亲：伞带了吗？\n女儿：带了。\n音效：雨点敲伞'
    await p.save({ story: { title: '雨夜', script, shots: [] } })
    const start = await p.kernel.session()
    const turn = await p.start()
    const approve = await turn.approval()
    const [previewed, first, again] = p.reports()
    expect(previewed).toMatchObject({ rev: start.rev, changed: false, items: [] })
    expect(again).toMatchObject({ rev: first!.rev, changed: false, items: first!.items })
    expect(first!.items).toEqual([expect.stringMatching(/^p\d+$/), expect.stringMatching(/^p\d+$/), expect.stringMatching(/^p\d+$/)])
    const { episode, cards, document } = await p.view()
    expect(episode.story.shots.map(({ id }) => id)).toEqual(previewed!.shots.map(({ shotId }) => shotId))
    expect(episode.story.shots.map(({ sound }) => sound)).toEqual(['父亲：伞带了吗？', '女儿：带了。', '雨点敲伞'])
    for (const { anchor, source } of episode.story.shots) expect(script.slice(anchor!.start, anchor!.end)).toBe(source)
    for (const node of cards) {
      const card = readImage(node)!
      expect(card).toMatchObject({ results: [], recipe: { output: 'video', duration: 4, fps: 12, count: 1, width: 320, height: 180 } })
      expect(runRecipe(document, node.id, card.recipe!).prompt).toContain('雨夜车站')
    }
    await approve()
    await turn.finish()
    expect(p.logs.filter((r) => r.error)).toEqual([])
    expect(p.logs.filter((r) => r.name === 'prepare_cut_visuals').some((r) => r.images)).toBe(false)
    expect(p.logs.find((r) => r.name === 'wait_for_run')?.text.match(/done, 1 new result/g)).toHaveLength(3)
    expect(p.reports().at(-1)).toMatchObject({ changed: false, items: [], shots: Array(3).fill({ state: 'ready' }) })
    const final = await p.view()
    expect(final.cuts[0]!.clips.map((c) => c.source?.kind)).toEqual(['video', 'video', 'video'])
    expect(final.cards.map((node) => readImage(node)!.results.length)).toEqual([1, 1, 1])
    expect(await p.kernel.undoTurn(turn.turn)).toMatchObject({ ok: true })
    const undone = await p.view()
    expect(undone.episode.story).toEqual({ title: '雨夜', script, shots: [] })
    expect(undone.cuts[0]!.clips).toEqual([])
    // A paid take survives undo and keeps the prompt it followed before the shot disappeared.
    expect(undone.cards.map((node) => readImage(node)!.results)).toEqual(final.cards.map((node) => readImage(node)!.results))
    for (const node of undone.cards) expect(readImage(node)!.recipe!.prompt).toContain('雨夜车站')
  },
)

it('anchors repeated table quotes independently and keeps only the selected, runnable image recipe with its pinned location', async () => {
  let at: Target
  let ids: string[]
  const p = await project(
    [
      preview,
      (text) => {
        at = target(text)
        ids = report(text).shots.map((r) => r.shotId)
        return visuals({ ...at, apply: true, model: 'fake-video', output: 'image' })
      },
      () => visuals({ ...at, shotIds: ids.slice(1), model: 'moss-image-sft', apply: true }),
    ],
    true,
  )
  const still = await p.image('gray')
  const revision = {
    id: 'wet',
    created: 1,
    notes: '灰白砖墙',
    avoid: '霓虹',
    references: [{ ...still, name: '站台', kind: 'image' }],
    variant: '',
  }
  const params = { name: '车站', kind: 'place', current: 'wet', created: 1, revisions: [revision] }
  const saved = await p.kernel.execute({ command: 'film.save', args: { put: [{ id: 'entity/station', params }], remove: [] } })
  if (!saved.ok) throw new Error(saved.message)
  const script = '镜号\t原文\t时长\n1\t车站落雨。\t3s\n2\t车站落雨。\t4s\n3\t/private/notes\t4s'
  await p.save({ story: { title: '车站', script, shots: [] } })
  const turn = await p.start()
  await turn.finish()
  const { document, episode, cards, backend } = await p.view()
  expect(p.logs.filter((r) => r.error)).toHaveLength(1)
  expect(
    p.logs
      .filter((r) => r.name === 'prepare_cut_visuals')
      .map((r) => r.text)
      .join(''),
  ).not.toContain('/private/notes')
  expect(p.reports().at(-1)?.shots).toMatchObject([{ state: 'prepared' }, { state: 'blocked' }])
  expect(episode.story.shots.slice(0, 2).map((s) => s.anchor?.start)).toEqual([
    script.indexOf('车站落雨。'),
    script.lastIndexOf('车站落雨。'),
  ])
  expect(cards).toHaveLength(1)
  const node = cards[0]!
  const image = readImage(node)!
  expect(image.shotId).toBe(ids![1])
  expect(runRecipe(document, node.id, image.recipe!)).toMatchObject({
    model: 'moss-image-sft',
    output: 'image',
    prompt: expect.stringContaining('车站落雨'),
    negative: '霓虹',
  })
  expect(castOf(document, node.id, image.recipe!, backend)).toMatchObject([{ entityId: 'station', revisionId: 'wet', sent: [still.asset] }])
  expect((await p.kernel.session()).runs).toEqual([])
})

it('does not write on invalid targets or invented refs and fills only empty slots, preserving excluded, removed, protected and pinned edits', async () => {
  let at: Target
  let chosen: string
  const p = await project([
    (text) => {
      at = target(text)
      return visuals(at)
    },
    (text) => {
      chosen = report(text).shots.find((r) => r.shotId === 'gap')!.matches![0]!.ref
      return visuals({ ...at, apply: true, documentId: 'other' })
    },
    () => visuals({ ...at, apply: true, cutId: 'different' }),
    () => visuals({ ...at, apply: true, reuse: [{ shotId: 'gap', ref: 'unknown' }] }),
    () => visuals({ ...at, apply: true, reuse: [{ shotId: 'gap', ref: refOf(file('c')) }] }),
    () => visuals({ ...at, apply: true, reuse: [{ shotId: 'kept', ref: chosen }] }),
    () => visuals({ ...at, apply: true, reuse: [{ shotId: 'protected', ref: chosen }] }),
    () => visuals({ ...at, apply: true, shotIds: ['gap', 'new'], reuse: [{ shotId: 'gap', ref: chosen }] }),
    () => visuals({ ...at, apply: true }),
    read,
    preview,
  ])
  const [red, blue] = await Promise.all([p.image('red'), p.image('blue')])
  const step = { kind: 'picreation.basic:adjust', version: 1, settings: {} }
  const node = await p.card({
    name: '车站灯牌',
    results: [red],
    steps: [{ ...step, id: 'touch', on: true }],
    outputs: { touch: { ...blue, made: { input: red.asset, step } } },
  })
  await p.card({ name: '找不到的海面', results: [{ ...red, asset: file('c') }] })
  await p.card({ name: '清晨', shotId: 'new', results: [red] })
  const ids = ['kept', 'gap', 'gone', 'excluded', 'protected']
  const board = ids.map((id) => ({ id, frames: 32 }))
  const [kept, gap, , excluded, protectedClip] = boardClips(board)
  const pinned = { ...kept!, source: { ...red, kind: 'image' as const, name: '保留' }, frames: 12, fit: 'contain' as const }
  const cut = {
    ...emptyCut('cut-1'),
    board,
    clips: [
      pinned,
      { ...gap!, frames: 16, zoom: 2 },
      { ...gap!, id: 'part', frames: 16 },
      { ...excluded!, excluded: true },
      { ...protectedClip!, protected: true as const },
    ],
  }
  const shots = [...ids, 'new'].map((id) => shot(id, { action: id === 'gap' ? '车站灯牌' : id }))
  await p.save({ story: { title: '已剪版', script: '不应覆盖当前分镜', shots }, cuts: [cut] })
  const before = await p.view()
  const turn = await p.start()
  await turn.finish()
  expect(p.logs.filter((r) => r.error)).toHaveLength(7)
  const [first, applied, latest] = p.reports()
  expect(first?.shots.map((r) => r.state)).toEqual(['ready', 'choose', 'omitted', 'omitted', 'blocked', 'ready'])
  expect(chosen!).toBe(refOf(blue.asset))
  expect(applied?.items).toEqual([])
  expect(latest?.shots.map((r) => r.state)).toEqual(['ready', 'ready', 'omitted', 'omitted', 'blocked', 'ready'])
  const after = await p.view()
  expect(after.cards).toEqual(before.cards)
  expect(after.episode.story).toEqual(before.episode.story)
  expect(after.cuts[0]!.clips).toMatchObject([
    before.cuts[0]!.clips[0]!,
    { id: 'gap', source: { asset: blue.asset, nodeId: node }, frames: 16, zoom: 2 },
    { id: 'part', source: { asset: blue.asset }, frames: 16 },
    ...before.cuts[0]!.clips.slice(3),
    { shotId: 'new', source: { asset: red.asset } },
  ])
  expect(await p.kernel.undoTurn(turn.turn)).toMatchObject({ ok: true })
  expect((await p.view()).cuts).toEqual(before.cuts)
})

it('prepares a referenced candidate for a single edited shot without changing its other version, then places the verified video on that shot alone', async () => {
  const p = await project(
    [
      (text) => visuals({ ...target(text), ...video, shotIds: ['rain'] }),
      (text) => visuals({ ...target(text), ...video, shotIds: ['rain'] }),
      ...generate(),
      preview,
      (text) => visuals({ ...target(text), apply: true, reuse: [{ shotId: 'rain', ref: report(text).shots[0]!.matches![0]!.ref }] }),
    ],
    true,
  )
  const reference = await p.image('gray')
  const node = await p.card({ name: '车站首帧', results: [reference] })
  const board = [
    { id: 'rain', frames: 36 },
    { id: 'last', frames: 12 },
  ]
  const clips = boardClips(board)
  const cut = { ...emptyCut('cut-1'), board, clips, captions: [{ id: 'dialogue', start: 1, frames: 12, text: '下雨了' }] }
  const other = { ...cut, id: 'other', locked: ['picture' as const] }
  await p.save({
    story: { title: '', script: '', shots: [shot('rain', { action: '车站大雨', imageIds: [node] }), shot('last', { action: '末班车' })] },
    cuts: [cut, other],
  })
  const before = await p.view()
  const turn = await p.start()
  const approve = await turn.approval()
  const [first, again] = p.reports()
  expect(first).toMatchObject({ shots: [{ independent: true, recipe: { inputs: 1, duration: 2 } }] })
  expect(first!.items).toHaveLength(1)
  expect(again!.items).toEqual(first!.items)
  expect((await p.view()).cuts).toEqual(before.cuts)
  await approve()
  await turn.finish()
  expect(p.logs.filter((r) => r.error)).toEqual([])
  const after = await p.view()
  const result = readImage(after.cards.find((n) => n.id !== node)!)!.results[0]!
  expect(result.made?.inputs).toEqual([{ role: 'first', node, asset: reference.asset }])
  expect(after.cuts[1]).toEqual(before.cuts[1])
  expect(playedCut(after.cuts[0]!).captions).toEqual(playedCut(before.cuts[0]!).captions)
  expect(after.cuts[0]!.clips[0]).toMatchObject({ shotId: 'rain', frames: 36, source: { asset: result.asset, kind: 'video' } })
  expect(after.cuts[0]!.clips[1]).toEqual(before.cuts[0]!.clips[1])
})
