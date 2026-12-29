import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { emptyEpisode } from '../shared/film'
import { emptyCut, filmLength, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { beatCut } from './beatCut'
import type { ComposeInput } from './compose'

const still: FilmSource = { kind: 'image', asset: 'a'.repeat(64) + '.png', name: 'Still' }
const video: FilmSource = { kind: 'video', asset: 'b'.repeat(64) + '.mp4', name: 'Video', duration: 4 }
const pulse: FilmSource = { kind: 'audio', asset: 'c'.repeat(64) + '.wav', name: 'Pulse', duration: 5 }
const speech: FilmSource = { kind: 'audio', asset: 'd'.repeat(64) + '.wav', name: 'Voice', duration: 3 }
const clip = (id: string, frames: number): FilmClip => ({
  id,
  name: id,
  source: still,
  frames,
  inFrame: 0,
  speed: 1,
  fit: 'cover',
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
})
const music: SoundClip = {
  id: 'bed',
  start: 6,
  frames: 46,
  track: 'music',
  source: pulse,
  inFrame: 12,
  speed: 2,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
}
const timeline = (): Cut => ({
  ...emptyCut('edit'),
  clips: [clip('a', 20), clip('b', 30)],
  captions: [
    { id: 'one', start: 0, frames: 18, text: '第一句' },
    { id: 'two', start: 27, frames: 23, text: '第二句' },
  ],
})
const input = (cut: Cut): ComposeInput => ({
  cut,
  episode: emptyEpisode('episode', 'Film'),
  media: [],
  newId: () => 'extra',
  resolve: async () => undefined,
  runtime: async () => {
    throw new Error('No decoder expected')
  },
  dir: tmpdir(),
  signal: new AbortController().signal,
  room: async () => {},
})

it('finds pauses between overlapping subtitles without FFmpeg, ignoring titles and missing optional music', async () => {
  const cut = timeline()
  cut.captions.push(
    { id: 'interruption', start: 12, frames: 11, text: '插话' },
    { id: 'title', start: 20, frames: 10, text: '标题', lane: 1 },
  )
  cut.sounds.push(music)
  cut.clips[1] = { ...clip('b', 30), source: video, volume: 0, speed: 1.5, inFrame: 3 }
  const result = await beatCut(input(cut), { type: 'beats', dialogue: true, music: 'bed', tolerance: 3 })
  expect(result.notices.join('')).toContain('缺失')
  expect(result.points).toMatchObject([{ frame: 23, end: 27, item: 'interruption', label: expect.stringContaining('字幕停顿') }])
  expect(result.cut?.clips).toMatchObject([{ frames: 23 }, { frames: 27, inFrame: 7 }])
  expect(playedCut(result.cut!).captions).toEqual(playedCut(cut).captions)
  expect(cut.clips[1]).toMatchObject({ frames: 30, inFrame: 3 })
})

it.each<[string, (cut: Cut) => void]>([
  ['the picture track is locked', (cut) => cut.locked.push('picture')],
  [
    'a shot is protected',
    (cut) => {
      cut.clips[0]!.protected = true
    },
  ],
  [
    'the incoming video has no head handle',
    (cut) => {
      cut.clips[1] = { ...clip('b', 30), source: video, volume: 0 }
    },
  ],
  [
    'the incoming shot would pull a grouped overlay',
    (cut) => {
      cut.clips[1]!.group = 'g'
      cut.overlays = [{ ...clip('layer', 10), source: still, start: 22, lane: 1, group: 'g' }]
    },
  ],
  [
    'a linked sound would be shortened',
    (cut) => {
      cut.sounds.push({ ...music, start: ['a', 0, 'cut'], frames: 20, cutEnd: true })
    },
  ],
  [
    'the marker exceeds the shift tolerance',
    (cut) => {
      cut.captions[0]!.frames = 17
    },
  ],
])('retains evidence without editing when %s', async (_, setup) => {
  const cut = timeline()
  setup(cut)
  const result = await beatCut(input(cut), { type: 'beats', dialogue: true, tolerance: 2 })
  expect(result.cut).toBeUndefined()
  expect(result.points).toMatchObject([{ item: 'one', end: 27 }])
})

it('rejects an oversized fast trim before opening the recording', async () => {
  const cut = timeline()
  cut.sounds = [{ ...music, source: { ...pulse, duration: 2000 }, frames: 24 * 610 }]
  const job = input(cut)
  job.resolve = async () => {
    throw new Error('Unexpected file access')
  }
  await expect(beatCut(job, { type: 'beats', music: 'bed' })).rejects.toMatchObject({
    code: 'invalid',
    message: expect.stringContaining('缩小选段'),
  })
})

it('reports missing material instead of inventing a grid and propagates cancellation while resolving the asset', async () => {
  const cut = timeline()
  cut.sounds = [music]
  const job = input(cut)
  await expect(beatCut(job, { type: 'beats', music: 'bed' })).rejects.toMatchObject({ code: 'unavailable' })
  const stop = new AbortController()
  job.signal = stop.signal
  job.resolve = async () => {
    stop.abort(new Error('Stopped'))
    return pulse.asset
  }
  await expect(beatCut(job, { type: 'beats', music: 'bed' })).rejects.toThrow('Stopped')
})

const available = ['ffmpeg', 'ffprobe'].every((command) => !spawnSync(command, ['-version']).error)
describe.skipIf(!available)('local FFmpeg rhythm analysis', () => {
  const processes = localProcesses(() => {})
  let dir: string
  const local = (cut: Cut): ComposeInput => ({
    ...input(cut),
    dir,
    resolve: async (asset) => join(dir, asset),
    runtime: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', process: processes, encoders: [] }),
  })
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-beats-'))
    const make = async (source: FilmSource, filter: string, ...codec: string[]) => {
      const result = await processes.run({
        name: 'fixture',
        command: 'ffmpeg',
        args: ['-v', 'error', '-f', 'lavfi', '-i', filter, ...codec, join(dir, source.asset)],
      })
      expect(result.code, result.tail.join('\n')).toBe(0)
    }
    const clicks = 'between(t,0.1,0.12)+between(t,1.25,1.27)+between(t,2,2.02)+between(t,3.5,3.52)+between(t,4.15,4.17)'
    await make(pulse, `aevalsrc='sin(2*PI*960*t)*(0.01+0.7*(${clicks}))':s=48000:d=5`)
    await make(speech, `aevalsrc='sin(2*PI*300*t)*0.3*(between(t,0.75,1)+between(t,1.25,1.5)+between(t,1.8,2))':s=48000:d=3`)
    await make(video, `color=black:s=96x54:r=24:d=4,drawbox=x=8:y=8:w=32:h=28:c=white:t=fill:enable='between(n,36,57)'`, '-c:v', 'mpeg4')
  })
  afterAll(async () => {
    await processes.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('rolls to irregular transients in the selected playing trim while preserving linked tracks and a longer tail', async () => {
    const cut: Cut = {
      ...emptyCut('edit'),
      clips: [clip('a', 13), clip('b', 12), clip('c', 15), clip('d', 16)],
      overlays: [{ ...clip('layer', 22), source: still, start: 5, lane: 1 }],
      captions: [{ id: 'title', start: ['b', 0], lane: 1, frames: 6, text: '片名' }],
      sounds: [music, { ...music, id: 'tail', track: 'effects', start: 54, frames: 11 }],
      locked: ['music', 'captions', 'effects'],
    }
    const result = await beatCut(local(cut), { type: 'beats', music: 'bed', tolerance: 2, range: { start: 10, end: 48 } })
    expect(result.points.map((p) => [p.item, p.frame])).toEqual([
      ['bed', 15],
      ['bed', 24],
      ['bed', 42],
    ])
    const next = playedCut(result.cut!)
    expect(next.clips.map((c) => c.start)).toEqual([0, 15, 24, 42])
    const before = playedCut(cut)
    expect(next.sounds).toEqual(before.sounds)
    expect(next.captions).toEqual(before.captions)
    expect(next.overlays).toEqual(before.overlays)
    expect(filmLength(next)).toBe(65)
  })

  it('finds an existing music bed without a track hint while excluding effects from automatic beat selection', async () => {
    const cut = timeline()
    cut.sounds = [music, { ...music, id: 'effects', track: 'effects' }]
    const result = await beatCut(local(cut), { type: 'beats' })
    expect(result.points).toContainEqual(expect.objectContaining({ item: 'bed', frame: 24 }))
    expect(result.points.some(({ item }) => item === 'effects')).toBe(false)
  })

  it('keeps a beat under a word as evidence but chooses the nearest safe alternative even in music-only mode', async () => {
    const cut = timeline()
    cut.captions = [{ id: 'word', start: 22, frames: 5, text: '等一等' }]
    cut.sounds.push(music)
    const result = await beatCut(local(cut), { type: 'beats', music: 'bed', tolerance: 5 })
    expect(result.points).toContainEqual(expect.objectContaining({ item: 'bed', frame: 24 }))
    expect(result.cut?.clips[0]?.frames).toBe(15)
  })

  it('measures a real pause in a slowed recording without subtitle cues', async () => {
    const cut: Cut = {
      ...emptyCut('edit'),
      clips: [clip('a', 33), clip('b', 57)],
      sounds: [{ ...music, id: 'voice', source: speech, track: 'dialogue', speed: 0.5, frames: 84 }],
    }
    const result = await beatCut(local(cut), { type: 'beats', dialogue: true, range: { start: 12, end: 65 } })
    const first = result.points[0]!
    expect(first).toMatchObject({ item: 'voice', label: expect.stringContaining('对白停顿') })
    expect(Math.abs(first.frame - 30)).toBeLessThanOrEqual(1)
    expect(Math.abs(first.end! - 42)).toBeLessThanOrEqual(1)
    expect(result.cut?.clips[0]?.frames).toBe(first.frame)
    expect(playedCut(result.cut!).sounds).toEqual(playedCut(cut).sounds)
  })

  it('finds the moving edge inside a sped-up video and rolls the source in-point to that exact frame', async () => {
    const cut: Cut = { ...emptyCut('edit'), clips: [clip('a', 20), { ...clip('b', 36), source: video, inFrame: 24, speed: 2 }] }
    const result = await beatCut(local(cut), { type: 'beats', motion: true, range: { start: 20, end: 34 }, tolerance: 6 })
    expect(result.points).toMatchObject([{ item: 'b', frame: 26, label: expect.stringContaining('动作') }])
    expect(result.cut?.clips).toMatchObject([{ frames: 26 }, { frames: 30, inFrame: 36 }])
  })
})
