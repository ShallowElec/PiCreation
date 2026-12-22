import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Components } from '../components'
import { activeEpisode, emptyFilm, type Film } from '../shared/film'
import type { Principal } from '../shared/auth'
import type { Cut, FilmSource } from '../shared/timeline'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import { ProcessSupervisor } from '../processes'

let root: string
let kernel: Kernel
let film: Film
let cut: Cut
let sources: FilmSource[]

const owner: Principal = {
  id: 'owner',
  name: 'Owner',
  kind: 'owner',
  scopes: ['view', 'edit', 'run', 'own', 'admin'],
  createdAt: 1,
  expiresAt: null,
}
const viewer: Principal = { ...owner, id: 'viewer', name: 'Viewer', kind: 'person', scopes: ['view'] }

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
  const result = await kernel.execute({ command: 'film.save', args: { film: value } })
  if (!result.ok) throw new Error(result.message)
}

beforeEach(async () => {
  const { found } = Components.prototype
  vi.spyOn(Components.prototype, 'found').mockImplementation(async function (this: Components, ...args) {
    return { ...(await found.apply(this, args)), encoders }
  })
  root = await mkdtemp(join(tmpdir(), 'picreation-film-route-'))
  kernel = await createKernel({ dataDir: join(root, 'data'), projectsDir: join(root, 'projects'), version: '1.0', fakeBackend: true })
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
  film = emptyFilm()
  activeEpisode(film).cuts = [cut]
  activeEpisode(film).activeCut = cut.id
  await save()
})

afterEach(async () => {
  await kernel.close()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

it('rejects stale cut values, absent picture media and callers without the required scopes', async () => {
  const request = await output()
  await expect(kernel.dispatch('checkFilm', [{ ...request, cut: { ...cut, name: 'old copy' } }], {})).rejects.toMatchObject({
    code: 'conflict',
  })
  const empty = { ...cut, clips: [] }
  const current = {
    ...film,
    episodes: film.episodes.map((episode) => (episode.id === film.activeEpisode ? { ...episode, cuts: [empty] } : episode)),
  }
  await save(current)
  film = current
  await expect(kernel.dispatch('checkFilm', [await output()], {})).resolves.toMatchObject({
    errors: [expect.objectContaining({ code: 'empty-picture' })],
  })
  const missing = { ...cut, clips: [{ ...cut.clips[0]!, source: { ...sources[0]!, asset: `${'f'.repeat(64)}.png` } }] }
  const missingFilm = {
    ...film,
    episodes: film.episodes.map((episode) => (episode.id === film.activeEpisode ? { ...episode, cuts: [missing] } : episode)),
  }
  await save(missingFilm)
  film = missingFilm
  await expect(kernel.dispatch('checkFilm', [await output()], {})).resolves.toMatchObject({
    errors: [expect.objectContaining({ code: 'missing-media' })],
  })
  await expect(kernel.dispatch('checkFilm', [await output()], { principal: viewer })).rejects.toMatchObject({ code: 'forbidden' })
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
  await save()
  const { documentId, episodeId } = await output()
  const request = { documentId, episodeId, cut, soundId: 'voice', language: 'zh' }
  const transcribe = (changes: Partial<typeof request>, principal = owner) =>
    kernel.dispatch('transcribeFilmSound', [{ ...request, ...changes }, 'asr'], { principal })
  await expect(transcribe({}, { ...owner, scopes: ['own', 'edit', 'view'] })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(transcribe({ episodeId: 'other' })).rejects.toMatchObject({ code: 'conflict' })
  await expect(transcribe({ soundId: 'never' })).rejects.toMatchObject({ code: 'not-found' })
  await expect(transcribe({})).rejects.toThrow('ggml-base.bin')
  expect(activeEpisode(film).cuts[0]?.captions).toEqual([])
})

it('requires both project ownership and edit access to generate project media', async () => {
  const request = await output()
  for (const scope of ['own', 'edit'] as const) {
    const principal: Principal = { ...owner, scopes: ['view', scope] }
    await expect(kernel.dispatch('exportFilm', [request, 'test'], { principal })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      kernel.dispatch('filmAudioSource', [request.documentId, request.episodeId, cut.id, 'clip-0'], { principal }),
    ).rejects.toMatchObject({ code: 'forbidden' })
  }
})

it('warns before delivering reviewed captions but not when captions are omitted', async () => {
  cut = { ...cut, captions: [{ id: 'caption', start: 0, frames: 12, text: '潮声', review: true }] }
  film = {
    ...film,
    episodes: film.episodes.map((episode) =>
      episode.id === film.activeEpisode ? { ...episode, cuts: [cut], activeCut: cut.id } : episode,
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
  const exporting = kernel.dispatch('exportFilm', [request, 'export-a'], { principal: owner, client: 'page-a' })
  await expect(kernel.dispatch('cancelFilm', ['export-a'], { principal: owner, client: 'page-b' })).rejects.toMatchObject({
    code: 'not-found',
  })
  const record = (await exporting) as {
    video: FilmSource
    stills: FilmSource[]
    frames: number
    audio: boolean
  }
  expect(record).toMatchObject({ frames: 36, audio: false, stills: [{ name: '首帧' }, { name: '中间帧' }, { name: '尾帧' }] })
  expect(await stat(kernel.assetPath(record.video.asset)!)).toMatchObject({ size: expect.any(Number) })
  await Promise.all(
    record.stills.map((still) => expect(stat(kernel.assetPath(still.asset)!)).resolves.toMatchObject({ size: expect.any(Number) })),
  )
  await kernel.close()
  kernel = await createKernel({ dataDir: join(root, 'data'), projectsDir: join(root, 'projects'), version: '1.0', fakeBackend: true })
  const reopened = activeEpisode((await kernel.session()).document.nodes['film']!.params as Film)
  expect(reopened.exports).toHaveLength(1)
  expect(reopened.exports[0]?.video.asset).toBe(record.video.asset)
})

it('exports cropped video cuts with cross-cut sound and selected SRT captions from decoded media', async () => {
  const source = (await kernel.dispatch('exportFilm', [await output(), 'video-source'], { principal: owner, client: 'page-a' })) as {
    video: FilmSource
  }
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
      episode.id === film.activeEpisode ? { ...episode, cuts: [cut], activeCut: cut.id } : episode,
    ),
  }
  await save()
  const record = (await kernel.dispatch('exportFilm', [{ ...(await output()), format: 'mp4', captions: 'srt' }, 'media-export'], {
    principal: owner,
    client: 'page-a',
  })) as {
    video: FilmSource
    frames: number
    audio: boolean
    black: { start: number; end: number }[]
    subtitles?: string
  }
  expect(record).toMatchObject({ frames: 24, audio: true, black: [] })
  expect(record.video.duration).toBeCloseTo(1, 2)
  expect(record.subtitles).toContain('父亲的录音')
  expect(await stat(kernel.assetPath(record.video.asset)!)).toMatchObject({ size: expect.any(Number) })
})

it('extracts a saved current video clip’s actual original audio as a duration-matched WAV', async () => {
  const voice = await media(wav(2))
  cut = {
    ...cut,
    sounds: [
      {
        id: 'voice',
        start: 0,
        frames: 36,
        track: 'dialogue',
        source: { asset: voice, kind: 'audio', duration: 2, name: '对白' },
        inFrame: 0,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
      },
    ],
  }
  film = {
    ...film,
    episodes: film.episodes.map((episode) =>
      episode.id === film.activeEpisode ? { ...episode, cuts: [cut], activeCut: cut.id } : episode,
    ),
  }
  await save()
  const rendered = (await kernel.dispatch('exportFilm', [await output(), 'audio-source'], { principal: owner, client: 'page-a' })) as {
    video: FilmSource
  }
  cut = {
    ...cut,
    clips: [
      { ...cut.clips[0]!, id: 'video-audio', name: '带原声镜头', source: rendered.video, inFrame: 12, frames: 12, speed: 1 },
      ...cut.clips.slice(1),
    ],
  }
  film = {
    ...film,
    episodes: film.episodes.map((episode) =>
      episode.id === film.activeEpisode ? { ...episode, cuts: [cut], activeCut: cut.id } : episode,
    ),
  }
  await save()
  const documentId = (await kernel.session()).documentId
  const result = (await kernel.dispatch('filmAudioSource', [documentId, film.activeEpisode, cut.id, 'video-audio'], {
    principal: owner,
  })) as FilmSource

  expect(result).toMatchObject({ kind: 'audio', name: '带原声镜头 原声' })
  expect(result.duration).toBeCloseTo(0.5, 2)
  const header = await readFile(kernel.assetPath(result.asset)!)
  expect([header.subarray(0, 4).toString('ascii'), header.subarray(8, 12).toString('ascii')]).toEqual(['RIFF', 'WAVE'])
  await expect(
    kernel.dispatch('filmAudioSource', [documentId, film.activeEpisode, 'old-cut', 'video-audio'], { principal: owner }),
  ).rejects.toMatchObject({
    code: 'conflict',
  })
  await expect(
    kernel.dispatch('filmAudioSource', [documentId, film.activeEpisode, cut.id, 'video-audio'], { principal: viewer }),
  ).rejects.toMatchObject({
    code: 'forbidden',
  })
})

it('refuses a current video clip that has no original audio', async () => {
  const rendered = (await kernel.dispatch('exportFilm', [await output(), 'silent-source'], { principal: owner, client: 'page-a' })) as {
    video: FilmSource
  }
  cut = { ...cut, clips: [{ ...cut.clips[0]!, id: 'silent-video', source: rendered.video }] }
  film = {
    ...film,
    episodes: film.episodes.map((episode) =>
      episode.id === film.activeEpisode ? { ...episode, cuts: [cut], activeCut: cut.id } : episode,
    ),
  }
  await save()

  await expect(
    kernel.dispatch('filmAudioSource', [(await kernel.session()).documentId, film.activeEpisode, cut.id, 'silent-video'], {
      principal: owner,
    }),
  ).rejects.toMatchObject({ code: 'invalid', message: '视频没有原声' })
})

it('names the clip whose file cannot be read when it detaches the sound', async () => {
  const asset = await media(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))
  cut = { ...cut, clips: [{ ...cut.clips[0]!, name: '渡轮', source: { asset, kind: 'video', name: '渡轮.webm' } }] }
  film = { ...film, episodes: [{ ...activeEpisode(film), cuts: [cut] }] }
  await save()
  vi.spyOn(ProcessSupervisor.prototype, 'run').mockResolvedValue({ code: 1, tail: ['Invalid data found when processing input'] })
  const { documentId, episodeId } = await output()
  await expect(kernel.dispatch('filmAudioSource', [documentId, episodeId, cut.id, 'clip-0'], { principal: owner })).rejects.toThrow(
    '镜头「渡轮」无法读取',
  )
})

it('refuses an export when a newer cut reaches the document while its renderer is active', async () => {
  const request = await output()
  const exporting = kernel.dispatch('exportFilm', [request, 'export-race'], { principal: owner, client: 'page-a' })
  const changedCut = { ...cut, name: '更晚的剪辑' }
  const changed = {
    ...film,
    episodes: film.episodes.map((episode) => (episode.id === film.activeEpisode ? { ...episode, cuts: [changedCut] } : episode)),
  }
  await save(changed)
  await expect(exporting).rejects.toMatchObject({ code: 'conflict' })
})
