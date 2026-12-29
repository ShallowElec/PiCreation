import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { creationMedia, refOf } from '../shared/creationMedia'
import { emptyEpisode } from '../shared/film'
import { foleySchema } from '../shared/foley'
import { NOTHING_OFFERED } from '../shared/image'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { foley } from './foley'
import type { ProductionInput } from './productionInput'
import { renderStems } from './render'

const camera: FilmSource = { name: 'Camera', kind: 'video', asset: 'a'.repeat(64) + '.mp4', duration: 2 }
const step: FilmSource = { name: 'Footsteps', kind: 'audio', asset: 'b'.repeat(64) + '.wav', duration: 0.75 }
const recording: FilmSource = { name: 'Location', kind: 'audio', asset: 'c'.repeat(64) + '.wav', duration: 1 }
const room = 'd'.repeat(64) + '.wav'
const scored: FilmSource = { name: 'SFX', kind: 'video', asset: 'e'.repeat(64) + '.mp4', duration: 0.75 }
const clip: FilmClip = {
  id: 'actor',
  shotId: 'arrival',
  name: 'Arrival',
  source: camera,
  inFrame: 11,
  frames: 72,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
}
const cut = (): Cut => ({ ...emptyCut('edit'), fps: 48, clips: [{ ...clip, name: 'Intro', id: 'intro', frames: 7 }, clip] })

function input(timeline: Cut, sources: FilmSource[] = []): ProductionInput {
  const episode = emptyEpisode('ep', 'Film')
  episode.story.shots.push({
    id: 'arrival',
    number: '1',
    action: '走进房间',
    source: '',
    people: '',
    scene: '',
    sound: '',
    duration: '',
    references: '',
    imageIds: [],
  })
  const film = {
    episodes: [episode],
    entities: [],
    materials: sources.map((source) => ({ id: source.name, source, tags: [], collection: '', origin: '', created: 1 })),
  }
  const doc = { nodes: {}, edges: {} }
  const unexpected = async (): Promise<never> => {
    throw new Error('Unexpected media access')
  }
  let id = 0
  return {
    episode,
    film,
    doc,
    cut: timeline,
    offering: NOTHING_OFFERED,
    media: () => creationMedia(doc, film, NOTHING_OFFERED),
    newId: () => `new-${++id}`,
    dir: tmpdir(),
    local: true,
    models: '',
    signal: new AbortController().signal,
    room: async () => {},
    progress: () => {},
    resolve: unexpected,
    runtime: unexpected,
    put: unexpected,
    deliver: unexpected,
    generate: unexpected,
  }
}

it('maps timestamped storyboard effects through a trim and speed change, ignoring speech and music without generating missing sounds', async () => {
  const job = input(cut())
  job.cut.clips[1] = { ...clip, inFrame: 12, speed: 2 }
  job.episode.story.shots[0]!.sound = '林：开门！\n配乐：脚步\n0:00.50 音效：脚步声\n音效：1s 关门声'
  const result = await foley(job, { type: 'foley', action: 'spot', id: 'actor' })
  expect(result.points).toMatchObject([
    { frame: 13, label: expect.stringContaining('脚步声') },
    { frame: 25, label: expect.stringContaining('关门声') },
  ])
  expect(result.notices.join('')).toContain('缺少 2 处音效')
  expect(result.cut).toBeUndefined()
  job.cut.clips[1] = { ...clip, inFrame: 0, retime: { reverse: true } }
  const reversed = await foley(job, { type: 'foley', action: 'spot', id: 'actor' })
  expect(reversed.points).toMatchObject([
    { frame: 30, label: expect.stringContaining('关门声') },
    { frame: 54, label: expect.stringContaining('脚步声') },
  ])
})

it('refuses out-of-scope placements, locked and protected targets, and explicit non-project sources before opening media', async () => {
  const job = input(cut())
  const op = { type: 'foley', action: 'sync', id: 'actor' } as const
  await expect(foley(job, { ...op, frame: 6 })).rejects.toMatchObject({ code: 'invalid' })
  await expect(foley(job, { ...op, ref: '/outside.wav' })).rejects.toMatchObject({ code: 'invalid' })
  job.cut.clips[1] = { ...clip, protected: true }
  await expect(foley(job, op)).rejects.toThrow('保护')
  job.cut.locked = ['ambience', 'effects']
  await expect(foley(job, { type: 'foley', action: 'ambience', range: { start: 0, end: 70 } })).rejects.toThrow('锁定')
  expect(
    foleySchema.safeParse({ type: 'foley', action: 'ambience', range: { start: 0, end: 70 }, id: 'actor', ref: 'material' }).success,
  ).toBe(false)
  job.signal = AbortSignal.abort(new Error('Cancelled'))
  await expect(foley(job, op)).rejects.toThrow('Cancelled')
})

const available = ['ffmpeg', 'ffprobe'].every((command) => !spawnSync(command, ['-version']).error)
describe.skipIf(!available)('project foley with FFmpeg', () => {
  let dir: string
  const processes = localProcesses(() => {})
  const runtime = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', process: processes, encoders: [] }
  const local = (timeline: Cut, sources: FilmSource[]): ProductionInput => ({
    ...input(timeline, sources),
    dir,
    runtime: async () => runtime,
    resolve: async (asset) => join(dir, asset),
    async put(path, origins) {
      expect(origins).toEqual([recording.asset])
      await copyFile(path, join(dir, room))
      return room
    },
  })
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-foley-'))
    const make = (file: FilmSource, graph: string, ...args: string[]) =>
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', graph, ...args, join(dir, file.asset)])
    make(camera, "color=black:s=96x54:r=48:d=2,drawbox=x=10:y=5:w=35:h=30:c=white:t=fill:enable='gte(n,31)'", '-c:v', 'mpeg4')
    make(step, "aevalsrc='0.25*between(t,0.25,0.40)':s=48000:d=0.75")
    make(recording, "aevalsrc='0.012+0.45*gte(t,0.50)':s=48000:d=1")
    make(scored, 'color=black:s=16x16:r=48:d=0.75', '-i', join(dir, step.asset), '-c:v', 'mpeg4', '-c:a', 'alac')
  })
  afterAll(async () => {
    await processes.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('finds the motion on the first selected frame at 48 fps and aligns the audible attack, not the file start', async () => {
    const job = local(cut(), [step])
    const op = { type: 'foley', action: 'sync', id: 'actor', range: { start: 27, end: 40 } } as const
    const result = await foley(job, op)
    expect(result.points).toMatchObject([{ frame: 27, end: 40, label: expect.stringContaining('Footsteps') }])
    const next = cutSchema.parse(result.cut)
    expect(next.sounds).toMatchObject([
      { start: ['actor', 20, 'picture'], source: { asset: step.asset }, inFrame: 12, frames: 13, track: 'effects' },
    ])
    expect(job.cut.sounds).toEqual([])
    const [stem] = await renderStems({ cut: next, dir: join(dir, 'stem'), runtime, resolve: job.resolve }, ['effects'])
    const samples = execFileSync('ffmpeg', ['-v', 'error', '-i', stem!.path, '-ac', '1', '-f', 'f32le', '-'])
    expect(samples.readFloatLE(26999 * 4)).toBe(0)
    expect(samples.readFloatLE(27001 * 4)).toBeGreaterThan(0.1)
    const repeat = await foley({ ...job, cut: next }, op)
    expect(repeat.cut).toBeUndefined()
    expect(repeat.points[0]?.label).toContain('已放置')
  })

  it('accepts a project soundtrack video and does not request another generation over its scored interval', async () => {
    const job = local(cut(), [scored])
    const op = { type: 'foley', action: 'sync', id: 'actor', frame: 19 } as const
    const result = await foley(job, { ...op, ref: refOf(scored.asset) })
    expect(result.cut?.sounds).toMatchObject([{ track: 'effects', inFrame: 12, source: { kind: 'video', asset: scored.asset } }])
    job.cut.sounds.push({
      id: 'score',
      track: 'effects',
      source: scored,
      start: 7,
      frames: 36,
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    })
    const report = await foley(job, { ...op, action: 'spot' })
    expect(report.points).toMatchObject([{ frame: 19, item: 'score', label: expect.stringContaining('已放置') }])
    expect(report.notices.join('')).not.toContain('缺少')
  })

  it('does not substitute music or a silent video for a missing effect', async () => {
    const job = local(cut(), [{ ...step, name: '脚步配乐' }, camera])
    const op = { type: 'foley', action: 'sync', id: 'actor', frame: 27 } as const
    for (const attempt of [op, { ...op, ref: refOf(camera.asset) }]) {
      const result = await foley(job, attempt)
      expect(result.cut).toBeUndefined()
      expect(result.points[0]?.label).toContain('缺少可听音效')
    }
  })

  it('fills only gaps with quiet, continuous looped room tone and preserves an existing bed and protected shot', async () => {
    const location: SoundClip = {
      id: 'rec',
      start: ['actor', 0, 'picture'],
      track: 'dialogue',
      frames: 48,
      inFrame: 0,
      source: recording,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    }
    const existing: SoundClip = { ...location, id: 'bed', track: 'ambience', start: 50, frames: 6 }
    const edit = cut()
    edit.clips[0] = { ...edit.clips[0]!, protected: true }
    edit.sounds = [location, existing]
    const job = local(edit, [])
    const op = { type: 'foley', action: 'ambience', id: 'rec', range: { start: 0, end: 70 }, fade: 3 } as const
    const result = await foley(job, op)
    const next = cutSchema.parse(result.cut)
    expect(next.sounds.slice(0, 2)).toEqual(edit.sounds)
    expect(playedCut(next).sounds.slice(2)).toMatchObject([
      { start: 7, frames: 43, track: 'ambience', fadeIn: 3, fadeOut: 3, source: { asset: room } },
      { start: 56, frames: 14, track: 'ambience', fadeIn: 3, fadeOut: 3, source: { asset: room } },
    ])
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, room), '-ac', '1', '-f', 'f32le', '-'])
    expect(pcm.length).toBe(43_000 * 4)
    let low = Infinity,
      high = 0
    for (let offset = 0; offset < pcm.length; offset += 4) {
      const value = pcm.readFloatLE(offset)
      low = Math.min(low, value)
      high = Math.max(high, value)
    }
    expect(low).toBeGreaterThan(0.005)
    expect(high).toBeLessThan(0.03)
    expect((await foley({ ...job, cut: next }, op)).cut).toBeUndefined()
  })
})
