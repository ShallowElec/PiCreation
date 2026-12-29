/** The same stateless MCP calls a client makes. Only the project's FFmpeg is used, never the network or a graphics card. */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall } from '@picreation/agent/testing'
import { Components } from '../components'
import { card, shot } from '../fakeFilm'
import { fakeFfmpeg } from '../film/fakeFfmpeg'
import { assessFilm } from '../filmAcceptance'
import { replying } from '../fixtures/decided'
import { dispatching } from '../fixtures/dispatching'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import { agent, modern } from '../mcp/testing'
import { ProcessSupervisor } from '../processes'
import { Project } from '../project'
import { Session } from '../session'
import { CANCELLED } from '../shared/activity'
import type { Principal } from '../shared/auth'
import { filmEdit, filmId, readFilm, replaceEpisode } from '../shared/film'
import { filmUnderWay } from '../shared/filmExport'
import { storedCut } from '../shared/followCut'
import { readImage } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { emptyCut, type Cut } from '../shared/timeline'

let dir: string
let kernel: Kernel
let principal: Principal
let cut: Cut
const reader = { ...agent(['view']), mode: { is: 'review' as const } }
const mcp = { fetch: (request: Request, who: Principal) => kernel.mcp(request, who) }

async function call(name: string, args: object, who = principal) {
  const { body } = await modern(mcp, who, 'tools/call', { name, arguments: args })
  if (body.error) throw new Error(body.error.message)
  const content = body.result!['content'] as { type: string; text: string; data: string; uri: string; mimeType: string }[]
  return { text: content[0]!.text, content, error: body.result!['isError'] === true }
}

const episode = async () => readFilm((await kernel.session()).document.nodes).film.episodes[0]!

async function save(next: Cut) {
  const { nodes } = (await kernel.session()).document
  const { film } = readFilm(nodes)
  const first = film.episodes[0]!
  const shots = ['red', 'blue'].map((id, i) => shot(id, { action: id, number: `${i + 1}`, duration: '1s' }))
  const board = { ...first, story: { ...first.story, shots }, cuts: [storedCut(next)] }
  const args = filmEdit(film, replaceEpisode(film, board), nodes, 1)
  expect(await kernel.execute({ command: 'film.save', args })).toMatchObject({ ok: true })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-agent-film-'))
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.0',
    fakeBackend: true,
    agentModels: () =>
      fauxAgentModels([
        fauxAssistantMessage(fauxToolCall('export_film', { format: 'webm', captions: 'none' }), { stopReason: 'toolUse' }),
        ({ messages }) => fauxAssistantMessage(JSON.stringify(messages.findLast((m) => m.role === 'toolResult'))),
      ]),
  })
  const token = { name: 'Studio', kind: 'agent', scopes: ['view', 'edit', 'own'], ttlMs: null }
  principal = ((await kernel.admin('tokens.create', [token])) as { principal: Principal }).principal
  const sharp = await loadSharp()
  const size = { width: 128, height: 72 }
  const assets = await Promise.all(
    ['#dc332f', '#175fdb'].map(async (background) =>
      kernel.importImage(
        await sharp({ create: { ...size, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    ),
  )
  cut = {
    ...emptyCut('cut-1'),
    ...size,
    fps: 12,
    clips: assets.map((asset, i) => ({
      id: `clip-${i}`,
      name: `灯光 ${i}`,
      source: { kind: 'image', asset, name: `灯光 ${i}`, ...size },
      inFrame: 0,
      frames: 6,
      speed: 1,
      fit: 'cover',
      transition: i === 1 ? 'fade' : 'cut',
      transitionFrames: i === 1 ? 3 : 0,
      volume: 1,
    })),
    captions: [{ id: 'caption', start: 0, frames: 4, text: 'The signal' }],
  }
  await save(cut)
  const nodes = ['red', 'blue'].map((key, i) => {
    const { type, position, params } = card(key, i === 0 ? [assets[1]!, assets[0]!] : [assets[i]!], key)
    return { key, type, position, params }
  })
  expect(await kernel.execute({ command: 'canvas.paste', args: { nodes, edges: [] } })).toMatchObject({ ok: true })
  vi.spyOn(Components.prototype, 'found').mockRejectedValue(new Error('must not install'))
  vi.spyOn(Components.prototype, 'present').mockResolvedValue(null)
})

afterEach(async () => {
  await kernel.close()
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

it.each<[object, string]>([
  [{ at: 1 }, 'read_film'],
  [{ from: 0.7, to: 0.2 }, 'read_film'],
  [{ shots: [9] }, 'read_film'],
  [{ at: 0, count: 2 }, 'not both'],
  [{ at: 0.25 }, 'FFmpeg'],
])('refuses the preview %j with a next step and no install', async (args, why) => {
  expect(await call('look_at_film', args, reader)).toMatchObject({ error: true, text: expect.stringContaining(why) })
  expect(Components.prototype.found).not.toHaveBeenCalled()
  expect((await kernel.session()).questions).toEqual([])
})

it.each<[Principal, object, string]>([
  [agent(['view', 'edit']), { format: 'mp4' }, '全部'],
  [agent(['view', 'own']), { format: 'webm' }, 'connection'],
  [agent(['view', 'edit', 'own']), { cancel: ['j4'] }, 'handle'],
  [agent(['view', 'edit', 'own']), { format: 'webm', exports: [{}] }, 'not a mix'],
])('refuses an export outside the scope or with incompatible options: %j %j', async (who, args, why) => {
  expect(await call('export_film', args, who)).toMatchObject({ error: true, text: expect.stringContaining(why) })
  expect((await kernel.session()).filmJob).toBeNull()
  expect(Components.prototype.found).not.toHaveBeenCalled()
})

it.each([
  ['empty', 'edit_cut'],
  ['no take', 'edit_shots'],
  ['short picture', 'edit_captions_and_sound'],
])('names what to fix before exporting a cut with %s', async (problem, tool) => {
  if (problem === 'empty') {
    cut.clips = []
    cut.captions = []
  } else if (problem === 'no take') delete cut.clips[0]!.source
  else {
    cut.captions[0]!.frames = 20
    vi.mocked(Components.prototype.present).mockResolvedValue({ path: 'ffmpeg', encoders: [] })
  }
  await save(cut)
  const result = await call('export_film', { captions: 'srt' })
  expect(result).toMatchObject({ error: true, text: expect.stringContaining(tool) })
  expect(/\bi\d+\b/.test(result.text)).toBe(problem !== 'empty')
  expect((await kernel.session()).filmJob).toBeNull()
})

it('asks before installing FFmpeg in auto, even when nobody has a page open', async () => {
  const result = await call('export_film', { format: 'webm' })
  expect(result.text).toContain('q1')
  const { questions, filmJob } = await kernel.session()
  expect(JSON.stringify(questions)).toContain('FFmpeg')
  expect(filmJob).toBeNull()
  expect(Components.prototype.found).not.toHaveBeenCalled()
})

it.each([false, true])('honours 禁止下载 on export without blocking an installed encoder (installed: %s)', async (installed) => {
  if (installed) installedEncoder()
  const { turn } = await kernel.agentPrompt('导出当前剪辑，禁止下载。')
  const reply = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)?.reply
  await expect.poll(reply).toMatch(installed ? /wait_for_run/ : /下载/)
  expect(Components.prototype.found).not.toHaveBeenCalled()
  expect((await kernel.session()).questions).toEqual([])
  const done = expect.objectContaining({ state: 'done' })
  await expect.poll(async () => (await kernel.session()).filmJob).toEqual(installed ? done : null)
})

it('never downloads without approval if FFmpeg disappears after the gate', async () => {
  vi.mocked(Components.prototype.present).mockResolvedValueOnce({ path: 'ffmpeg', encoders: ['libvpx-vp9'] })
  expect(await call('export_film', { format: 'webm' })).toMatchObject({ error: true, text: expect.stringContaining('FFmpeg') })
  expect(Components.prototype.found).not.toHaveBeenCalled()
  expect((await kernel.session()).filmJob).toBeNull()
})

it('stops FFmpeg while checking the fonts before a job has even started', async () => {
  const encoders = ['libvpx-vp9']
  const { runtime } = fakeFfmpeg(cut, encoders)
  vi.mocked(Components.prototype.present).mockResolvedValue({ path: 'ffmpeg', encoders })
  const stop = vi.spyOn(ProcessSupervisor.prototype, 'stop').mockResolvedValue()
  let checking: string | undefined
  vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(async (_owner, handle, { command, args, name }, onLine) => {
    if (args.includes('verbose')) {
      checking = handle
      await kernel.dispatch('stopAgent', [`external:${principal.id}`], {})
    }
    return runtime.process.run({ command, args, name, onLine })
  })
  const result = await call('export_film', { format: 'webm', captions: 'burn' })
  expect(result).toMatchObject({ error: true, text: expect.stringContaining('停止') })
  expect(stop).toHaveBeenCalledWith('picreation.film', checking)
  expect((await kernel.session()).filmJob).toBeNull()
})

function installedEncoder() {
  const encoders = ['libvpx-vp9', 'libopus']
  const { runtime } = fakeFfmpeg(cut, encoders)
  vi.mocked(Components.prototype.present).mockResolvedValue({ path: 'ffmpeg', encoders })
  vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(async (_owner, _handle, { name, command, args, cwd }, onLine) =>
    runtime.process.run({ name, command, args, ...(cwd ? { cwd } : {}), onLine }),
  )
}

const acceptance = async () => JSON.parse((await call('read_film', { parts: ['cut'] })).text).acceptance

it('pairs each queued cut with its film and SRT even when asked for the results in reverse order', async () => {
  installedEncoder()
  const { timeline } = JSON.parse((await call('read_film', { parts: ['cut'] })).text)
  const copy = await call('edit_captions_and_sound', {
    copy: '重逢」\n「版',
    operations: [{ op: 'write', item: timeline.captions[0].id, text: '又见面了' }],
  })
  expect(JSON.parse(copy.text)).toMatchObject({ cut: 'c2', copiedFrom: 'c1' })
  const exports = ['c2', 'c1'].map((cut) => ({ cut, format: 'webm', captions: 'srt' }))
  const started = await call('export_film', { exports })
  expect(started.text).toMatch(/^j1: running \(webm\).*c2「重逢』 『版」.*\nj2: queued \(webm\).*c1「剪辑 1」/)

  const result = await call('wait_for_run', { runs: ['j2', 'j1'] })
  const [original, originalSrt, reunion, reunionSrt] = result.text.split('\n')
  expect(original).toMatch(/^j2: done, 12 frames at 12 fps\..*c1「剪辑 1」/)
  expect(originalSrt).toMatch(/^ {2}SRT: .*The signal/)
  expect(reunion).toMatch(/^j1: done, 12 frames at 12 fps\..*c2「重逢』 『版」/)
  expect(reunionSrt).toMatch(/^ {2}SRT: .*又见面了/)
  const files = result.content.filter(({ type }) => type === 'resource_link')
  expect(files).toMatchObject([{ name: 'j2.webm' }, { name: 'j1.webm' }])
  expect(original).toContain(files[0]!.uri)
  expect(reunion).toContain(files[1]!.uri)
})

it('keeps a verified export over a restart, but not across a different take of exactly the same length', async () => {
  installedEncoder()
  const start = await call('export_film', { format: 'webm', captions: 'embedded' })
  expect(start.text).toMatch(/Not delivered yet.*wait_for_run/)
  const done = await call('wait_for_run', { runs: ['j1'] })
  expect(done.text).toContain('已核对成片文件')
  const facts = await call('wait_for_run', { runs: ['j1'], images: false })
  expect(facts.text).toBe(done.text)
  expect(facts.content).toContainEqual(expect.objectContaining({ type: 'resource_link', mimeType: 'video/webm' }))
  expect(await acceptance()).toMatchObject({ delivered: true, job: 'j1', shots: 2, ready: 2, captions: 1, seconds: 1 })
  const { project } = await kernel.session()
  await kernel.newProject()
  await kernel.openProject(project.dir)
  const reopened = await acceptance()
  expect(reopened).toMatchObject({ delivered: true })
  await save({ ...cut, name: '重剪版', clips: cut.clips.toReversed() })
  const previous = await call('wait_for_run', { runs: [reopened.job] })
  expect(previous.text).toMatch(/c1「剪辑 1」.*尚未通过交付核验/)
  const overwrite = await call('edit_cut', { cut: 'c1', operations: [{ op: 'rename', name: '未读的新名字' }] })
  expect(overwrite).toMatchObject({ error: true, text: expect.stringContaining('read_film') })
  expect(await acceptance()).toMatchObject({ delivered: false, seconds: 1, reason: expect.stringContaining('不一致') })
  await save(cut)
  expect(await acceptance()).toMatchObject({ delivered: true })
})

it('accepts a film made entirely of overlays until its visible take changes at the same length', async () => {
  const [first, second] = cut.clips
  const layer = { ...first!, source: first!.source!, start: 0, frames: 12, lane: 1 }
  cut.clips = []
  cut.overlays = [layer]
  await save(cut)
  installedEncoder()
  await call('export_film', { format: 'webm', captions: 'none' })
  await call('wait_for_run', { runs: ['j1'] })
  expect(await acceptance()).toMatchObject({ delivered: true, shots: 1, ready: 1, seconds: 1 })
  await save({
    ...cut,
    name: '新片名',
    overlays: [
      { ...layer, name: '新层名' },
      { ...layer, id: 'unused', excluded: true },
    ],
  })
  expect((await acceptance()).delivered).toBe(true)
  await save({ ...cut, overlays: [{ ...layer, source: second!.source! }] })
  expect(await acceptance()).toMatchObject({ delivered: false, seconds: 1, reason: expect.stringContaining('不一致') })
})

it.each<[string, (cut: Cut) => void]>([
  ['grade', (cut) => (cut.clips[0]!.grade = { exposure: 1, temperature: 0, contrast: 1, saturation: 1 })],
  ['playback direction', (cut) => (cut.clips[0]!.retime = { reverse: true })],
  ['adjustment', (cut) => (cut.adjustments = [{ id: 'flip', name: '翻转', start: 0, frames: 6, effects: [{ type: 'flipX' }] }])],
  ['subtitle style', (cut) => (cut.captions[0]!.style = { color: '#00FF00' })],
  ['default lettering', (cut) => (cut.captionStyle = { font: 'mono' })],
  ['mix automation', (cut) => (cut.sounds[0]!.keyframes = [{ frame: 0, volume: 0.4 }])],
  ['ducking', (cut) => (cut.sounds[0]!.master!.duck![0]!.volume = 0.2)],
])('withdraws an otherwise identical export after a change to %s', async (_, edit) => {
  const asset = await kernel.importMedia(
    (async function* () {
      yield Buffer.from('0000001066747970', 'hex')
    })(),
  )
  const source = { asset, kind: 'video' as const, name: '海边', duration: 1 }
  cut.clips[0]!.source = source
  const master = { gain: 1, denoise: false, enhance: false, duck: [{ frame: 0, volume: 0.6 }] }
  cut.sounds = [{ id: 'bed', source, track: 'music', start: 0, inFrame: 0, frames: 12, volume: 1, fadeIn: 0, fadeOut: 0, master }]
  await save(cut)
  installedEncoder()
  await call('export_film', { format: 'webm', captions: 'burn' })
  await call('wait_for_run', { runs: ['j1'] })
  expect((await acceptance()).delivered).toBe(true)
  edit(cut)
  await save(cut)
  expect(await acceptance()).toMatchObject({ delivered: false, seconds: 1, reason: expect.stringContaining('不一致') })
})

async function exportVoice(lines: Cut['captions'], captions: 'srt' | 'embedded') {
  const asset = await kernel.importMedia(
    (async function* () {
      yield Buffer.from('RIFF0000WAVE')
    })(),
  )
  const source = { asset, kind: 'audio' as const, duration: 1, name: '对白' }
  cut.sounds = [{ id: 'voice', track: 'dialogue', source, start: 0, frames: 12, inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 }]
  cut.captions = lines.map((line) => ({ ...line, soundId: 'voice' }))
  await save(cut)
  installedEncoder()
  await call('read_film', {})
  await call('export_film', { format: 'webm', captions })
  await call('wait_for_run', { runs: ['j1'] })
}

const calls = [0, 6].map((start) => ({ id: `cue${start}`, text: 'Hello?', start, frames: 6 }))

it.each(['srt', 'embedded'] as const)('withdraws delivery when repeated words need two cues instead of one in %s', async (captions) => {
  await exportVoice(calls, captions)
  expect(await acceptance()).toMatchObject({ delivered: true, captions: 1 })
  await save({ ...cut, captions: calls })
  expect(await acceptance()).toMatchObject({ delivered: false, captions: 2 })
  await save(cut)
  expect((await acceptance()).delivered).toBe(true)
})

it('keeps a verified sidecar when detaching an overlapping line leaves the exported cues unchanged', async () => {
  const echo = { id: 'echo', text: 'Hello?', start: 6, frames: 3 }
  await exportVoice([...calls, echo], 'srt')
  expect(await acceptance()).toMatchObject({ delivered: true, captions: 2 })
  await save({ ...cut, captions: [...cut.captions.slice(0, 2), echo] })
  expect(await acceptance()).toMatchObject({ delivered: true, captions: 2 })
})

it('keeps delivery when detaching one of two coincident echoes only changes storage order after grouping', async () => {
  const first = { id: 'one', text: 'Hello?', start: 0, frames: 4 }
  const echo = { ...first, id: 'two', start: 4 }
  await exportVoice([first, echo, { ...first, id: 'three', start: 8, text: 'There!' }, { ...echo, id: 'four' }], 'embedded')
  expect(await acceptance()).toMatchObject({ delivered: true, captions: 3 })
  await save({ ...cut, captions: cut.captions.with(1, echo) })
  expect(await acceptance()).toMatchObject({ delivered: true, captions: 3 })
})

it('matches the requested format, audio and subtitles against the saved film, not the timeline or a sidecar', async () => {
  installedEncoder()
  await call('export_film', { format: 'webm', captions: 'srt' })
  const file = await call('wait_for_run', { runs: ['j1'] })
  expect(file.text).toContain('The signal')
  const { project } = await kernel.session()
  await kernel.newProject()
  const { session } = await dispatching(project.dir)
  try {
    const goal = { shots: 2, seconds: 1, orientation: 'landscape' as const, format: 'webm' as const }
    expect(await assessFilm(session, goal)).toMatchObject({ delivered: true, captions: 1 })
    expect((await assessFilm(session, { ...goal, captions: true })).reason).toContain('字幕')
    expect((await assessFilm(session, { ...goal, format: 'mp4' })).reason).toContain('MP4')
    expect((await assessFilm(session, { ...goal, silent: true })).reason).toContain('音轨')
  } finally {
    await session.close()
  }
})

it.each(['removed', 'overwritten'])('withdraws delivery and the link when an inspected file is %s', async (change) => {
  installedEncoder()
  await call('export_film', { format: 'webm', captions: 'none' })
  const wait = () => call('wait_for_run', { runs: ['j1'] })
  expect((await wait()).text).toContain('已核对成片文件')
  const file = kernel.assetPath((await episode()).exports[0]!.video.asset)!
  if (change === 'removed') await rm(file)
  else await writeFile(file, Buffer.from('00000000', 'hex'))
  const result = await wait()
  expect(result.text).toContain('File missing or changed')
  expect(result.content.some((entry) => entry.type === 'resource_link')).toBe(false)
  expect(await acceptance()).toMatchObject({ delivered: false, reason: expect.stringContaining('文件') })
})

it('reports each export in the task that started it, even when a queued film is cancelled before the first ends', async () => {
  installedEncoder()
  const release = Promise.withResolvers<void>()
  vi.spyOn(Project.prototype, 'takeFile').mockImplementationOnce(async () => {
    await release.promise
    throw new KernelError('unavailable', '无法保存成片 /private/renders/film.webm token=not-for-display')
  })
  await save({ ...cut, captions: [] })
  const title = '导出三份成片'
  const task = /\bt\d+\b/.exec((await call('start_task', { title })).text)![0]
  const output = { format: 'webm', captions: 'srt' }
  const started = await call('export_film', { task, exports: [output, output, output] })
  try {
    expect(started.text).toContain('j3: queued')
    expect(await acceptance()).toMatchObject({ delivered: false, exporting: true, job: 'j1' })
    const cancel = () => call('export_film', { task, cancel: ['j3'] }, { ...principal, mode: { is: 'review' } })
    expect((await cancel()).text).toContain('Not done yet')
    const [question] = (await kernel.session()).questions
    expect((await kernel.activity({})).entries.find((e) => e.tool === 'export_film')?.title).toMatch(/取消.*j3/)
    await kernel.answerQuestion(question!.id, replying(question!.lines, true))
    expect((await cancel()).text).toContain('Cancelled: j3')
    const { entries } = await kernel.activity({})
    expect(entries.find((e) => e.kind === 'run' && e.title.includes('j3'))).toMatchObject({ outcome: 'failed', reason: CANCELLED })
    expect(entries.filter((e) => e.kind === 'run' && e.outcome === 'running')).toHaveLength(2)
  } finally {
    release.resolve()
  }
  const result = await call('wait_for_run', { task, runs: ['j1', 'j2', 'j3'] })
  expect(result.text).toMatch(/j1: failed.*c1「剪辑 1」[\s\S]*j2: done[\s\S]*j3: cancelled.*c1「剪辑 1」/)
  const { entries } = await kernel.activity({})
  const batch = entries.findLast((e) => e.tool === 'export_film')!
  const runs = entries.filter((e) => e.kind === 'run')
  expect(runs).toHaveLength(3)
  const saved = await episode()
  const target = filmId('cut', saved.id, cut.id)
  for (const run of runs) {
    expect(run).toMatchObject({ of: [batch.id], outside: true, actor: `external:${principal.id}`, turn: batch.turn, task: title })
    expect(run.targets).toMatchObject([{ id: target }])
  }
  expect(runs.find((e) => e.title.includes('j1'))).toMatchObject({ outcome: 'failed', reason: expect.stringContaining('无法保存成片') })
  expect(JSON.stringify(runs)).not.toMatch(/private\/renders|not-for-display/)
  const done = runs.find((e) => e.title.includes('j2'))
  expect(done).toMatchObject({ id: saved.exports[0]!.id, outcome: 'done' })
  expect(done!.title).not.toContain('SRT')
})

it('leaves interrupted exports in their original project, not as failures or cancellations', async () => {
  installedEncoder()
  const saving = Promise.withResolvers<void>()
  vi.spyOn(Project.prototype, 'takeFile').mockImplementationOnce(async (_path, signal) => {
    saving.resolve()
    return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const { project } = await kernel.session()
  const output = { format: 'webm', captions: 'none' }
  expect((await call('export_film', { exports: [output, output] })).text).toContain('j2: queued')
  await saving.promise
  await kernel.newProject()
  expect((await kernel.activity({})).entries.filter((e) => e.kind === 'run')).toEqual([])
  await kernel.openProject(project.dir)
  const runs = (await kernel.activity({})).entries.filter((e) => e.kind === 'run')
  expect(runs).toHaveLength(2)
  for (const run of runs) expect(run).toMatchObject({ outcome: 'unfinished', reason: expect.stringContaining('中断') })
})

async function chooseRed(blue: boolean) {
  const { nodes } = (await kernel.session()).document
  const card = Object.values(nodes).find((node) => readImage(node)?.shotId === 'red')!
  const args = { shot: 'red', card: card.id, asset: cut.clips[blue ? 1 : 0]!.source!.asset }
  expect(await kernel.execute({ command: 'shot.use', args })).toMatchObject({ ok: true })
}

async function agreedExport() {
  const who = { ...principal, mode: { is: 'review' as const } }
  const run = () => call('export_film', { format: 'webm', captions: 'none' }, who)
  expect((await run()).text).toContain('Not done yet')
  const [question] = (await kernel.session()).questions
  await kernel.answerQuestion(question!.id, replying(question!.lines, true))
  return run
}

it.each(['another result on the same card', 'another order of shots'])('asks again before an approved cut plays %s', async (change) => {
  vi.mocked(Components.prototype.present).mockResolvedValue({ path: 'ffmpeg', encoders: [] })
  await save({ ...cut, clips: [], captions: [], follows: true })
  await chooseRed(false)
  const run = await agreedExport()
  if (change.startsWith('another result')) await chooseRed(true)
  else {
    const moved = await kernel.execute({ command: 'shot.move', args: { shot: 'blue', after: null } })
    if (!moved.ok) throw new Error(moved.message)
  }
  expect((await run()).text).toContain('Not done yet')
  expect((await kernel.session()).filmJob).toBeNull()
})

const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name)
const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((folder) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(folder, exe(name)))))

describe.skipIf(!bin)('using the actual film renderer', { timeout: 15_000 }, () => {
  beforeEach(() => {
    vi.mocked(Components.prototype.present).mockResolvedValue({ path: join(bin!, exe('ffmpeg')), encoders: ['libvpx-vp9'] })
  })

  async function preview(args: object) {
    const before = (await kernel.session()).rev
    const { content, text } = await call('look_at_film', args, reader)
    expect(content[1]).toMatchObject({ type: 'image', mimeType: 'image/webp' })
    expect(await kernel.session()).toMatchObject({ rev: before, questions: [], filmJob: null })
    const sharp = await loadSharp()
    return { text, image: sharp(Buffer.from(content[1]!.data, 'base64')) }
  }

  it.each<[object, string, number, number]>([
    [{ at: 0.5, captions: 'none' }, '0.500s', 0, 19],
    [{ shots: [2], at: 0 }, '0.000s', 171, 255],
  ])('shows the requested frame to a read-only agent, %j', async (args, time, minBlue, maxBlue) => {
    const { text, image } = await preview(args)
    expect(text).toContain(time)
    const pixel = await image.resize(1, 1).raw().toBuffer()
    expect(pixel[0]).toBeLessThan(60)
    expect(pixel[2]).toBeGreaterThanOrEqual(minBlue)
    expect(pixel[2]).toBeLessThanOrEqual(maxBlue)
  })

  it('shows both ends of the sampled range on one sheet to a read-only agent', async () => {
    const { text, image } = await preview({ from: 0, to: 1, count: 3, captions: 'none' })
    expect(text).toContain('0.000s')
    expect(text).toContain('0.917s')
    const { width, height } = await image.metadata()
    expect(Math.max(width ?? 0, height ?? 0)).toBeLessThanOrEqual(1568)
    const pixels = await image.resize(16, 16, { fit: 'fill' }).raw().toBuffer()
    const redMinusBlue = Array.from({ length: 16 * 16 }, (_, i) => pixels[i * 3]! - pixels[i * 3 + 2]!)
    expect(Math.max(...redMinusBlue)).toBeGreaterThan(100)
    expect(Math.min(...redMinusBlue)).toBeLessThan(-100)
  })

  it.each([['srt'], ['none']] as const)('returns the finished %s export over MCP, not a poster or a local path', async (captions) => {
    const started = await call('export_film', { format: 'webm', captions })
    expect(started.text).toContain('j1: running')
    const final = await call('wait_for_run', { runs: ['j1'] })
    expect(final.text).toContain('j1: done, 12 frames at 12 fps')
    expect(final.text.includes('The signal')).toBe(captions === 'srt')
    const [record] = (await episode()).exports
    const title = (await kernel.activity({})).entries.find((e) => e.id === record!.id)!.title
    expect(title).toContain('1s')
    expect(title).toContain('128×72')
    expect(title.includes('SRT')).toBe(captions === 'srt')
    const link = final.content[1]!
    expect(link).toMatchObject({ type: 'resource_link', uri: `picreation://asset/${record!.video.asset}`, mimeType: 'video/webm' })
    const { body } = await modern(mcp, principal, 'resources/read', { uri: link.uri })
    const [resource] = body.result!['contents'] as [{ blob: string; mimeType: string }]
    const bytes = await readFile(kernel.assetPath(record!.video.asset)!)
    expect(resource.mimeType).toBe('video/webm')
    expect(Buffer.from(resource.blob, 'base64').equals(bytes)).toBe(true)
    const { content } = await call('look_at_film', { at: 0.5, captions }, reader)
    const sharp = await loadSharp()
    const middle = await sharp(kernel.assetPath(record!.stills[1]!.asset)!).resize(1, 1).raw().toBuffer()
    const seen = await sharp(Buffer.from(content[1]!.data, 'base64')).resize(1, 1).raw().toBuffer()
    expect(middle.every((value, i) => Math.abs(value - seen[i]!) < 10)).toBe(true)
    expect((await kernel.session()).questions).toEqual([])
  })

  it('keeps the approval of a pinned take when the storyboard chooses another', async () => {
    cut.clips[0]!.shotId = 'red'
    await save(cut)
    await chooseRed(false)
    const run = await agreedExport()
    await chooseRed(true)
    expect((await run()).text).toContain('j1: running')
    expect((await call('wait_for_run', { runs: ['j1'] })).text).toContain('j1: done')
  })

  it('previews the preceding composite where a one-frame shot joins two dissolves', async () => {
    const [red, blue] = cut.clips
    cut.clips = [
      { ...red!, frames: 5 },
      { ...blue!, frames: 1, transition: 'dissolve', transitionFrames: 1 },
      { ...red!, id: 'third', frames: 6, transition: 'dissolve', transitionFrames: 3 },
    ]
    await save(cut)
    const { content } = await call('look_at_film', { at: 0.5, captions: 'none' }, reader)
    const sharp = await loadSharp()
    const seen = await sharp(Buffer.from(content[1]!.data, 'base64')).resize(1, 1).raw().toBuffer()
    await call('export_film', { format: 'webm', captions: 'none' })
    expect((await call('wait_for_run', { runs: ['j1'] })).text).toContain('j1: done')
    const [record] = (await episode()).exports
    const middle = await sharp(kernel.assetPath(record!.stills[1]!.asset)!).resize(1, 1).raw().toBuffer()
    expect(middle[0]).toBeGreaterThan(150)
    expect(middle.every((value, i) => Math.abs(value - seen[i]!) < 15)).toBe(true)
  })

  it('reports a failed record write rather than linking a film that exists only in memory', async () => {
    vi.spyOn(Session.prototype, 'written').mockRejectedValueOnce(new Error('disk full'))
    await call('export_film', { format: 'webm', captions: 'none' })
    const result = await call('wait_for_run', { runs: ['j1'] })
    expect(result.text).toContain('j1: failed')
    expect(result.content.some(({ type }) => type === 'resource_link')).toBe(false)
    expect(await acceptance()).toMatchObject({ delivered: false, reason: expect.stringContaining('未成功') })
  })

  it.each(['cancel', 'stopAgent'])('does not claim a cancellation after the film has landed (%s)', async (how) => {
    const taken = Promise.withResolvers<void>()
    const take = Project.prototype.takeFile
    vi.spyOn(Project.prototype, 'takeFile').mockImplementation(async function (this: Project, path, signal) {
      const asset = await take.call(this, path, signal)
      taken.resolve()
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return asset
    })
    const started = await call('export_film', { format: 'webm', captions: 'none' })
    expect(started.text).toContain('j1: running')
    await taken.promise
    let reported: string | number | undefined
    if (how === 'cancel') {
      reported = (await call('export_film', { cancel: ['j1'] })).text
    } else {
      const id = `external:${principal.id}`
      const ended = new Promise<void>((resolve) => {
        const off = kernel.on('filmJob', (job) => {
          if (job.state !== 'done') return
          off()
          resolve()
        })
      })
      await kernel.dispatch('stopAgent', [id], {})
      await ended
      reported = (await kernel.session()).agents?.find((agent) => agent.id === id)?.stopped?.cancelled
      await kernel.dispatch('resumeAgent', [id], {})
    }
    const landed = expect.stringContaining('j1: done before cancellation')
    expect(reported).toEqual(how === 'cancel' ? landed : 0)
    expect((await call('wait_for_run', { runs: ['j1'] })).text).toContain('j1: done')
    expect((await kernel.activity({})).entries.filter((e) => e.kind === 'run')).toMatchObject([{ outcome: 'done' }])
  })

  it('keeps each export handle after the next job starts and checks the whole batch before starting', async () => {
    const first = { format: 'webm', captions: 'none' }
    const failed = await call('export_film', { exports: [first, { ...first, format: 'mp4' }] })
    expect(failed).toMatchObject({ error: true, text: expect.stringContaining('another format') })
    expect((await kernel.session()).filmJob).toBeNull()
    const started = await call('export_film', { exports: [first, { ...first, captions: 'srt' }] })
    expect(started.text).toContain('j2: queued')
    const result = await call('wait_for_run', { runs: ['j1', 'j2'] })
    expect(result.text).toMatch(/j1: done[\s\S]*j2: done/)
    expect((await episode()).exports.map((e) => !!e.subtitles).sort()).toEqual([false, true])
  })

  it.each(['cancel', 'stopAgent'])('stops the encoder and its queued export with %s', async (how) => {
    const encoding = Promise.withResolvers<void>()
    const run = ProcessSupervisor.prototype.run
    vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(function (this: ProcessSupervisor, ...args) {
      const running = run.apply(this, args)
      if (args[2].args.at(-1) === 'part-0.mp4') encoding.resolve()
      return running
    })
    const stop = vi.spyOn(ProcessSupervisor.prototype, 'stop')
    const finished = new Promise<string>((resolve) => {
      const off = kernel.on('filmJob', (job) => {
        if (!job || job.state === 'queued' || job.state === 'running') return
        off()
        resolve(job.state)
      })
    })
    const output = { format: 'webm', captions: 'none' }
    const started = await call('export_film', { exports: [output, output] })
    expect(started.text).toContain('j2: queued')
    await encoding.promise
    const id = `external:${principal.id}`
    let reported: string | number | undefined
    if (how === 'stopAgent') await kernel.dispatch('stopAgent', [id], {})
    else reported = (await call('export_film', { cancel: ['j1', 'j2'] })).text
    expect(await finished).toBe('cancelled')
    expect(stop).toHaveBeenCalledWith('picreation.film', expect.any(String))
    if (how === 'stopAgent') {
      reported = (await kernel.session()).agents?.find((agent) => agent.id === id)?.stopped?.cancelled
      await kernel.dispatch('resumeAgent', [id], {})
    }
    const cancelled = expect.stringContaining('Cancelled')
    expect(reported).toEqual(how === 'stopAgent' ? 2 : cancelled)
    const result = await call('wait_for_run', { runs: ['j1', 'j2'] })
    expect(result.text).toMatch(/j1: cancelled[\s\S]*j2: cancelled/)
    const runs = (await kernel.activity({})).entries.filter((e) => e.kind === 'run')
    expect(runs.map((e) => e.reason)).toEqual([CANCELLED, CANCELLED])
    expect(filmUnderWay((await kernel.session()).filmJob)).toBe(false)
    expect((await episode()).exports).toEqual([])
  })
})
