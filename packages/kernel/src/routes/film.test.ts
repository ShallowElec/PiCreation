import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { Components } from '../components'
import { card, shot } from '../fakeFilm'
import { fakeFfmpeg } from '../film/fakeFfmpeg'
import { fileSays, labelFile } from '../label/file'
import { whiteOf } from '../label/testing'
import { aiLabel, APP } from '../shared/aiLabel'
import { activeEpisode, emptyEpisode, filmEdit, openFilm, readFilm, replaceEpisode, type FilmExport, type OpenFilm } from '../shared/film'
import type { FilmJob } from '../shared/filmExport'
import { storedCut } from '../shared/followCut'
import { NO_ROOM } from '../shared/reason'
import type { Principal } from '../shared/auth'
import { emptyCut, type Cut, type FilmSource } from '../shared/timeline'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import { ProcessSupervisor } from '../processes'
import { Project } from '../project'

/** What the disk does in place of a write of `text`, or as a file is copied, while a test says so. */
const disk = vi.hoisted(() => ({
  write: undefined as ((data: unknown) => void) | undefined,
  copy: undefined as (() => Promise<void>) | undefined,
}))
vi.mock(import('node:fs/promises'), async (original) => {
  const actual = await original()
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      disk.write?.(args[1])
      return actual.writeFile(...args)
    },
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      await actual.copyFile(...args)
      await disk.copy?.()
    },
  }
})

let root: string
let kernel: Kernel
let film: OpenFilm
let cut: Cut
let sources: FilmSource[]
const busy = vi.fn()

const owner: Principal = {
  id: 'owner',
  name: 'Owner',
  kind: 'owner',
  scopes: ['view', 'edit', 'run', 'own', 'admin'],
  createdAt: 1,
  expiresAt: null,
}
const viewer: Principal = { ...owner, id: 'viewer', name: 'Viewer', kind: 'person', scopes: ['view'] }
const editor: Principal = { ...viewer, id: 'editor', name: 'Editor', scopes: ['view', 'edit'] }

const output = async () => ({
  documentId: (await kernel.session()).documentId,
  episodeId: film.activeEpisode,
  cut: activeEpisode(film).cuts.find((item) => item.id === activeEpisode(film).activeCut)!,
  format: 'webm' as const,
  captions: 'none' as const,
})

/** The installed FFmpeg without the encoders that need a graphics card, which a test leaves alone. */
const encoders = ['libsvtav1', 'libvpx-vp9', 'aac', 'libopus']

const wav = (seconds = 1, rate = 8_000) => {
  const samples = Math.floor(seconds * rate)
  const bytes = new Uint8Array(44 + samples * 2)
  const view = new DataView(bytes.buffer)
  const text = (at: number, value: string) => [...value].forEach((character, index) => (bytes[at + index] = character.charCodeAt(0)))
  text(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, samples * 2, true)
  for (let index = 0; index < samples; index++)
    view.setInt16(44 + index * 2, Math.round(Math.sin((index / rate) * Math.PI * 440 * 2) * 6_000), true)
  return bytes
}

async function media(bytes: Uint8Array) {
  return kernel.importMedia(
    (async function* () {
      yield bytes
    })(),
  )
}

async function save(value = film) {
  const { nodes } = (await kernel.session()).document
  const result = await kernel.execute({ command: 'film.save', args: filmEdit(readFilm(nodes).film, value, nodes, 1) })
  if (!result.ok) throw new Error(result.message)
}

const start = () =>
  createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0',
    fakeBackend: true,
    busyChanged: busy,
  })

/** The project's film job, once it has ended. */
const ended = () =>
  new Promise<FilmJob>((resolve) => {
    const told = (job: FilmJob | null) => {
      if (!job || job.state === 'running') return
      off()
      resolve(job)
    }
    const off = kernel.on('filmJob', told)
    void kernel.session().then(({ filmJob }) => told(filmJob))
  })

/** The first episode, as the project has it. */
const saved = async () => readFilm((await kernel.session()).document.nodes).film.episodes[0]!

/** Exports to the end, for the record. */
async function exported(request: object): Promise<FilmExport> {
  const { id } = (await kernel.dispatch('exportFilm', [{ mark: false, ...request }], { principal: owner })) as FilmJob
  expect(await ended()).toMatchObject({ id, state: 'done' })
  return (await saved()).exports.find((record) => record.id === id)!
}

/** An FFmpeg that encodes no picture until `finish` or until it is stopped. `encoding` tells when it got there. */
function heldFfmpeg() {
  const encoding = Promise.withResolvers<void>()
  const going = Promise.withResolvers<void>()
  const { runtime } = fakeFfmpeg(cut, encoders)
  vi.spyOn(Components.prototype, 'found').mockResolvedValue({ path: 'ffmpeg', encoders })
  vi.spyOn(ProcessSupervisor.prototype, 'stop').mockImplementation(async () => going.resolve())
  vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(async (_owner, _handle, { name, command, args, cwd }, onLine) => {
    if (args.at(-1)!.startsWith('part-')) {
      encoding.resolve()
      await going.promise
    }
    return runtime.process.run({ name, command, args, ...(cwd ? { cwd } : {}), onLine })
  })
  return { encoding: encoding.promise, finish: going.resolve }
}

/** An export that waits in its encoding. */
async function exporting(over: object = {}) {
  const { encoding, ...held } = heldFfmpeg()
  const request = { ...(await output()), mark: false, ...over }
  const job = (await kernel.dispatch('exportFilm', [request], { principal: owner, client: 'page-a' })) as FilmJob
  await encoding
  return { job, ...held }
}

const temporary = () => readdir(join(root, 'data', 'temp'))

beforeEach(async () => {
  const { found } = Components.prototype
  vi.spyOn(Components.prototype, 'found').mockImplementation(async function (this: Components, ...args) {
    return { ...(await found.apply(this, args)), encoders }
  })
  root = await mkdtemp(join(tmpdir(), 'picreation-film-route-'))
  kernel = await start()
  const sharp = await loadSharp()
  const assets = await Promise.all(
    ['#b6534b', '#396d9b', '#d5aa57'].map(async (color) =>
      kernel.importImage(
        await sharp({ create: { width: 64, height: 36, channels: 3, background: color } })
          .png()
          .toBuffer(),
      ),
    ),
  )
  sources = assets.map((asset, index) => ({ asset, kind: 'image', name: `画面 ${index + 1}`, width: 64, height: 36 }))
  cut = {
    id: 'cut-1',
    name: '验片',
    fps: 24,
    width: 64,
    height: 36,
    clips: sources.map((source, index) => ({
      id: `clip-${index}`,
      name: source.name,
      source,
      inFrame: 0,
      frames: 12,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    })),
    sounds: [],
    captions: [],
    locked: [],
    muted: [],
    solo: [],
    sync: [],
  }
  film = openFilm(readFilm({}).film, { cuts: {} })
  film = replaceEpisode(film, { ...activeEpisode(film), cuts: [storedCut(cut)] })
  await save()
})

afterEach(async () => {
  await kernel.close()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

it('answers an edit its file has no room for as not saved, and once it is sent again and there is, as saved', async () => {
  const { document, documentId, rev, project } = await kernel.session()
  const args = filmEdit(readFilm(document.nodes).film, replaceEpisode(film, { ...activeEpisode(film), name: '启航' }), document.nodes, 1)
  const request = { command: 'film.save', args, id: 'save-1', baseRev: rev, documentId }
  const detail = 'ENOSPC: no space left on device, write'
  vi.spyOn(Project.prototype, 'save').mockRejectedValueOnce(new Error(detail))
  const message = `项目未保存到磁盘：${NO_ROOM}`
  expect(await kernel.execute(request)).toEqual({ ok: false, code: 'unsaved', message, detail, rev: rev + 1 })
  expect(await kernel.execute(request)).toMatchObject({ ok: true, rev: rev + 1 })
  const file = JSON.parse(await readFile(join(project.dir, 'project.json'), 'utf8')) as { document: typeof document }
  expect(readFilm(file.document.nodes).film.episodes[0]!.name).toBe('启航')
})

it('answers an edit as not saved when its write fails while the next one’s is still going', async () => {
  const { document, documentId, rev } = await kernel.session()
  const renamed = (name: string) => {
    const args = filmEdit(readFilm(document.nodes).film, replaceEpisode(film, { ...activeEpisode(film), name }), document.nodes, 1)
    return kernel.execute({ command: 'film.save', args, documentId })
  }
  const next = Promise.withResolvers<void>()
  const save = vi.spyOn(Project.prototype, 'save').mockRejectedValueOnce(new Error('磁盘已满')).mockReturnValueOnce(next.promise)
  const [first, second] = [renamed('启航'), renamed('返航')]
  expect(await first).toMatchObject({ ok: false, code: 'unsaved', rev: rev + 1 })
  next.resolve()
  expect([await second, save.mock.calls.length]).toMatchObject([{ ok: true, rev: rev + 2 }, 2])
})

it('reads display geometry, fractional frame rate and picture duration for tracking without installing anything', async () => {
  const read = (asset: string) => kernel.dispatch('studioMediaInfo', [asset], { principal: viewer })
  const local = vi.spyOn(Components.prototype, 'present').mockResolvedValue(null)
  await expect(read(sources[0]!.asset)).resolves.toMatchObject({ kind: 'image', width: 64, height: 36 })
  const clip = await media(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))
  await expect(read(clip)).rejects.toThrow('FFmpeg')
  local.mockResolvedValue({ path: 'ffmpeg', encoders })
  vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(async (_owner, _handle, _spec, onLine) => {
    const streams = [
      {
        codec_type: 'video',
        width: 480,
        height: 320,
        duration: '1.001',
        avg_frame_rate: '24000/1001',
        side_data_list: [{ rotation: -90 }],
      },
    ]
    onLine('stdout', JSON.stringify({ format: { duration: '1.5' }, streams }))
    return { code: 0, tail: [] }
  })
  await expect(read(clip)).resolves.toEqual({ kind: 'video', asset: clip, width: 320, height: 480, duration: 1.001, fps: 24000 / 1001 })
  await expect(read('b'.repeat(64) + '.mp4')).rejects.toMatchObject({ code: 'not-found' })
})
it('rejects stale cut values, absent picture media and callers without the required scopes', async () => {
  const request = await output()
  await expect(kernel.dispatch('checkFilm', [{ ...request, cut: { ...cut, name: 'old copy' } }], {})).rejects.toMatchObject({
    code: 'conflict',
  })
  const empty = { ...cut, clips: [] }
  const current = {
    ...film,
    episodes: film.episodes.map((episode) => (episode.id === film.activeEpisode ? { ...episode, cuts: [storedCut(empty)] } : episode)),
  }
  await save(current)
  film = current
  await expect(kernel.dispatch('checkFilm', [await output()], {})).resolves.toMatchObject({
    errors: [expect.objectContaining({ code: 'empty-picture' })],
  })
  const missing = { ...cut, clips: [{ ...cut.clips[0]!, source: { ...sources[0]!, asset: `${'f'.repeat(64)}.png` } }] }
  const missingFilm = {
    ...film,
    episodes: film.episodes.map((episode) => (episode.id === film.activeEpisode ? { ...episode, cuts: [storedCut(missing)] } : episode)),
  }
  await save(missingFilm)
  film = missingFilm
  await expect(kernel.dispatch('checkFilm', [await output()], {})).resolves.toMatchObject({
    errors: [expect.objectContaining({ code: 'missing-media' })],
  })
  await expect(kernel.dispatch('checkFilm', [await output()], { principal: viewer })).rejects.toMatchObject({ code: 'forbidden' })
})

it('runs no FFmpeg for someone who may only look at a project on a server, though it is theirs to open', async () => {
  const run = vi.spyOn(ProcessSupervisor.prototype, 'run')
  const guest: Principal = { ...viewer, scopes: ['own', 'view'] }
  await expect(kernel.dispatch('checkFilm', [await output()], { principal: guest })).rejects.toMatchObject({ code: 'forbidden' })
  expect(run).not.toHaveBeenCalled()
})

it('says among the check’s problems that this computer has no FFmpeg', async () => {
  vi.mocked(Components.prototype.found).mockRejectedValue(new Error('下载失败'))
  await expect(kernel.dispatch('checkFilm', [await output()], { principal: owner })).resolves.toMatchObject({
    errors: [{ code: 'uninstalled', message: '没有可用的 FFmpeg' }],
  })
})

it('works on the cut it is sent, whichever episode and cut anyone has open', async () => {
  const other = { ...cut, id: 'cut-2', name: '预告片', clips: cut.clips.slice(1) }
  await save({
    ...film,
    episodes: [...film.episodes, { ...emptyEpisode('two', '第 2 集'), cuts: [storedCut(cut), storedCut(other)], activeCut: 'cut-2' }],
  })
  const request = { ...(await output()), episodeId: 'two', cut: other }
  await expect(kernel.dispatch('checkFilm', [request], { principal: owner })).resolves.toMatchObject({ errors: [] })
  await expect(kernel.dispatch('checkFilm', [{ ...request, episodeId: film.activeEpisode }], { principal: owner })).rejects.toMatchObject({
    code: 'conflict',
  })
})

it('transcribes only saved sounds and requires explicit generation access and a local model', async () => {
  const asset = await media(wav())
  cut.sounds = [
    {
      id: 'voice',
      start: 0,
      inFrame: 0,
      frames: 24,
      track: 'dialogue',
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      source: { asset, name: 'Father', kind: 'audio', duration: 1 },
    },
  ]
  film = replaceEpisode(film, { ...activeEpisode(film), cuts: [storedCut(cut)] })
  await save()
  const { documentId, episodeId, cut: saved } = await output()
  const request = { documentId, episodeId, cut: saved, soundId: 'voice', language: 'zh' }
  const transcribe = (changes: Partial<typeof request>, principal = owner) =>
    kernel.dispatch('transcribeFilmSound', [{ ...request, ...changes }, 'asr'], { principal })
  await expect(transcribe({}, { ...owner, scopes: ['own', 'edit', 'view'] })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(transcribe({ episodeId: 'other' })).rejects.toMatchObject({ code: 'conflict' })
  await expect(transcribe({ soundId: 'never' })).rejects.toMatchObject({ code: 'not-found' })
  await expect(transcribe({})).rejects.toThrow('ggml-base.bin')
  expect(activeEpisode(film).cuts[0]?.captions).toEqual([])
})

it.each([0, 0.5])('has Whisper hear the selected half-speed audio with a %s-frame phase', async (phase) => {
  const asset = await media(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))
  const source: FilmSource = { asset, name: '渡轮', kind: 'video', duration: 5 }
  cut.sounds = [{ id: 'voice', start: 0, inFrame: 24, frames: 24, speed: 0.5, track: 'dialogue', volume: 1, fadeIn: 0, fadeOut: 0, source }]
  if (phase) cut.sounds[0]!.retime = { phase }
  film = replaceEpisode(film, { ...activeEpisode(film), cuts: [storedCut(cut)] })
  await save()
  const models = join(root, 'data', 'models', 'whisper')
  await mkdir(models, { recursive: true })
  await writeFile(join(models, 'ggml-base.bin'), '')
  vi.spyOn(Components.prototype, 'found').mockResolvedValue({ path: 'ffmpeg', encoders })
  const run = vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(async (_owner, _handle, { args, cwd }, onLine) => {
    if (cwd) await writeFile(join(cwd, 'captions.srt'), '1\n00:00:00,000 --> 00:00:00,500\n潮声')
    else if (args.includes('filter=whisper'))
      for (const option of ['model', 'language', 'destination', 'format', 'use_gpu', 'queue']) onLine('stdout', `   ${option} <string>`)
    return { code: 0, tail: [] }
  })
  const { documentId, episodeId, cut: saved } = await output()
  const request = { documentId, episodeId, cut: saved, soundId: 'voice', language: 'zh' }
  expect(await kernel.dispatch('transcribeFilmSound', [request, 'asr'], { principal: owner })).toContain('潮声')
  expect(run.mock.lastCall![2].args.join(' ')).toContain(`-ss ${(24 + phase) / 24} -t 0.5 -i ${kernel.assetPath(asset)}`)
})

it('requires both project ownership and edit access to export', async () => {
  const request = { ...(await output()), mark: false }
  for (const scope of ['own', 'edit'] as const) {
    const principal: Principal = { ...owner, scopes: ['view', scope] }
    await expect(kernel.dispatch('exportFilm', [request], { principal })).rejects.toMatchObject({ code: 'forbidden' })
  }
})

it('warns before delivering reviewed captions but not when captions are omitted', async () => {
  cut = { ...cut, captions: [{ id: 'caption', start: 0, frames: 12, text: '潮声', review: true }] }
  film = {
    ...film,
    episodes: film.episodes.map((episode) =>
      episode.id === film.activeEpisode ? { ...episode, cuts: [storedCut(cut)], activeCut: cut.id } : episode,
    ),
  }
  await save()
  const omitted = await kernel.dispatch('checkFilm', [await output()], { principal: owner })
  expect(omitted).toMatchObject({ warnings: [] })
  const delivered = await kernel.dispatch('checkFilm', [{ ...(await output()), captions: 'burn' }], { principal: owner })
  expect(delivered).toMatchObject({ warnings: [expect.objectContaining({ code: 'caption-review', item: 'caption' })] })
})

it('exports saved image sources, writes decoded inspection stills and keeps the record after reopening', async () => {
  const request = await output()
  const checked = await kernel.dispatch('checkFilm', [request], { principal: owner })
  expect(checked).toMatchObject({ errors: [] })
  const { history } = await kernel.session()
  const record = await exported(request)
  expect(record).toMatchObject({ frames: 36, audio: false, stills: [{ name: '首帧' }, { name: '中间帧' }, { name: '尾帧' }] })
  expect(await stat(kernel.assetPath(record.video.asset)!)).toMatchObject({ size: expect.any(Number) })
  await Promise.all(
    record.stills.map((still) => expect(stat(kernel.assetPath(still.asset)!)).resolves.toMatchObject({ size: expect.any(Number) })),
  )
  // Undo takes back edits, never a finished export.
  expect((await kernel.session()).history).toEqual(history)
  await kernel.close()
  kernel = await start()
  const reopened = await saved()
  expect(reopened.exports).toHaveLength(1)
  expect(reopened.exports[0]?.video.asset).toBe(record.video.asset)
})

it('checks and exports a cut nobody has edited as the storyboard has its shots by then', async () => {
  const shots = ['s1', 's2'].map((id) => shot(id, { duration: '1s' }))
  const board = { ...activeEpisode(film), story: { title: '', script: '', shots }, cuts: [{ ...emptyCut('cut-1'), width: 64, height: 36 }] }
  film = replaceEpisode(film, board)
  await save()
  const cards = shots.map(({ id }, i) => ({ key: id, ...card(id, [sources[i]!.asset], id) }))
  const nodes = cards.map(({ key, type, position, params }) => ({ key, type, position, params }))
  expect(await kernel.execute({ command: 'canvas.paste', args: { nodes, edges: [] } })).toMatchObject({ ok: true })
  const request = await output()
  expect(request.cut.clips).toEqual([])
  expect(await kernel.dispatch('checkFilm', [request], { principal: owner })).toMatchObject({ errors: [], durationFrames: 48 })
  expect(await exported(request)).toMatchObject({ cutId: 'cut-1', frames: 48 })
  await save(replaceEpisode(film, { ...board, story: { ...board.story, shots: [{ ...shots[0]!, duration: '2s' }] } }))
  expect(await kernel.dispatch('checkFilm', [request], { principal: owner })).toMatchObject({ errors: [], durationFrames: 48 })
})

it('exports cropped video cuts with cross-cut sound and selected SRT captions from decoded media', async () => {
  const source = await exported(await output())
  const voice = await media(wav())
  cut = {
    ...cut,
    id: 'cut-media',
    clips: [
      { ...cut.clips[0]!, id: 'video-a', source: { ...source.video, name: '视频 A' }, frames: 12, fit: 'cover', panX: -0.4 },
      { ...cut.clips[1]!, id: 'video-b', source: { ...source.video, name: '视频 B' }, inFrame: 12, frames: 12, fit: 'cover', panX: 0.4 },
    ],
    sounds: [
      {
        id: 'voice',
        start: 6,
        frames: 18,
        track: 'dialogue',
        source: { asset: voice, kind: 'audio', duration: 1, name: '对白' },
        inFrame: 0,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
      },
    ],
    captions: [{ id: 'caption', start: 6, frames: 18, text: '父亲的录音', soundId: 'voice' }],
  }
  film = {
    ...film,
    episodes: film.episodes.map((episode) =>
      episode.id === film.activeEpisode ? { ...episode, cuts: [storedCut(cut)], activeCut: cut.id } : episode,
    ),
  }
  await save()
  const record = await exported({ ...(await output()), format: 'mp4', captions: 'srt' })
  expect(record).toMatchObject({ frames: 24, audio: true, black: [] })
  expect(record.video.duration).toBeCloseTo(1, 2)
  expect(record.subtitles).toContain('父亲的录音')
  expect(await stat(kernel.assetPath(record.video.asset)!)).toMatchObject({ size: expect.any(Number) })
})

/** `bytes` in the project, as a platform's file that says a model made it. */
async function generated(bytes: Uint8Array) {
  const [file, labelled] = [join(root, 'file'), join(root, 'labelled')]
  await writeFile(file, bytes)
  await labelFile(file, labelled, aiLabel('acme.cloud', 'theirs'))
  return media(await readFile(labelled))
}

/** WAV `bytes` with content credentials that name `type` as how it was made. */
function withCredentials(bytes: Uint8Array, type: string): Uint8Array {
  const manifest = Buffer.from(`digitalSourceType http://cv.iptc.org/newscodes/digitalsourcetype/${type}`.padEnd(90))
  const signed = Buffer.concat([bytes, Buffer.from('C2PA'), Buffer.of(manifest.length, 0, 0, 0), manifest])
  signed.writeUInt32LE(signed.length - 8, 4)
  return signed
}

/** The AI label of each file. */
const labelsOf = (files: FilmSource[]) => Promise.all(files.map(async ({ asset }) => (await fileSays(kernel.assetPath(asset)!)).label))

it.each([
  { what: 'a picture a model made', format: 'webm', picture: true, labelled: true },
  { what: 'a generated picture only on an overlay', format: 'mp4', picture: 'overlay', labelled: true },
  { what: 'a voice a model made', format: 'mp4', voice: true, labelled: true },
  { what: 'a voice with credentials that say so, and no card,', format: 'mp4', signed: 'trainedAlgorithmicMedia', labelled: true },
  { what: 'a voice with a recorder’s credentials', format: 'mp4', signed: 'digitalCapture', labelled: false },
  { what: 'a voice a model made, on a muted track', format: 'mp4', voice: true, muted: true, labelled: false },
  { what: 'a voice a model made, left out with its clip', format: 'mp4', voice: true, out: true, labelled: false },
  { what: 'only what was brought in', format: 'webm', labelled: false },
])('a film with $what is labelled, and its stills are: $labelled', async ({ format, picture, voice, signed, muted, out, labelled }) => {
  const [clip, ...others] = cut.clips
  const made = picture && (await generated(await readFile(kernel.assetPath(clip!.source!.asset)!)))
  const asset = voice ? await generated(wav()) : await media(signed ? withCredentials(wav(), signed) : wav())
  const sound = { id: 'voice', start: 0, frames: 24, track: 'dialogue' as const, inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 }
  cut = {
    ...cut,
    clips: [
      made && picture === true ? { ...clip!, source: { ...clip!.source!, asset: made } } : clip!,
      ...others,
      { ...clip!, id: 'out', excluded: true },
    ],
    ...(made &&
      picture === 'overlay' && {
        overlays: [{ ...clip!, id: 'sky', source: { ...clip!.source!, asset: made }, lane: 1, start: 0 }],
      }),
    sounds: [{ ...sound, start: out ? ['out', 0, 'cut'] : 0, source: { asset, kind: 'audio', duration: 1, name: '对白' } }],
    muted: muted ? ['dialogue'] : [],
  }
  film = { ...film, episodes: [{ ...activeEpisode(film), cuts: [storedCut(cut)] }] }
  await save()
  const { video, stills } = await exported({ ...(await output()), format })
  const [label, ...ofStills] = await labelsOf([video, ...stills])
  expect([label?.includes(`"ContentProducer":"${APP}"`), ofStills]).toEqual([labelled || undefined, Array(3).fill(label)])
})

it.each(['mp4', 'webm'])('keeps a film with a label once, however often it is exported as %s', async (format) => {
  const [clip, ...others] = cut.clips
  const asset = await generated(await readFile(kernel.assetPath(clip!.source!.asset)!))
  cut = { ...cut, clips: [{ ...clip!, source: { ...clip!.source!, asset } }, ...others] }
  film = { ...film, episodes: [{ ...activeEpisode(film), cuts: [storedCut(cut)] }] }
  await save()
  const request = { ...(await output()), format }
  const [first, second] = [await exported(request), await exported(request)]
  expect([second.id === first.id, second.video.asset]).toEqual([false, first.video.asset])
})

it.each([
  { what: 'a film with a picture that a model made', made: true, mark: true, shown: true },
  { what: 'such a film when nobody asked for it', made: true, mark: false, shown: false },
  { what: 'a film of what was brought in', made: false, mark: true, shown: false },
])('「AI 生成」 is on $what: $shown', async ({ made, mark, shown }) => {
  const [clip, ...others] = cut.clips
  const source = clip!.source!
  const asset = made ? await generated(await readFile(kernel.assetPath(source.asset)!)) : source.asset
  cut = { ...cut, width: 640, height: 360, clips: [{ ...clip!, source: { ...source, asset } }, ...others] }
  film = { ...film, episodes: [{ ...activeEpisode(film), cuts: [storedCut(cut)] }] }
  await save()
  const { stills } = await exported({ ...(await output()), mark })
  expect((await whiteOf(kernel.assetPath(stills[0]!.asset)!)) !== undefined).toBe(shown)
})

it('tells whoever may edit whether a video has a sound to detach, and when it cannot be read', async () => {
  const asset = await media(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))
  vi.spyOn(Components.prototype, 'found').mockResolvedValue({ path: 'ffmpeg', encoders })
  const run = vi.spyOn(ProcessSupervisor.prototype, 'run')
  const ask = () => kernel.dispatch('filmHasSound', [asset, true], { principal: editor })
  const having = (...kinds: string[]) => {
    run.mockImplementation(async (_owner, _handle, _spec, onLine) => {
      onLine('stdout', JSON.stringify({ format: { duration: '5' }, streams: kinds.map((codec_type) => ({ codec_type })) }))
      return { code: 0, tail: [] }
    })
    return ask()
  }
  expect(await having('video', 'audio')).toBe(true)
  expect(await having('video')).toBe(false)
  run.mockResolvedValue({ code: 1, tail: ['Invalid data found when processing input'] })
  await expect(ask()).rejects.toThrow('视频无法读取')
})

it('has an FFmpeg downloaded to look for a sound only when asked to, and does not know of one without', async () => {
  const asset = await media(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))
  vi.spyOn(Components.prototype, 'present').mockResolvedValue(null)
  const download = vi.spyOn(Components.prototype, 'found').mockRejectedValue(new Error('offline'))
  const ask = (...fetch: boolean[]) => kernel.dispatch('filmHasSound', [asset, ...fetch], { principal: editor })
  expect(await ask()).toBeNull()
  expect(download).not.toHaveBeenCalled()
  await expect(ask(true)).rejects.toThrow('没有可用的 FFmpeg')
})

it('exports the cut as it was when started, and keeps what was edited meanwhile', async () => {
  const { job, finish } = await exporting()
  const shorter = { ...cut, name: '更晚的剪辑', clips: cut.clips.slice(0, 1) }
  await save({ ...film, episodes: [{ ...activeEpisode(film), cuts: [storedCut(shorter)] }] })
  finish()
  expect(await ended()).toMatchObject({ state: 'done', progress: 100 })
  const { cuts, exports } = await saved()
  expect(cuts).toEqual([shorter])
  expect(exports).toMatchObject([{ id: job.id, cutId: cut.id, name: '验片', frames: 36 }])
})

it('does not bring back an episode that was deleted while a cut of it was exported', async () => {
  const other = emptyEpisode('two', '第 2 集')
  await save({ ...film, episodes: [...film.episodes, other] })
  const { finish } = await exporting()
  await save({ ...film, episodes: [other] })
  finish()
  expect(await ended()).toMatchObject({ state: 'failed', error: '剧集已删除' })
  const { nodes } = (await kernel.session()).document
  expect(readFilm(nodes).film.episodes.map(({ id }) => id)).toEqual(['two'])
})

it('shows an export to every page, and lets only the person who started it cancel it, from any page of theirs', async () => {
  const { job } = await exporting()
  expect((await kernel.session()).filmJob).toMatchObject({ id: job.id, kind: 'export', cut: '验片', state: 'running' })
  const cancel = (principal: Principal) => kernel.dispatch('cancelFilm', [job.id], { principal, client: 'page-b' })
  await expect(cancel({ ...owner, id: 'device', account: 'mia' })).rejects.toMatchObject({ code: 'not-found' })
  await cancel({ ...owner, id: 'phone' })
  expect((await kernel.session()).filmJob).toMatchObject({ id: job.id, state: 'cancelled' })
  expect((await saved()).exports).toEqual([])
})

it('ends a cancelled export after 15 seconds when its FFmpeg does not stop', async () => {
  const { job } = await exporting()
  vi.mocked(ProcessSupervisor.prototype.stop).mockResolvedValue()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => void vi.useRealTimers())
  const cancelled = kernel.dispatch('cancelFilm', [job.id], { principal: owner })
  await vi.advanceTimersByTimeAsync(15_000)
  await cancelled
  expect((await kernel.session()).filmJob).toMatchObject({ id: job.id, state: 'cancelled' })
})

it('does one film job at a time, and counts it as work until it ends', async () => {
  const { finish } = await exporting()
  expect(busy).toHaveBeenLastCalledWith({ runs: 0, turns: 0, films: 1, exports: [], unsaved: false })
  await expect(kernel.dispatch('exportFilm', [{ ...(await output()), mark: false }], { principal: owner })).rejects.toMatchObject({
    code: 'conflict',
    message: '请等待导出完成',
  })
  finish()
  await ended()
  expect(busy).toHaveBeenLastCalledWith({ runs: 0, turns: 0, films: 0, exports: [], unsaved: false })
})

it('ends an export and removes its files when another project opens, and tells the pages there', async () => {
  const { job } = await exporting()
  // By that name the next kernel would know it as this one's, had this one been killed.
  expect(await temporary()).toEqual([expect.stringMatching(/^picreation-/)])
  const end = ended()
  await kernel.dispatch('newProject', [], { principal: owner })
  expect(await end).toMatchObject({ state: 'interrupted' })
  expect(await temporary()).toEqual([])
  expect((await kernel.session()).filmJob).toMatchObject({ id: job.id, cut: '验片', state: 'interrupted' })
})

it('tells the pages of another project nothing of an export that ended before it opened', async () => {
  const { finish } = await exporting()
  finish()
  await ended()
  await kernel.dispatch('newProject', [], { principal: owner })
  expect((await kernel.session()).filmJob).toBeNull()
})

it('closes a project without waiting for the FFmpeg its export is having downloaded', async () => {
  vi.spyOn(Components.prototype, 'found').mockReturnValue(new Promise(() => undefined))
  await kernel.dispatch('exportFilm', [{ ...(await output()), mark: false }], { principal: owner })
  const end = ended()
  await kernel.dispatch('newProject', [], { principal: owner })
  expect(await end).toMatchObject({ state: 'interrupted' })
})

it('cancels an export at once while the encoder being tried for it never answers', async () => {
  const trying = Promise.withResolvers<void>()
  // A list of its own: the trial is every export's from the same one, and this one never ends.
  vi.spyOn(Components.prototype, 'found').mockResolvedValue({ path: 'ffmpeg', encoders: [...encoders] })
  vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(() => {
    trying.resolve()
    return new Promise(() => undefined)
  })
  const { id } = (await kernel.dispatch('exportFilm', [{ ...(await output()), mark: false }], { principal: owner })) as FilmJob
  await trying.promise
  await kernel.dispatch('cancelFilm', [id], { principal: owner })
  expect((await kernel.session()).filmJob).toMatchObject({ id, state: 'cancelled' })
})

it.each([
  ['its stills are copied', 'putFile'],
  ['its film is taken in', 'takeFile'],
] as const)('puts no film in the project of an export cancelled as %s', async (_, step) => {
  const { job, finish } = await exporting()
  const take = Project.prototype[step] as Project['takeFile']
  vi.spyOn(Project.prototype, step).mockImplementation(async function (this: Project, ...args: [string, AbortSignal]) {
    void kernel.dispatch('cancelFilm', [job.id], { principal: owner })
    return take.apply(this, args)
  })
  finish()
  expect(await ended()).toMatchObject({ state: 'cancelled' })
  const assets = await readdir(dirname(kernel.assetPath(sources[0]!.asset)!))
  expect(assets.filter((name) => name.endsWith('.webm'))).toEqual([])
})

it('finishes an export that is cancelled once its film is in the project', async () => {
  const { job, finish } = await exporting()
  const { takeFile } = Project.prototype
  vi.spyOn(Project.prototype, 'takeFile').mockImplementation(async function (this: Project, ...args) {
    const asset = await takeFile.apply(this, args)
    void kernel.dispatch('cancelFilm', [job.id], { principal: owner })
    return asset
  })
  finish()
  expect(await ended()).toMatchObject({ state: 'done' })
  expect((await saved()).exports).toHaveLength(1)
})

it('says why an export failed, with what the system said but for its folders, and logs that', async () => {
  const { finish } = await exporting()
  const full = Object.assign(new Error("ENOSPC: no space left on device, copyfile '/films/a.mp4'"), { code: 'ENOSPC' })
  vi.spyOn(Project.prototype, 'putFile').mockRejectedValue(full)
  finish()
  const detail = "ENOSPC: no space left on device, copyfile 'a.mp4'"
  expect(await ended()).toMatchObject({ state: 'failed', error: '磁盘空间不足，腾出空间后重试', detail })
  expect(JSON.stringify(await kernel.dispatch('logs', [], { principal: owner }))).toContain('ENOSPC')
})

/** A film exported with its captions, and a folder to save it into. */
async function captioned() {
  cut = { ...cut, captions: [{ id: 'caption', start: 0, frames: 12, text: '潮声' }] }
  film = replaceEpisode(film, { ...activeEpisode(film), cuts: [storedCut(cut)] })
  await save()
  const { finish, job } = await exporting({ captions: 'srt' })
  finish()
  expect(await ended()).toMatchObject({ state: 'done' })
  const { video, subtitles } = (await saved()).exports[0]!
  const folder = join(root, '成片')
  await mkdir(folder)
  const saveFilm = () => kernel.dispatch('saveFilm', [job.id, folder], { principal: owner })
  return { job, made: await readFile(kernel.assetPath(video.asset)!), subtitles: subtitles!, folder, saveFilm }
}

it('saves an exported film and its captions into a folder, beside what is there, and readies the film as a download', async () => {
  const { job, made, subtitles, folder, saveFilm } = await captioned()
  await writeFile(join(folder, '验片.webm'), 'kept')

  const bytes = made.length + Buffer.byteLength(subtitles)
  expect(await saveFilm()).toEqual({ files: 2, bytes, folder })
  expect((await readdir(folder)).toSorted()).toEqual(['验片 (2).srt', '验片 (2).webm', '验片.webm'])
  expect(await readFile(join(folder, '验片 (2).webm'))).toEqual(made)
  expect(await readFile(join(folder, '验片.webm'), 'utf8')).toBe('kept')

  const url = (await kernel.dispatch('prepareFilm', [job.id], { principal: owner })) as string
  const download = kernel.download(url.split('/')[2]!)!
  const chunks: Uint8Array[] = []
  await download.send(async (chunk) => void chunks.push(chunk))
  expect([download.name, Buffer.concat(chunks)]).toEqual(['验片.webm', made])
})

it('gives a film and its captions one name, which neither has in the folder yet, as players pair them by it', async () => {
  const { folder, saveFilm } = await captioned()
  await writeFile(join(folder, '验片.srt'), 'of another film')
  await saveFilm()
  expect((await readdir(folder)).toSorted()).toEqual(['验片 (2).srt', '验片 (2).webm', '验片.srt'])
})

it('leaves nothing of a film whose captions the disk has no room for, and what was there', async () => {
  const { subtitles, folder, saveFilm } = await captioned()
  await writeFile(join(folder, '验片.webm'), 'kept')
  onTestFinished(() => void (disk.write = undefined))
  disk.write = (data) => {
    if (data === subtitles) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  }
  await expect(saveFilm()).rejects.toThrow()
  expect(await readdir(folder)).toEqual(['验片.webm'])
})

it('shows no film under its name before all of it is copied', async () => {
  const { folder, saveFilm } = await captioned()
  const seen: string[] = []
  onTestFinished(() => void (disk.copy = undefined))
  disk.copy = async () => void seen.push(...(await readdir(folder)))
  await saveFilm()
  expect([seen.length, seen.filter((name) => name.includes('验片'))]).toEqual([1, []])
})
