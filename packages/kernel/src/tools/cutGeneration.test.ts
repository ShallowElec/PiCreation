import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { expect, it, onTestFinished, vi } from 'vitest'
import { shot } from '../fakeFilm'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import { addFindings } from '../shared/filmReview'
import { followCut, storedCut } from '../shared/followCut'
import { defaultRecipe, IMAGE, readImage, shownResult } from '../shared/image'
import { mediaOf } from '../shared/media'
import { emptyCut, type Cut } from '../shared/timeline'
import { SpendGate } from '../spend'
import { localProcesses } from '../testing'

const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))
const caller = agent(['view', 'edit', 'run'], { allowance: { amount: 5, currency: 'CNY' } })
interface ReadCut {
  documentId: string
  rev: number
  episodeId: string
  cutId: string
  clips: { id: string; start: number; frames: number; source: { picture?: string } }[]
  sounds: { track: string; start: number; frames: number; source: { kind: string } }[]
  shots: { versions: { picture: string; result: number }[] }[]
}
const target = ({ documentId, rev, episodeId, cutId }: ReadCut) => ({ documentId, rev, episodeId, cutId })

/** A real project and dispatcher. Only the demo backend runs: no credentials, download or provider spend. */
async function project(withModels = false) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-cut-agent-'))
  const plugins = join(root, 'plugins')
  await mkdir(plugins)
  if (withModels) {
    vi.stubEnv('PICREATION_MOCK_STEP_MS', '1')
    for (const plugin of ['fake-backend', 'steps-video'])
      await symlink(fileURLToPath(new URL(`../../../../plugins/${plugin}`, import.meta.url)), join(plugins, plugin))
  }
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0.0',
    builtInPlugins: plugins,
    fakeBackend: withModels,
    ...(bin && { ffmpeg: bin }),
  })
  onTestFinished(async () => {
    await kernel.close()
    if (withModels) vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  if (withModels) {
    await new Promise<void>((resolve) => {
      const check = async () => {
        const { backend, plugins } = await kernel.session()
        if (
          !backend.backends.some((b) => b.ready) ||
          !plugins.plugins.some((p) => p.id === 'picreation.steps-video' && p.state === 'active')
        )
          return
        offBackend()
        offPlugin()
        resolve()
      }
      const offBackend = kernel.on('backend', () => void check())
      const offPlugin = kernel.on('plugins', () => void check())
      void check()
    })
  }
  const results = await Promise.all(
    ['red', 'blue'].map(async (background) => {
      const png = await sharp({ create: { width: 96, height: 64, channels: 4, background } })
        .png()
        .toBuffer()
      return { asset: await kernel.importImage(png), width: 96, height: 64 }
    }),
  )
  const { backend } = await kernel.session()
  const recipe = defaultRecipe({ model: '', tier: '', width: 96, height: 64, count: 1 }, backend)
  const made = await kernel.execute({
    command: 'node.create',
    args: {
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: '海面', recipe, shotId: 'sea', results, current: 1, size: 260 },
    },
  })
  if (!made.ok) throw new Error(made.message)
  const original = (made.result as { id: string }).id
  const {
    document: { nodes },
  } = await kernel.session()
  const { film } = readFilm(nodes)
  const episode = film.episodes[0]!
  const cut: Cut = {
    ...emptyCut(episode.activeCut),
    width: 96,
    height: 64,
    fps: 8,
    clips: [1, 0].map((index) => ({
      id: index === 1 ? 'blue' : 'red',
      ...(index === 1 && { shotId: 'sea' }),
      name: '海面',
      source: mediaOf('海面', results[index]!, original),
      frames: 8,
      speed: 1,
      inFrame: 0,
      volume: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
    })),
  }
  const next = replaceEpisode(film, {
    ...episode,
    cuts: [storedCut(cut)],
    story: { ...episode.story, shots: [shot('sea', { action: '浪涌' })] },
  })
  const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
  if (!saved.ok) throw new Error(saved.message)

  async function ask(name: string, args: object, by = caller) {
    const { body } = await modern({ fetch: (request, principal) => kernel.mcp(request, principal) }, by, 'tools/call', {
      name,
      arguments: args,
    })
    if (!body.result) throw new Error(body.error?.message)
    const content = body.result['content'] as { type: string; text: string; data: string }[]
    return { text: content[0]!.text, images: content.filter((c) => c.type === 'image').map((c) => c.data), error: !!body.result['isError'] }
  }
  const call = async (name: string, args: object) => {
    const reply = await ask(name, args)
    if (reply.error) throw new Error(`${name}: ${reply.text}`)
    return reply
  }
  const read = async () => JSON.parse((await call('read_cut', {})).text) as ReadCut
  const edit = async (operation: object) => call('edit_timeline', { ...target(await read()), operations: [operation] })
  const inputs = async (frames: object[]) => {
    const { text } = await call('extract_cut_frames', { ...target(await read()), frames })
    return (JSON.parse(text) as { frames: { input: string }[] }).frames.map((f) => f.input)
  }
  const generate = async (picture: string, what = 'generate') => {
    const started = await call('generate', { items: [picture], what })
    const run = /\br\d+\b/.exec(started.text)?.[0]
    if (!run) throw new Error(started.text)
    const done = await call('wait_for_run', { runs: [run], timeout_s: 10 })
    expect(done.text).toContain('done, 1 new result')
    return done.text
  }
  const filmNow = async () => readFilm((await kernel.session()).document.nodes).film.episodes[0]!
  return { kernel, original, results, ask, call, read, edit, inputs, generate, filmNow }
}

async function colors(images: string[]) {
  return Promise.all(
    images.map(async (data) => {
      const { channels } = await sharp(Buffer.from(data, 'base64')).stats()
      return channels[0]!.mean > channels[2]!.mean ? 'red' : 'blue'
    }),
  )
}

it('resolves a project search result to the right picture and rejects an invented reference or an obsolete revision', async () => {
  const { read, call, ask, edit } = await project()
  const at = target(await read())
  const result = await call('search_cut_media', { ...at, query: '海面', kind: 'image' })
  expect(result.images).toEqual([])
  const { matches } = JSON.parse(result.text) as { matches: { ref: string; result: number }[] }
  const ref = matches.find((item) => item.result === 1)!.ref
  const request = { ...at, frames: [{ ref }] }
  expect(await colors((await call('inspect_cut_frames', request)).images)).toEqual(['blue'])
  expect((await ask('inspect_cut_frames', { ...at, frames: [{ ref: 'other' }] })).error).toBe(true)
  await edit({ type: 'title', at: 0, text: '浪', frames: 3 })
  expect((await ask('inspect_cut_frames', request)).error).toBe(true)
})

it('returns eight requested previews in order to a read-only client but saves at most four full-size frames', async () => {
  const { kernel, read, ask, inputs } = await project()
  const at = target(await read())
  const clips = ['blue', 'red', 'red', 'blue', 'red', 'blue', 'blue', 'red']
  const frames = clips.map((clip, frame) => ({ clip, frame }))
  const result = await ask('inspect_cut_frames', { ...at, frames }, agent(['view']))
  expect(await colors(result.images)).toEqual(clips)
  expect(JSON.parse(result.text)).toEqual({ frames })
  expect(await ask('inspect_cut_frames', { ...at, frames: [...frames, frames[0]] })).toMatchObject({ error: true, images: [] })
  expect(await ask('extract_cut_frames', { ...at, frames: frames.slice(0, 5) })).toMatchObject({ error: true, images: [] })
  expect((await kernel.session()).rev).toBe(at.rev)
  expect(await inputs(frames.slice(0, 4))).toHaveLength(4)
})

it('compares actual candidate images without switching takes and reuses the full-size inputs without regenerating them', async () => {
  const { kernel, read, call, ask, inputs, results, original } = await project()
  const start = await read()
  const frames = start.shots[0]!.versions.map(({ picture, result }) => ({ picture, result }))
  const request = { ...target(start), frames }
  const looked = await call('inspect_cut_frames', request)
  expect(await colors(looked.images)).toEqual(['red', 'blue'])
  expect((await kernel.session()).rev).toBe(start.rev)
  expect((await ask('extract_cut_frames', request, agent(['view']))).error).toBe(true)
  expect((await ask('extract_cut_frames', { ...request, documentId: 'other' })).error).toBe(true)
  const first = await inputs(frames)
  expect(await colors((await call('extract_cut_frames', request)).images)).toEqual(['red', 'blue'])
  expect(await inputs(frames)).toEqual(first)
  const { document } = await kernel.session()
  const prepared = Object.values(document.nodes).filter((n) => n.type === IMAGE && n.id !== original)
  expect(prepared.map((n) => shownResult(readImage(n)!)?.asset)).toEqual(results.map((r) => r.asset))
  expect(readImage(document.nodes[original])?.current).toBe(1)
})

/** A repair that generates another picture for the blue clip, which plays what its shot shows. */
async function repairing() {
  const at = await project(true)
  const { kernel } = at
  const { document, documentId, backend } = await kernel.session()
  const { film } = readFilm(document.nodes)
  const [episode] = film.episodes
  const played = followCut(document, episode!, episode!.cuts[0]!, backend)
  const cut = storedCut({ ...played, clips: played.clips.map((clip) => (clip.shotId ? { ...clip, follows: true } : clip)) })
  const reviewed = addFindings(
    { ...episode!, cuts: [cut] },
    followCut(document, episode!, cut, backend),
    [{ code: 'character', item: 'blue', frame: 2, text: '核实角色' }],
    () => 'identity',
    1,
  )
  const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, replaceEpisode(film, reviewed), document.nodes, 1) })
  if (!saved.ok) throw new Error(saved.message)
  const operation = { type: 'repairLoop' as const, rounds: 1, ids: ['identity'], generate: true, cap: { amount: 0, currency: 'CNY' } }
  return { ...at, request: { documentId, episodeId: episode!.id, cut, rev: saved.rev, operation } }
}

it.skipIf(!bin)('runs the approved recipe only once and keeps a semantic repair for human comparison, not automatic approval', async () => {
  const { kernel, original, filmNow, request } = await repairing()
  const before = await filmNow()
  const plan = await kernel.productionPlan(request)
  expect(plan.steps.join(' ')).toContain('海面')
  const run = () => kernel.produceFilm({ ...request, approval: plan.approval }, 'candidate')
  const going = run()
  // A card added while it generates is no reason to give up what was paid for.
  const added = { type: 'text', position: { x: 0, y: 0 }, params: { name: '便条', text: '补光' } }
  expect((await kernel.execute({ command: 'node.create', args: added })).ok).toBe(true)
  const outcome = await going
  expect(outcome.comparisons?.[0]?.after.kind, JSON.stringify(outcome.points)).toBe('image')
  expect(outcome.resolved ?? []).toEqual([])
  expect(outcome.basedOn).toBe((await kernel.session()).rev)
  await expect(run()).rejects.toMatchObject({ code: 'refused' })
  const { nodes } = (await kernel.session()).document
  const candidates = Object.values(nodes).flatMap((node) => (readImage(node)?.from === original ? [readImage(node)!] : []))
  expect(candidates).toHaveLength(1)
  expect(shownResult(candidates[0]!)?.asset).toBeDefined()
  expect(await filmNow()).toEqual(before)
})

it.skipIf(!bin).each([
  ['the film was edited', 'film'],
  ['the clip to repair came to show another picture', 'blue'],
  ['another shot came to show a picture', 'other'],
])('orders a repair, once it is agreed to, only where nothing it is for has changed: %s', async (_, what) => {
  const { kernel, original, results, request } = await repairing()
  const { approval } = await kernel.productionPlan(request)
  const order = SpendGate.prototype.run
  const change = async () => {
    const { nodes } = (await kernel.session()).document
    if (what === 'blue') return kernel.execute({ command: 'node.setParams', args: { id: original, params: { current: 0 } } })
    if (what === 'other') {
      const params = { ...readImage(nodes[original])!, shotId: 'cliff', results }
      return kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    }
    const { film } = readFilm(nodes)
    const [episode] = film.episodes
    const next = replaceEpisode(film, { ...episode!, cuts: [{ ...episode!.cuts[0]!, name: '改名' }] })
    return kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
  }
  // The gate asks a person here, who takes their time.
  vi.spyOn(SpendGate.prototype, 'run').mockImplementationOnce(async function (this: SpendGate, ...args) {
    expect((await change()).ok).toBe(true)
    return order.apply(this, args)
  })
  onTestFinished(() => void vi.restoreAllMocks())
  const outcome = await kernel.produceFilm({ ...request, approval: approval! }, 'candidate').then(
    () => 'made',
    (error: { code: string }) => error.code,
  )
  expect(outcome).toBe(what === 'other' ? 'made' : 'conflict')
  const { nodes } = (await kernel.session()).document
  const candidates = Object.values(nodes).flatMap((node) => (readImage(node)?.from === original ? [readImage(node)!] : []))
  expect(candidates.map(({ results }) => results.length)).toEqual([what === 'other' ? 1 : 0])
})

it.skipIf(!bin)('says that a candidate is there to use, not to make it again, where the film was edited as it was generated', async () => {
  const { kernel, request } = await repairing()
  const { approval } = await kernel.productionPlan(request)
  const order = SpendGate.prototype.run
  vi.spyOn(SpendGate.prototype, 'run').mockImplementationOnce(async function (this: SpendGate, ...args) {
    const ordered = await order.apply(this, args)
    const { nodes } = (await kernel.session()).document
    const { film } = readFilm(nodes)
    const [episode] = film.episodes
    const next = replaceEpisode(film, { ...episode!, cuts: [{ ...episode!.cuts[0]!, name: '改名' }] })
    expect((await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })).ok).toBe(true)
    return ordered
  })
  onTestFinished(() => void vi.restoreAllMocks())
  await expect(kernel.produceFilm({ ...request, approval: approval! }, 'candidate')).rejects.toThrow('已生成的候选保留在画布上')
})

type Pick = { clip: string; picture: string; result: number }
it.each<[string, boolean, (pick: Pick) => object]>([
  ['a version of the shot', false, (pick) => ({ type: 'candidate', ...pick })],
  ['a picture in its place', false, (pick) => ({ type: 'place', mode: 'replace', ...pick })],
  ['a picture over it', false, ({ picture, result }) => ({ type: 'place', mode: 'overwrite', at: 0, picture, result })],
  ['the version there is', true, ({ clip }) => ({ type: 'lockVersion', clip })],
  ['a trim', true, ({ clip }) => ({ type: 'trim', clip, edge: 'end', frames: 6 })],
])('sets %s on a shot whose picture changed since the cut was read: %s', async (_, taken, operation) => {
  const { kernel, original, ask, read } = await repairing()
  const at = await read()
  const { picture } = at.shots[0]!.versions[0]!
  const operations = [operation({ clip: 'blue', picture, result: 1 })]
  expect((await kernel.execute({ command: 'node.setParams', args: { id: original, params: { current: 0 } } })).ok).toBe(true)
  const { error, text } = await ask('edit_timeline', { ...target(at), operations })
  expect([error, text.includes('Call read_cut again')]).toEqual([!taken, !taken])
  expect(text.includes('镜头 1 的画面已更新')).toBe(!taken)
  const again = await ask('edit_timeline', { ...target(await read()), operations })
  expect(again.error, again.text).toBe(false)
})

it('regenerates an independent candidate from the shot recipe, never replacing the storyboard version', async () => {
  const { read, call, ask, generate, edit, filmNow, results, original } = await project(true)
  const card = (await read()).shots[0]!.versions[0]!.picture
  const before = await filmNow()
  await call('inspect_item', { item: card })
  const reply = await call('create_pictures', { forCut: true, pictures: [{ variantOf: card }] })
  const picture = /Added (p\d+)/.exec(reply.text)![1]!
  expect((await ask('generate', { items: [picture] }, agent(['view', 'edit']))).error).toBe(true)
  expect(await generate(picture)).toContain('result: 0')
  expect(await filmNow()).toEqual(before)
  await edit({ type: 'place', mode: 'replace', clip: 'blue', picture, result: 0 })
  const after = await filmNow()
  expect(after.cuts[0]!.clips[0]!.source!.nodeId).not.toBe(original)
  expect(after.cuts[0]!.clips[0]!.source!.asset).not.toBe(results[1]!.asset)
  expect((await read()).shots[0]!.versions.map((v) => v.picture)).toEqual([card, card])
})

it.skipIf(!bin)(
  'bridges actual endpoints, continues the selected video and places the scored video as an independent effects track',
  async () => {
    const { kernel, call, ask, read, inputs, edit, generate, filmNow } = await project(true)
    const modelFor = async (capability: string) => {
      const { text } = await call('find_models', { ready: true, capability })
      return /^(\S+) 「/m.exec(text)![1]!
    }
    const model = await modelFor('last-frame')
    const recipe = { model, output: 'video', prompt: '蓝色渐变到红色', duration: 2, fps: 8, width: 320, height: 180 }
    const bad = async (patch: object) => ask('create_pictures', { forCut: true, pictures: [{ ...recipe, ...patch }] })
    expect((await bad({ output: 'audio' })).error).toBe(true)
    expect((await bad({ duration: 3 })).error).toBe(true)
    const make = async (frames: object[]) => {
      const incoming = (await inputs(frames)).map((from, i) => ({ from, role: i === 0 ? 'first' : 'last' }))
      const reply = await call('create_pictures', { forCut: true, pictures: [{ ...recipe, inputs: incoming }] })
      const picture = /Added (p\d+)/.exec(reply.text)![1]!
      expect(await generate(picture)).toContain('video 2 s')
      return picture
    }
    const picture = await make([
      { clip: 'blue', frame: 'last' },
      { clip: 'red', frame: 'first' },
    ])
    await edit({ type: 'place', mode: 'bridge', clip: 'blue', picture })
    const cut = await read()
    const bridge = cut.clips[1]!
    expect(bridge).toMatchObject({ start: 8, frames: 16, source: { picture } })
    const { images } = await call('inspect_cut_frames', {
      ...target(cut),
      frames: ['first', 'last'].map((frame) => ({ clip: bridge.id, frame })),
    })
    expect(await colors(images)).toEqual(['blue', 'red'])
    const continuation = await make([{ clip: bridge.id, frame: 'last' }])
    await edit({ type: 'place', mode: 'extend', clip: bridge.id, picture: continuation })
    expect((await read()).clips[2]!.source.picture).toBe(continuation)

    const segment = await call('prepare_cut_segment', { ...target(await read()), clip: bridge.id })
    const { picture: item, start, frames } = JSON.parse(segment.text) as { picture: string; start: number; frames: number }
    const settings = { model: await modelFor('video-to-audio'), prompt: '浪花拍岸', keep: false }
    await call('edit_steps', { item, ops: [{ add: 'picreation.steps-video:soundtrack', settings }] })
    await generate(item, 'steps')
    await edit({ type: 'place', mode: 'audio', track: 'effects', picture: item, at: start, frames })
    const saved = (await filmNow()).cuts[0]!
    const sound = saved.sounds[0]!
    expect((await read()).sounds[0]).toMatchObject({
      track: 'effects',
      start: bridge.start,
      frames: bridge.frames,
      source: { kind: 'video' },
    })
    const scored = readImage((await kernel.session()).document.nodes[sound.source!.nodeId!])!
    expect(scored.results[0]!.asset).toBe(saved.clips[1]!.source!.asset)
    expect(sound.source!.asset).not.toBe(scored.results[0]!.asset)
    const processes = localProcesses(() => {})
    onTestFinished(() => processes.close())
    const audio: string[] = []
    await processes.run({
      name: 'ffprobe',
      command: 'ffprobe',
      args: ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', kernel.assetPath(sound.source!.asset)!],
      onLine: (stream, line) => {
        if (stream === 'stdout') audio.push(line)
      },
    })
    expect(audio).toContain('codec_type=audio')

    // A provider should get the selected window with its sound, not the discarded blue half of the source.
    await edit({ type: 'place', mode: 'replace', clip: bridge.id, picture: item })
    const before = (await kernel.session()).document.nodes
    const tail = await call('prepare_cut_segment', { ...target(await read()), clip: bridge.id, range: { start: 10, end: 16 } })
    const prepared = JSON.parse(tail.text) as { picture: string; frames: number; start: number }
    expect(prepared).toMatchObject({ frames: 6, start: bridge.start + 10 })
    const preview = await call('inspect_cut_frames', { ...target(await read()), frames: [{ picture: prepared.picture, frame: 'first' }] })
    expect(await colors(preview.images)).toEqual(['red'])
    const card = Object.values((await kernel.session()).document.nodes).find((n) => n.type === IMAGE && !before[n.id])
    const path = kernel.assetPath(shownResult(readImage(card!)!)!.asset)!
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'])
    const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4)
    expect(samples.length / 48_000).toBeCloseTo(0.75, 1)
    expect(samples.some((sample) => sample > 0.05)).toBe(true)
  },
  20_000,
)
