import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkCreation } from '../shared/applyCreation'
import { applyProduction } from '../shared/applyProduction'
import { breakdownSchema } from '../shared/breakdown'
import { creationMedia, refOf } from '../shared/creationMedia'
import { emptyEpisode } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { sourceStart } from '../shared/retime'
import { emptyShot } from '../shared/shotTable'
import { emptyCut, filmLength, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { breakdown } from './breakdown'
import type { ProductionInput } from './productionInput'

const video: FilmSource = { name: '原片', kind: 'video', asset: 'a'.repeat(64) + '.mp4', duration: 99 }
const audio: FilmSource = { name: '声音', kind: 'audio', asset: 'b'.repeat(64) + '.wav', duration: 40 }
const shots = { type: 'breakdown', action: 'shots', ref: refOf(video.asset) } as const
const shorts = { type: 'breakdown', action: 'shorts', seconds: 5 } as const
const picture = (id: string, frames: number): FilmClip => ({
  id,
  frames,
  name: id,
  source: video,
  speed: 1,
  fit: 'contain',
  volume: 1,
  inFrame: 10,
  transition: 'cut',
  transitionFrames: 0,
})
const track = (id: string, track: SoundClip['track'], start: number, frames: number): SoundClip => ({
  id,
  track,
  start,
  frames,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
  source: audio,
  inFrame: 20,
})
const unexpected = async (): Promise<never> => {
  throw new Error('Unexpected media operation')
}
function setup(cut: Cut = emptyCut('cut-1'), source = video): ProductionInput {
  let number = 0
  const episode = emptyEpisode('episode', '测试')
  episode.cuts = [storedCut(cut)]
  const doc = { nodes: {}, edges: {} }
  const film = { episodes: [episode], entities: [], materials: [{ id: 'file', source, tags: [], collection: '', origin: '', created: 1 }] }
  return {
    doc,
    film,
    episode,
    cut,
    offering: NOTHING_OFFERED,
    media: () => creationMedia(doc, film, NOTHING_OFFERED),
    local: true,
    models: '',
    dir: '',
    signal: new AbortController().signal,
    newId: () => `new-${++number}`,
    progress: () => {},
    resolve: unexpected,
    runtime: unexpected,
    room: unexpected,
    put: unexpected,
    deliver: unexpected,
  }
}

it('refuses stale refs, paths, non-video assets and locked tracks before opening a file', async () => {
  for (const ref of ['file:///temp/clip.mp4', video.asset, 'old'])
    await expect(breakdown(setup(), { ...shots, ref })).rejects.toMatchObject({ code: 'invalid' })
  await expect(breakdown(setup(undefined, audio), { ...shots, ref: refOf(audio.asset) })).rejects.toMatchObject({ code: 'invalid' })
  await expect(breakdown(setup({ ...emptyCut('edit'), locked: ['picture'] }), shots)).rejects.toThrow('锁定')
  await expect(breakdown({ ...setup(), resolve: async () => undefined }, shots)).rejects.toMatchObject({ code: 'not-found' })
  expect(breakdownSchema.safeParse({ ...shots, threshold: 0, args: ['-i'] }).success).toBe(false)
  expect(breakdownSchema.safeParse({ ...shorts, range: { start: 10, end: 10 } }).success).toBe(false)
})

const available = ['ffmpeg', 'ffprobe'].every((cmd) => !spawnSync(cmd, ['-version']).error)
describe.skipIf(!available)('FFmpeg scene detection', () => {
  let dir: string
  const process = localProcesses(() => {})
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-breakdown-'))
    const made = await process.run({
      name: 'fixture',
      command: 'ffmpeg',
      args: [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        "color=black:s=96x54:r=20:d=2,drawbox=c=white:t=fill:enable='between(n,15,29)+eq(n,39)'",
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:d=3',
        '-c:a',
        'aac',
        '-c:v',
        'mpeg4',
        '-threads',
        '1',
        join(dir, video.asset),
      ],
    })
    expect(made.code, made.tail.join('\n')).toBe(0)
  })
  afterAll(async () => {
    await process.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })
  const input = (cut?: Cut) => ({
    ...setup(cut),
    dir,
    runtime: async () => ({ process, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }),
    resolve: async (asset: string) => join(dir, asset),
  })

  it('appends real scene trims at the project fps, not the card or audio duration, and reopens them beside the untouched script', async () => {
    const job = input({ ...emptyCut('cut-1'), clips: [{ ...picture('old', 12), protected: true }] })
    const script = '不可覆盖的剧本。\n第二段。'
    const old = { ...emptyShot('2'), id: 'old', action: '之前的画面', imageIds: [], anchor: { start: 0, end: 8 } }
    job.episode.story = { title: '原题', script, shots: [old] }
    const result = await breakdown(job, shots)
    const story = result.story!
    expect(story).toMatchObject({ title: '原题', script })
    expect(story.shots[0]).toEqual(old)
    expect(job.episode.story.shots).toEqual([old])
    expect(story.shots.map(({ number }) => number)).toEqual(['2', '3', '4', '5'])
    const saved = applyProduction(job.film, job.episode, job.cut, structuredClone(result), job.doc, job.offering, job.newId, 1)
    const episode = saved.episodes[0]!
    expect(episode.story).toEqual(story)
    const restored = followCut(job.doc, episode, episode.cuts[0]!, job.offering)
    expect(restored.clips[0]).toEqual(job.cut.clips[0])
    expect(restored.clips.slice(1).map(({ inFrame, frames }) => [inFrame, frames])).toEqual([
      [0, 18],
      [18, 18],
      [36, 12],
    ])
    expect(result.points.map(({ frame, end }) => [frame, end])).toEqual([
      [12, 30],
      [30, 48],
      [48, 60],
    ])
    for (const [i, clip] of restored.clips.slice(1).entries()) {
      const id = story.shots[i + 1]!.id
      expect(clip).toMatchObject({ id, shotId: id, volume: 1, source: { asset: video.asset, duration: 2 } })
      expect(restored.board![i]).toEqual({ id, frames: clip.frames })
    }
    expect(JSON.stringify(result)).not.toContain(dir)
  })

  it('keeps every source frame as one editable shot when the minimum removes all scene cuts', async () => {
    const result = await breakdown(input(), { ...shots, minFrames: 36 })
    expect(result.cut?.clips).toMatchObject([{ inFrame: 0, frames: 48, source: { asset: video.asset } }])
    expect(result.story?.script).toBe('')
  })
})

it('splits every track on the same clock, favoring chapters and moving an unsafe marker to the end of a line', async () => {
  const cut: Cut = {
    ...emptyCut('cut-1'),
    fps: 10,
    locked: ['music'],
    clips: [{ ...picture('long', 150), speed: 2 }],
    sounds: [track('music', 'music', 0, 150), track('fx', 'effects', 20, 110), track('voice', 'dialogue', 88, 14)],
    captions: [{ id: 'words', text: '别在句中剪开', start: ['voice', 0], soundId: 'voice', frames: 14 }],
    overlays: [{ ...picture('logo', 90), source: video, lane: 1, start: 35, inFrame: 7 }],
    chapters: [
      { id: 'intro', name: '前奏', start: 0, frames: 45, kind: 'chapter' },
      { id: 'talk', name: '访谈', start: 45, frames: 105, kind: 'chapter' },
      { id: 'point', name: '重点', start: 95, frames: 1, kind: 'marker' },
    ],
  }
  const before = structuredClone(cut)
  const input = setup(cut)
  const result = await breakdown(input, shorts)
  expect(cut).toEqual(before)
  expect(result.cut).toBeUndefined()
  const versions = result.versions!
  expect(new Set(versions.map((part) => part.id)).size).toBe(3)
  const played = versions.map((part) => {
    checkCreation(input.episode, cut, part)
    expect(part.locked).toEqual(['music'])
    return playedCut(followCut(input.doc, input.episode, storedCut(part), input.offering))
  })
  expect(played.map(filmLength)).toEqual([45, 57, 48])
  expect(played.map((part) => part.clips[0]!.inFrame)).toEqual([10, 100, 214])
  const times = (items: { start: number; frames: number; inFrame: number }[]) =>
    items.map(({ start, frames, inFrame }) => [start, frames, inFrame])
  expect(times(played.flatMap((part) => part.sounds.filter((sound) => sound.track === 'music')))).toEqual([
    [0, 45, 20],
    [0, 57, 65],
    [0, 48, 122],
  ])
  expect(times(played.flatMap((part) => part.sounds.filter((sound) => sound.track === 'effects')))).toEqual([
    [20, 25, 20],
    [0, 57, 45],
    [0, 28, 102],
  ])
  expect(times(played.flatMap((part) => part.overlays!))).toEqual([
    [35, 10, 7],
    [0, 57, 17],
    [0, 23, 74],
  ])
  expect(played.flatMap((part) => part.captions)).toMatchObject([{ start: 43, frames: 14, soundId: 'voice' }])
  expect(played[1]?.sounds.find((sound) => sound.id === 'voice')).toMatchObject({ start: 43, frames: 14 })
  expect(played[1]?.chapters).toMatchObject([
    { name: '访谈', start: 0, frames: 57 },
    { name: '重点', start: 50, frames: 1 },
  ])
  expect(played[2]?.chapters).toMatchObject([{ name: '访谈', start: 0, frames: 48 }])
})

it('uses a safe marker, preserves protected pictures intact and rejects truncation at either edge of the selection', async () => {
  const input = setup({
    ...emptyCut('cut-1'),
    fps: 10,
    clips: [picture('first', 80), { ...picture('held', 40), protected: true }, picture('last', 50)],
    chapters: [{ id: 'm', kind: 'marker', name: '转折', start: 54, frames: 1 }],
    captions: [{ id: 'line', start: 25, frames: 10, text: '请保留' }],
  })
  const result = await breakdown(input, { ...shorts, range: { start: 5, end: 165 } })
  expect(result.points[0]).toMatchObject({ frame: 5, end: 54 })
  expect(result.versions!.flatMap((part) => part.clips.filter((clip) => clip.protected))).toEqual([input.cut.clips[1]])
  for (const range of [
    { start: 30, end: 170 },
    { start: 0, end: 99 },
    { start: 0, end: 171 },
  ])
    await expect(breakdown(input, { ...shorts, range })).rejects.toMatchObject({ code: 'invalid' })
})

it('uses imported cue boundaries on a continuous recording and keeps the half-frame phase of independent takes', async () => {
  const clip = { ...picture('v', 100), shotId: 's', follows: true as const, speed: 1.5 }
  const input = setup({
    ...emptyCut('cut-1'),
    fps: 10,
    clips: [clip],
    sounds: [{ ...track('speech', 'dialogue', 0, 100), speed: 1.5 }],
    captions: [{ id: 'cue', start: 43, frames: 10, text: '再见' }],
    overlays: [{ ...picture('overlay', 100), source: video, start: 0, lane: 1, speed: 0.5 }],
  })
  const result = await breakdown(input, shorts)
  const saved = applyProduction(input.film, input.episode, input.cut, result, input.doc, input.offering, input.newId, 1)
  const episode = saved.episodes[0]!
  expect(episode.cuts).toHaveLength(3)
  const second = playedCut(followCut(input.doc, episode, episode.cuts[2]!, input.offering))
  expect(second.clips[0]?.source?.asset).toBe(video.asset)
  expect(sourceStart(second.clips[0]!)).toBe(89.5)
  expect(sourceStart(second.sounds[0]!)).toBe(99.5)
  expect(sourceStart(second.overlays![0]!)).toBe(36.5)
  expect(second.captions).toEqual([])
})

it('does not return a misleading single version, split an entire voice take or continue an aborted request', async () => {
  const input = setup({ ...emptyCut('e'), fps: 10, clips: [picture('long', 110)], sounds: [track('line', 'dialogue', 0, 110)] })
  await expect(breakdown(input, shorts)).rejects.toThrow('切点')
  await expect(breakdown(input, { ...shorts, seconds: 11 })).rejects.toThrow('目标时长')
  await expect(breakdown({ ...input, signal: AbortSignal.abort() }, shots)).rejects.toMatchObject({ name: 'AbortError' })
})
