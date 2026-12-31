import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { expect, it, onTestFinished, vi } from 'vitest'
import { shot } from '../fakeFilm'
import { replying } from '../fixtures/decided'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import { BUILTIN } from '../shared/agentMode'
import type { Principal } from '../shared/auth'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { IMAGE, readImage } from '../shared/image'
import { emptyCut, playedCut, type Cut } from '../shared/timeline'

const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))
const page = {
  client: 'audio',
  principal: {
    id: 'owner',
    name: 'Owner',
    kind: 'owner',
    scopes: ['view', 'edit', 'run', 'own'],
    createdAt: 1,
    expiresAt: null,
  } satisfies Principal,
}
type Request = NonNullable<Parameters<typeof fauxToolCall>[1]>
const use = (name: string, args: Request) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
type Step = (text: string) => ReturnType<typeof use>
interface Report {
  rev: number
  items: { cue: string; shotId: string; state: string; track: string; picture?: string; reason?: string }[]
  generate: string[]
  steps: string[]
}
async function studio(models = false) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-cut-audio-'))
  const plugins = join(root, 'plugins')
  await mkdir(plugins)
  if (models) {
    vi.stubEnv('PICREATION_MOCK_STEP_MS', '1')
    for (const name of ['fake-backend', 'steps-video'])
      await symlink(fileURLToPath(new URL(`../../../../plugins/${name}`, import.meta.url)), join(plugins, name))
  }
  let steps: Step[] = []
  let response: { text: string; error: boolean; images: boolean } | undefined
  const answer: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role === 'toolResult' && last.content[0]?.type === 'text') {
      response = { text: last.content[0].text, error: !!last.isError, images: last.content.some((c) => c.type === 'image') }
      if (response.error) return fauxAssistantMessage('未执行')
      if (last.toolName === 'propose_plan' && response.text.includes('Not done yet')) return fauxAssistantMessage('等待授权')
    }
    return steps.shift()?.(response?.text ?? '') ?? fauxAssistantMessage('完成')
  }
  const kernel = await createKernel({
    projectsDir: join(root, 'projects'),
    dataDir: join(root, 'data'),
    version: '1.0',
    builtInPlugins: plugins,
    fakeBackend: models,
    ...(bin && { ffmpeg: bin }),
    agentModels: () => fauxAgentModels(Array.from({ length: 48 }, () => answer)),
  })
  kernel.connect(page.client, page.principal)
  onTestFinished(async () => {
    await kernel.close()
    if (models) vi.unstubAllEnvs()
    await rm(root, { force: true, recursive: true })
  })
  if (models)
    await expect
      .poll(async () => {
        const { backend, plugins } = await kernel.session()
        return (
          backend.backends.some((b) => b.ready) && plugins.plugins.some((p) => p.id === 'picreation.steps-video' && p.state === 'active')
        )
      })
      .toBe(true)
  const save = async (shots: ReturnType<typeof shot>[], cut?: Cut) => {
    const { nodes } = (await kernel.session()).document
    const { film } = readFilm(nodes)
    const episode = film.episodes[0]!
    const next = replaceEpisode(film, { ...episode, story: { ...episode.story, shots }, ...(cut && { cuts: [storedCut(cut)] }) })
    const result = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
    if (!result.ok) throw new Error(result.message)
  }
  async function call(actions: Step[], approve = false) {
    response = undefined
    steps = actions
    const { turn } = (await kernel.dispatch('agentPrompt', ['核对声音材料'], page)) as { turn: string }
    const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
    await expect.poll(receipt, { timeout: 10000 }).toBeDefined()
    if (approve) {
      const { questions, runs } = await kernel.session()
      expect(questions, (await receipt())?.reply).toMatchObject([
        { summary: '按分镜准备对白和现场声音', lines: [{ effect: 'run' }, { effect: 'run' }] },
      ])
      expect(runs).toEqual([])
      const [plan] = questions
      await kernel.dispatch('answerQuestion', [plan!.id, replying(plan!.lines, true)], page)
      await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 10000 }).not.toBe(turn)
    }
    const reply = () => response
    const result = reply()
    if (!result || result.error) throw new Error(result?.text ?? (await receipt())?.message)
    return result
  }
  async function audio(args: Request = {}) {
    const { documentId, rev } = await kernel.session()
    const result = await call([() => use('prepare_cut_audio', { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1', ...args })])
    expect(result.images).toBe(false)
    return JSON.parse(result.text) as Report
  }
  async function timeline() {
    const { document, backend } = await kernel.session()
    const episode = readFilm(document.nodes).film.episodes[0]!
    return playedCut(followCut(document, episode, episode.cuts[0]!, backend))
  }
  async function run(plan: Report) {
    const batches = [
      { what: 'generate', items: plan.generate },
      { what: 'steps', items: plan.steps },
    ]
    const actions: Step[] = [
      () =>
        use('propose_plan', {
          summary: '按分镜准备对白和现场声音',
          lines: batches.map((args) => ({ tool: 'generate', args, why: '生成候选' })),
        }),
    ]
    for (const batch of batches)
      actions.push(
        () => use('generate', batch),
        (text) => use('wait_for_run', { runs: text.match(/\br\d+\b/gu) ?? [], timeout_s: 10 }),
      )
    // The demo sound models are free; explicit review still has to cover both batches.
    await kernel.setAgentMode({ agent: BUILTIN, mode: 'review', here: false })
    const result = await call(actions, true)
    await kernel.setAgentMode({ agent: BUILTIN, mode: 'auto', here: false })
    expect(result.text).toContain('done, 1 new result')
  }
  return { kernel, save, audio, timeline, run }
}

it('reports only non-musical board cues, their frame clocks and missing models without inventing assets or bypassing permissions', async () => {
  const { kernel, save, audio } = await studio()
  await save([
    shot('line', { duration: '2', held: true, source: '父亲（轻声）：到了。' }),
    shot('platform', { duration: '3', held: true, sound: '环境音：雨声\n音效：0.5s 脚步\n配乐：钢琴曲' }),
    shot('music', { source: '配乐：清晨', sound: '清晨', action: '配乐：清晨' }),
  ])
  const before = await kernel.session()
  const report = await audio({ apply: true })
  expect(report.items).toMatchObject([
    {
      shotId: 'line',
      track: 'dialogue',
      speaker: '父亲',
      text: '到了。',
      start: 0,
      frames: 48,
      state: 'blocked',
      reason: expect.stringContaining('配音'),
    },
    { shotId: 'platform', track: 'ambience', text: '雨声', start: 48, frames: 72, state: 'blocked' },
    { shotId: 'platform', track: 'effects', text: '脚步', start: 60, frames: 60, state: 'blocked' },
  ])
  await expect(audio({ sounds: [{ shotId: 'line', track: 'effects', prompt: 'background music' }] })).rejects.toThrow('非音乐')
  await expect(audio({ apply: true, documentId: 'other' })).rejects.toThrow('changed')
  const { body } = await modern({ fetch: (r, p) => kernel.mcp(r, p) }, agent(['view', 'edit']), 'tools/call', {
    name: 'prepare_cut_audio',
    arguments: { documentId: before.documentId, rev: before.rev, episodeId: 'episode-1', cutId: 'cut-1' },
  })
  expect(body.result?.['isError'] || body.error).toBeTruthy()
  expect(await kernel.session()).toMatchObject({ rev: before.rev, runs: [] })
})

it.skipIf(!bin)(
  'fills only uncovered dialogue, ambience and timed foley using editable, independently run cards and keeps authored captions and manual edits',
  async () => {
    const { kernel, save, audio, timeline, run } = await studio(true)
    const picture = await kernel.importImage(
      await sharp({ create: { width: 96, height: 64, channels: 3, background: 'blue' } })
        .png()
        .toBuffer(),
    )
    const model = (await kernel.session()).backend.models.find((m) => m.capabilities.includes('text-to-speech'))!.id
    const cut: Cut = {
      ...emptyCut('cut-1'),
      fps: 8,
      width: 96,
      height: 64,
      cast: [{ speaker: '岚', model, voice: 'auto', speed: 1.2, emotion: '低声' }],
      clips: ['first', 'last'].map((id) => ({
        id,
        shotId: id,
        name: id,
        inFrame: 0,
        frames: 16,
        speed: 1,
        source: { asset: picture, kind: 'image', name: '车站' },
        volume: 1,
        fit: 'contain',
        transition: 'cut',
        transitionFrames: 0,
      })),
      captions: [{ id: 'sub', start: 2, frames: 12, text: '岚：快走！', style: { size: 3 } }],
    }
    const shots = [shot('first', { sound: '岚：原稿。' }), shot('last', { sound: '父亲：伞呢？\n环境声：细雨\n拟音：1s 脚步声' })]
    await save(shots, cut)
    const preview = await audio()
    expect(preview.items).toMatchObject([
      { cue: 'sub', text: '快走！', state: 'missing', speed: 1.2 },
      { track: 'dialogue', text: '伞呢？' },
      { track: 'ambience', start: 16, frames: 16 },
      { track: 'effects', start: 24, frames: 8 },
    ])
    expect((await kernel.session()).rev).toBe(preview.rev)
    const plan = await audio({ apply: true })
    expect(plan.generate).toHaveLength(2)
    expect(plan.steps).toHaveLength(2)
    // Asked for once more at the revision it had read, it finds its own cards and makes no second set.
    expect(await audio({ rev: preview.rev, apply: true })).toMatchObject({ generate: plan.generate, steps: plan.steps })
    expect(await audio({ apply: true })).toEqual(plan)
    const prepared = await kernel.session()
    expect(prepared.runs).toEqual([])
    const cards = Object.values(prepared.document.nodes).flatMap((n) => readImage(n) ?? [])
    expect(cards.filter((p) => p.recipe)).toMatchObject([
      { name: expect.stringContaining('低声'), recipe: { prompt: '快走！' } },
      { recipe: { prompt: '伞呢？' } },
    ])
    expect(cards.filter((p) => !p.recipe).map((p) => p.steps[0]?.settings)).toMatchObject([
      { prompt: '细雨', keep: false },
      { prompt: '脚步声', keep: false },
    ])
    await run(plan)
    const ready = await audio({ action: 'place' })
    expect(ready.items, JSON.stringify(ready)).toEqual(
      expect.arrayContaining(plan.items.map((row) => expect.objectContaining({ cue: row.cue, state: 'ready' }))),
    )
    const applied = await audio({ action: 'place', apply: true })
    const placed = await timeline()
    expect(placed.sounds).toMatchObject([
      { track: 'dialogue', start: 2, transcript: '快走！' },
      { track: 'dialogue', start: 16, transcript: '伞呢？' },
      { track: 'ambience', start: 16, frames: 16, source: { kind: 'video' } },
      { track: 'effects', start: 24, frames: 8, source: { kind: 'video' } },
    ])
    expect(placed.captions).toMatchObject([{ ...cut.captions[0] }, { text: '伞呢？', start: 16, soundId: placed.sounds[1]!.id }])
    expect(placed.clips.map((c) => c.source?.asset)).toEqual([picture, picture])
    expect(await audio({ apply: true })).toMatchObject({ rev: applied.rev, generate: [], steps: [] })
    expect((await audio({ action: 'place', apply: true })).rev).toBe(applied.rev)
    expect(await timeline()).toEqual(placed)
    const manual = { ...placed.sounds[2]!, id: 'room', frames: 8, volume: 0.17 }
    await save(shots, { ...cut, sounds: [manual, { ...placed.sounds[0]!, id: 'actor', volume: 0.5, transcript: '临时对白' }] })
    const gaps = await audio()
    expect(gaps.items).toMatchObject([
      { cue: 'sub', state: 'blocked' },
      { track: 'dialogue', state: 'ready' },
      { track: 'ambience', start: 24, frames: 8 },
      { track: 'effects', state: 'ready' },
    ])
    expect((await timeline()).sounds).toMatchObject([
      { id: 'room', volume: 0.17 },
      { id: 'actor', volume: 0.5 },
    ])

    // Re-score a video with an existing soundtrack. The model must receive picture only.
    await save(shots, { ...cut, clips: [cut.clips[0]!, { ...cut.clips[1]!, source: placed.sounds[2]!.source }] })
    const before = (await kernel.session()).document.nodes
    expect((await audio({ apply: true, tracks: ['ambience'] })).steps).toHaveLength(1)
    const input = Object.values((await kernel.session()).document.nodes).find((n) => n.type === IMAGE && !before[n.id])
    const path = kernel.assetPath(readImage(input!)!.results[0]!.asset)!
    const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', path]).toString()
    expect(streams).toContain('codec_type=video')
    expect(streams).not.toContain('codec_type=audio')
  },
  20000,
)

it.skipIf(!bin)(
  'reuses a labelled project sound without any generation backend and aligns the audible onset, not the file head',
  async () => {
    const { kernel, save, audio, timeline } = await studio()
    const samples = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      "aevalsrc='0.1*gte(t,0.25)':s=48000:d=1",
      '-f',
      'wav',
      'pipe:1',
    ])
    const asset = await kernel.importMedia(
      (async function* () {
        yield samples
      })(),
    )
    const imported = await kernel.execute({
      command: 'node.create',
      args: {
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: {
          name: '敲门声.wav',
          recipe: null,
          current: 0,
          size: 256,
          results: [{ kind: 'audio', asset, width: 512, height: 128, duration: 1 }],
        },
      },
    })
    if (!imported.ok) throw new Error(imported.message)
    await save([shot('front', { source: '音效：敲门声', sound: '敲门声', held: true, duration: '2' })])
    expect(await audio({ apply: true })).toMatchObject({ items: [{ track: 'effects', state: 'ready' }], generate: [], steps: [] })
    await audio({ action: 'place', apply: true })
    expect((await timeline()).sounds).toMatchObject([{ track: 'effects', start: 0, inFrame: 6, frames: 18, source: { asset } }])
    expect((await kernel.session()).runs).toEqual([])
  },
)
