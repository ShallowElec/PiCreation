import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { emptyEpisode } from '../shared/film'
import { NOTHING_OFFERED } from '../shared/image'
import { soundSyncSchema, spatialAt } from '../shared/soundSync'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import type { ProductionInput } from './productionInput'
import { renderCut, renderStems } from './render'
import { soundSync } from './soundSync'
import { soundFile } from './workingSound'

const video: FilmSource = { kind: 'video', name: 'Camera', asset: 'a'.repeat(64) + '.mp4', duration: 3 }
const recorder: FilmSource = { kind: 'audio', name: 'Location', asset: 'b'.repeat(64) + '.wav' }
const repeated: FilmSource = { ...recorder, asset: 'c'.repeat(64) + '.wav' }
const tone: FilmSource = { ...recorder, asset: 'd'.repeat(64) + '.wav' }
const clip: FilmClip = {
  id: 'shot',
  name: 'Camera',
  source: video,
  inFrame: 4,
  frames: 52,
  speed: 1,
  volume: 0,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
}
const audio: SoundClip = {
  id: 'mic',
  start: 8,
  frames: 40,
  source: recorder,
  track: 'dialogue',
  inFrame: 0,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
}
const timeline = (): Cut => ({ ...emptyCut('cut'), fps: 20, width: 160, height: 96, clips: [clip], sounds: [audio] })
const processes = localProcesses(() => {})
const runtime = { process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libx264', 'aac'] }
afterAll(() => processes.close())

function job(cut: Cut, dir = tmpdir(), source = recorder): ProductionInput {
  const episode = emptyEpisode('episode', 'Film')
  const unexpected = () => {
    throw new Error('Unexpected external work')
  }
  return {
    cut,
    dir,
    episode,
    doc: { nodes: {}, edges: {} },
    film: { episodes: [episode], materials: [], entities: [] },
    offering: NOTHING_OFFERED,
    local: true,
    models: dir,
    put: unexpected,
    deliver: unexpected,
    progress: () => {},
    room: async () => {},
    signal: new AbortController().signal,
    newId: () => 'new',
    media: () => [{ ref: 'take', source, description: '', uses: [] }],
    runtime: async () => runtime,
    resolve: async (asset) => join(dir, asset),
  }
}
const align = { type: 'soundSync', action: 'align', reference: 'shot', recording: { ref: 'take' } } as const
const spatial = { pan: -1, distance: 0, keys: [{ frame: 8, pan: 1, distance: 1 }] }
const place = { type: 'soundSync', action: 'spatial', id: 'mic', spatial } as const

it('places keys on audible frames even when a J-cut hides the beginning of a recording', async () => {
  const cut = timeline()
  cut.sounds = [{ ...audio, start: ['shot', -5, 'cut'] }]
  const result = await soundSync(job(cut), place)
  const item = playedCut(cutSchema.parse(result.cut)).sounds[0]!
  expect(item).toMatchObject({ start: 0, frames: 35, inFrame: 5 })
  expect(spatialAt(item.spatial!, 4)).toEqual({ pan: 0, distance: 0.5 })
  expect(spatialAt(item.spatial!, 20)).toEqual({ pan: 1, distance: 1 })
  expect(cut.sounds[0]!.spatial).toBeUndefined()
  await expect(soundSync(job(cut), { ...place, spatial: { ...spatial, keys: [{ frame: 35, pan: 0, distance: 0 }] } })).rejects.toThrow(
    '超出',
  )
})

it('follows the overlapping overlay in programme space, retaining the mix before and after the move', async () => {
  const cut = timeline()
  const previous = { pan: -0.3, distance: 0.1, keys: [{ frame: 18, pan: 0.6, distance: 1 }] }
  cut.sounds = [{ ...audio, spatial: previous }]
  cut.overlays = [
    {
      ...clip,
      id: 'layer',
      source: video,
      start: 16,
      frames: 9,
      lane: 1,
      keyframes: [
        { frame: 0, x: -0.45, scale: 0.5 },
        { frame: 8, x: 0.45, scale: 2 },
      ],
    },
  ]
  const next = await soundSync(job(cut), { type: 'soundSync', action: 'follow', picture: 'layer', id: 'mic', distance: 0.5 })
  const path = cutSchema.parse(next.cut).sounds[0]!.spatial!
  expect(spatialAt(path, 0)).toEqual({ pan: -0.3, distance: 0.1 })
  expect(spatialAt(path, 7).pan).toBeCloseTo(0.05)
  expect(spatialAt(path, 8).pan).toBeCloseTo(-0.9)
  expect(spatialAt(path, 8).distance).toBeCloseTo(5 / 6)
  expect(spatialAt(path, 16).pan).toBeCloseTo(0.9)
  expect(spatialAt(path, 16).distance).toBeCloseTo(1 / 6)
  expect(spatialAt(path, 17).pan).toBeCloseTo(0.55)
  expect(spatialAt(path, 18)).toEqual({ pan: 0.6, distance: 1 })
})

it('refuses locked, detached and protected targets without opening media', async () => {
  const cut = timeline()
  cut.locked = ['dialogue']
  const input = job(cut)
  input.resolve = () => {
    throw new Error('Unexpected read')
  }
  await expect(soundSync(input, align)).rejects.toThrow('锁定')
  cut.locked = []
  cut.clips = [{ ...clip, protected: true }]
  cut.sounds = [{ id: 'mic', start: ['shot', 0, 'cut', 'own'], track: 'effects', frames: 52, volume: 1, fadeIn: 0, fadeOut: 0 }]
  await expect(soundSync(input, place)).rejects.toThrow('保护')
  await expect(soundSync(input, { ...place, id: 'shot' })).rejects.toThrow('分离')
})

const missing = ['ffmpeg', 'ffprobe'].some((cmd) => spawnSync(cmd, ['-version']).error)
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-threads', '1', ...args])
const pcm = (file: string) => ffmpeg('-i', file, '-map', '0:a:0', '-f', 'f32le', '-')

describe.skipIf(missing)('local recording and stereo export', () => {
  let dir: string
  const resolve = (asset: string) => join(dir, asset)
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sync-wave-'))
    const motion = 'color=0x181818:s=160x96:r=20:d=3[bg];color=white:s=16x12:r=20:d=3[fg];[bg][fg]overlay=x=12+2*n:y=28'
    const pulses =
      "aevalsrc='0.4*between(t,0.36,0.49)+0.2*between(t,0.93,1.17)+0.31*between(t,1.6,1.665)+0.21*between(t,2.14,2.43)+0.28*between(t,2.56,2.923)':s=48000:d=3"
    ffmpeg('-f', 'lavfi', '-i', motion, '-f', 'lavfi', '-i', pulses, '-c:v', 'mpeg4', '-c:a', 'alac', resolve(video.asset))
    ffmpeg('-i', resolve(video.asset), '-af', 'adelay=350:all=1,volume=-0.4', resolve(recorder.asset))
    ffmpeg('-f', 'lavfi', '-i', "aevalsrc='0.35*lt(mod(t,0.5),0.1)':s=48000:d=3", resolve(repeated.asset))
    ffmpeg('-f', 'lavfi', '-i', 'sine=f=600:r=48000:d=2', resolve(tone.asset))
  })
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('matches an inverted, quieter take to a muted camera trim and keeps its source and sync when trimming pre-roll at zero', async () => {
    const cut = { ...timeline(), sounds: [] }
    const result = await soundSync(job(cut, dir), soundSyncSchema.parse(align))
    expect(result.notices.join('')).toMatch(/-11 帧.*-550 毫秒.*置信度/)
    const next = cutSchema.parse(result.cut)
    expect(next.sounds[0]).toMatchObject({ id: 'new', source: recorder, inFrame: 11, frames: 56, start: ['shot', 0, 'cut'] })
    expect(result.points).toMatchObject([{ item: 'new', frame: 0, end: 52 }])
    expect(cut.sounds).toEqual([])
  })

  it('moves a trimmed double-speed recording and its caption, not the guide or its fader automation', async () => {
    const cut = timeline()
    const pace = { speed: 2, retime: { preservePitch: false } }
    cut.clips = [{ ...clip, ...pace, frames: 25 }]
    cut.sounds = [
      {
        ...audio,
        ...pace,
        start: ['shot', 2, 'picture'],
        inFrame: 19,
        frames: 21,
        fadeIn: 3,
        spatial,
        keyframes: [{ frame: 7, volume: 0.2 }],
      },
    ]
    cut.captions = [{ id: 'cue', start: ['mic', 3], soundId: 'mic', frames: 5, text: 'Cue' }]
    const result = await soundSync(job(cut, dir), { ...align, recording: { id: 'mic' } })
    expect(result.notices.join('')).toContain('+4 帧')
    const next = cutSchema.parse(result.cut)
    expect(next.sounds[0]).toMatchObject({ ...cut.sounds[0], start: ['shot', 4, 'picture'] })
    expect(playedCut(next).captions[0]).toMatchObject({ start: 7, soundId: 'mic' })
    expect(next.clips).toEqual(cut.clips)
  })

  it('reports ambiguous recurring pulses rather than moving or adding media', async () => {
    const cut = timeline()
    cut.sounds = [{ ...audio, source: repeated }]
    const result = await soundSync(job(cut, dir, repeated), { ...align, reference: 'mic' })
    expect(result.cut).toBeUndefined()
    expect(result.notices.join('')).toContain('置信度')
  })

  it('decodes only the requested reversed camera interval to stereo without reapplying the mix or sharing output paths', async () => {
    const cut = timeline()
    cut.clips = [{ ...clip, frames: 50, retime: { reverse: true }, spatial, master: { gain: 0, enhance: true, denoise: true } }]
    const input = job(cut, dir)
    const range = { start: 5, end: 16 }
    const [one, two] = await Promise.all([soundFile(input, 'shot', range), soundFile(input, 'shot', range)])
    expect(one.path).not.toBe(two.path)
    expect(one).toMatchObject({ start: 5, frames: 11, asset: video.asset })
    const samples = pcm(one.path)
    expect(samples.length).toBe(11 * 2400 * 8)
    for (const channel of [0, 1]) {
      expect(samples.readFloatLE(6000 * 8 + 4 * channel)).toBeCloseTo(0.21, 4)
      expect(samples.readFloatLE(22000 * 8 + 4 * channel)).toBe(0)
    }
    await expect(soundFile(input, 'shot', { start: 50, end: 60 })).rejects.toThrow('重叠')
  })

  it('pans with a moving subject tracked in both directions from the selected monitor frame', async () => {
    const cut = timeline()
    cut.clips = [{ ...clip, inFrame: 0, frames: 20 }]
    cut.sounds = [{ ...audio, start: 0, frames: 20 }]
    const result = await soundSync(job(cut, dir), {
      type: 'soundSync',
      action: 'follow',
      id: 'mic',
      picture: 'shot',
      frame: 9,
      box: [29 / 160, 25 / 96, 51 / 160, 43 / 96],
    })
    const path = result.cut!.sounds[0]!.spatial!
    expect(spatialAt(path, 0).pan).toBeCloseTo(-0.725, 1)
    expect(spatialAt(path, 9).pan).toBeCloseTo(-0.5)
    expect(spatialAt(path, 19).pan).toBeCloseTo(-0.25, 1)
  })

  it('moves the mono camera across a stereo stem without doubling a hard pan or restarting gain at a key', async () => {
    const cut = timeline()
    cut.clips = [
      {
        ...clip,
        inFrame: 0,
        frames: 51,
        volume: 1,
        spatial: {
          ...spatial,
          keys: [
            { frame: 8, pan: -1, distance: 0 },
            { frame: 32, pan: 1, distance: 1 },
          ],
        },
      },
      { ...clip, id: 'second', inFrame: 8, frames: 3, volume: 0.25, spatial: { pan: 1, distance: 1 } },
    ]
    cut.sounds = []
    const [stem] = await renderStems({ cut, dir: join(dir, 'stem'), runtime, resolve }, ['dialogue'])
    const samples = pcm(stem!.path)
    const read = (frame: number, channel = 0) => samples.readFloatLE(8 * frame * 2400 + 4 * channel)
    expect(read(8)).toBeCloseTo(0.4, 4)
    expect(read(8, 1)).toBeCloseTo(0, 4)
    for (const channel of [0, 1]) expect(read(20, channel)).toBeCloseTo(0.2 * 10 ** (-9 / 20), 4)
    expect(read(44)).toBeCloseTo(0, 4)
    expect(read(44, 1)).toBeCloseTo(0.21 * 10 ** (-18 / 20), 4)
    expect(read(52)).toBeCloseTo(0, 4)
    expect(read(52, 1)).toBeCloseTo(0.1 * 10 ** (-18 / 20), 4)
  })

  it.skipIf(missing || !runtime.encoders.every((name) => ffmpeg('-encoders').includes(` ${name} `)))(
    'preserves the independent track pan and attenuation through a ranged AAC movie export',
    async () => {
      const cut = timeline()
      cut.sounds = [
        {
          ...audio,
          source: tone,
          start: 0,
          spatial: {
            ...spatial,
            keys: [
              { frame: 12, pan: -1, distance: 0 },
              { frame: 13, pan: 1, distance: 1 },
            ],
          },
        },
      ]
      const result = await renderCut({
        cut,
        runtime,
        resolve,
        dir: join(dir, 'movie'),
        range: { start: 5, end: 24 },
        format: 'mp4',
        captions: 'none',
      })
      const samples = pcm(result.output)
      const rms = (frame: number, channel: number) => {
        let energy = 0
        for (let i = 0; i < 2400; i++) energy += samples.readFloatLE((frame * 2400 + i) * 8 + channel * 4) ** 2
        return Math.sqrt(energy / 2400)
      }
      expect(rms(4, 0)).toBeGreaterThan(0.05)
      expect(rms(4, 1)).toBeLessThan(0.002)
      expect(rms(10, 0)).toBeLessThan(0.002)
      expect(rms(10, 1) / rms(4, 0)).toBeCloseTo(10 ** (-18 / 20), 2)
    },
  )
})
