import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkCreation } from '../shared/applyCreation'
import { emptyEpisode } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { separateSchema } from '../shared/separate'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import type { ProductionInput } from './productionInput'
import { separate } from './separate'

const recording = { kind: 'audio', asset: 'a'.repeat(64) + '.wav', duration: 1, name: 'Mix' } as const
const video = { kind: 'video', asset: 'b'.repeat(64) + '.mp4', duration: 1, name: 'Camera' } as const
const sound: SoundClip = {
  id: 'bed',
  source: recording,
  start: 10,
  frames: 12,
  inFrame: 6,
  track: 'music',
  volume: 0.7,
  fadeIn: 2,
  fadeOut: 1,
  keyframes: [
    { frame: 0, volume: 0.2 },
    { frame: 11, volume: 0.6 },
  ],
  master: { gain: 1.1, denoise: false, enhance: false },
  spatial: { pan: 0.1, distance: 0.2 },
}
const camera: FilmClip = {
  id: 'cam',
  name: 'Camera',
  source: video,
  inFrame: 2,
  frames: 12,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
  keyframes: [
    { frame: 0, x: 0.1, volume: 0.3 },
    { frame: 8, volume: 1 },
  ],
}
const own: SoundClip = { id: 'own', start: ['cam', -4, 'cut', 'own'], frames: 14, track: 'ambience', volume: 1, fadeIn: 0, fadeOut: 0 }
const base: Cut = { ...emptyCut('main'), sounds: [sound] }
const split = { type: 'separate', action: 'split', mode: 'cpu', id: sound.id } as const
const service = localProcesses(() => {})
let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-separation-'))
})
afterAll(async () => {
  await service.close()
  if (dir) await rm(dir, { recursive: true, force: true })
})

function job(cut: Cut) {
  const episode = emptyEpisode('ep', 'Film')
  const files = new Map<string, string>()
  const origins: string[][] = []
  const unexpected = () => {
    throw new Error('Unexpected external work')
  }
  let count = 0
  const input: ProductionInput = {
    cut,
    episode,
    doc: { nodes: {}, edges: {} },
    film: { episodes: [episode], entities: [], materials: [] },
    offering: NOTHING_OFFERED,
    media: unexpected,
    deliver: unexpected,
    local: true,
    models: dir,
    dir,
    newId: () => `stem-${++count}`,
    room: async () => {},
    signal: new AbortController().signal,
    progress: () => {},
    resolve: async (asset) => join(dir, asset),
    runtime: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [], process: service }),
    put: async (path, source) => {
      const asset = `${String(files.size + 1).repeat(64)}.wav`
      files.set(asset, path)
      origins.push(source)
      return asset
    },
  }
  return { input, files, origins }
}

it.each([
  ['locked destination', { ...base, locked: ['effects'] }, 'bed', '解锁'],
  ['silent destination', { ...base, muted: ['music'] }, 'bed', '静音'],
  ['soloed source', { ...base, solo: ['music'] }, 'bed', '独听'],
  ['silent fader', { ...base, sounds: [{ ...sound, keyframes: [{ frame: 0, volume: 0 }] }] }, 'bed', '静音'],
  ['protected owner', { ...base, clips: [{ ...camera, protected: true }], sounds: [own] }, 'own', '受保护'],
  ['detached camera', { ...base, clips: [camera], sounds: [own] }, 'cam', '对应的声音'],
  ['locked sound', { ...base, clips: [camera], sounds: [own], locked: ['ambience'] }, 'own', '解锁'],
  ['long recording', { ...base, sounds: [{ ...sound, frames: 14_401, source: { ...recording, duration: 720 } }] }, 'bed', '10 分钟'],
] satisfies [string, Cut, string, string][])('refuses a %s before decoding or changing anything', async (_case, cut, id, message) => {
  const { input } = job(cut)
  input.resolve = async () => {
    throw new Error('Read recording')
  }
  await expect(separate(input, { ...split, id })).rejects.toThrow(message)
})

it('never takes paths or a command from a separation request, and never substitutes a CPU split for a missing model', async () => {
  expect(separateSchema.safeParse({ ...split, command: 'other', path: 'source.wav' }).success).toBe(false)
  const { input } = job(base)
  input.runtime = async () => {
    throw new Error('Launched runtime')
  }
  const op = { ...split, mode: 'model' } as const
  await expect(separate({ ...input, local: false }, op)).rejects.toThrow('本机')
  await expect(separate(input, op)).rejects.toThrow('955717e8-8726e21a.th')
  const models = await mkdtemp(join(dir, 'bad-'))
  await mkdir(join(models, 'demucs'))
  await writeFile(join(models, 'demucs', '955717e8-8726e21a.th'), 'not a model')
  await expect(separate({ ...input, models }, op)).rejects.toThrow('校验失败')
})

const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '1', ...args])
const pcm = (path: string) => ffmpeg('-i', path, '-f', 'f32le', '-')
const available = ['ffmpeg', 'ffprobe'].every((cmd) => !spawnSync(cmd, ['-version']).error)

describe.skipIf(!available)('offline separation', () => {
  beforeAll(() => {
    const mid = '0.2*sin(2*PI*500*t)'
    const side = '0.15*sin(2*PI*1200*t)'
    const hit = 'if(eq(n,24000),0.5,0)'
    ffmpeg('-f', 'lavfi', '-i', `aevalsrc='${mid}+${side}+${hit}|${mid}-${side}':s=48000:d=1`, join(dir, recording.asset))
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=s=16x16:r=24:d=1',
      '-i',
      join(dir, recording.asset),
      '-c:v',
      'mpeg4',
      '-c:a',
      'alac',
      join(dir, video.asset),
    )
  })

  it('rejects a silent selection instead of importing three silent tracks', async () => {
    const source = { ...recording, asset: 'd'.repeat(64) + '.wav' }
    ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1', join(dir, source.asset))
    const { input, files } = job({ ...base, sounds: [{ ...sound, source }] })
    await expect(separate(input, split)).rejects.toThrow('没有可分离的声音')
    expect(files.size).toBe(0)
  })

  it('places overlay audio at its own absolute frame without muting the main picture or creating a dangling link', async () => {
    const overlay = { ...camera, source: video, id: 'over', start: 18, lane: 1 }
    const { input } = job({ ...base, clips: [camera], sounds: [], overlays: [overlay] })
    const result = await separate(input, { ...split, id: 'over' })
    const next = cutSchema.parse(result.cut)
    expect(next.clips).toEqual([camera])
    expect(next.overlays![0]).toMatchObject({ start: 18, volume: 0, keyframes: [{ frame: 0, x: 0.1 }] })
    expect(playedCut(next).sounds.map((s) => [s.start, s.frames])).toEqual([
      [18, 12],
      [18, 12],
      [18, 12],
    ])
  })

  it('checks local capabilities and gives setup instructions without opening any user recording', async () => {
    const { input, files } = job(base)
    input.resolve = async () => {
      throw new Error('Read recording')
    }
    const result = await separate(input, { type: 'separate', action: 'inspect' })
    expect(result.notices.join(' ')).toMatch(/快速分离可用.*Demucs.*不会自动下载/)
    expect(files.size).toBe(0)
  })

  it('isolates a centred signal, a wide harmonic and a sharp hit while preserving both channels sample for sample', async () => {
    const cut: Cut = { ...base, captions: [{ id: 'line', soundId: sound.id, start: [sound.id, 1], frames: 8, text: 'One' }] }
    const { input, files, origins } = job(cut)
    const result = await separate(input, split)
    const next = cutSchema.parse(result.cut)
    checkCreation(input.episode, cut, next)
    expect(next.sounds[0]).toMatchObject({ volume: 0, source: recording })
    expect(next.sounds[0]?.keyframes).toBeUndefined()
    expect(next.captions).toEqual(cut.captions)
    const stems = next.sounds.slice(1)
    expect(stems.map((s) => s.track)).toEqual(['dialogue', 'music', 'effects'])
    expect(stems[1]!.lane).toBe(1)
    expect(origins).toEqual([[recording.asset], [recording.asset], [recording.asset]])
    expect(result.points.map((p) => p.item)).toEqual(stems.map((s) => s.id))
    const tracks = stems.map((stem) => {
      expect(stem).toMatchObject({
        start: 10,
        frames: 12,
        inFrame: 0,
        volume: sound.volume,
        keyframes: sound.keyframes,
        fadeIn: 2,
        fadeOut: 1,
        master: sound.master,
        spatial: sound.spatial,
      })
      const samples = pcm(files.get(stem.source!.asset)!)
      expect(samples.length).toBe(24_000 * 8)
      return samples
    })
    const [dialogue, music, fx] = tracks
    const tone = (samples: Buffer, hz: number) => {
      let sum = 0
      for (let n = 0; n < 24_000; n++) sum += samples.readFloatLE(n * 8) * Math.sin((2 * Math.PI * hz * n) / 48_000)
      return sum / 12_000
    }
    expect(tone(dialogue!, 500)).toBeGreaterThan(0.15)
    expect(Math.abs(tone(dialogue!, 1200))).toBeLessThan(0.03)
    expect(tone(music!, 1200)).toBeGreaterThan(0.1)
    expect(Math.abs(tone(music!, 500))).toBeLessThan(0.03)
    expect(fx!.readFloatLE(12_000 * 8)).toBeGreaterThan(0.35)
    const dry = pcm(join(dir, recording.asset))
    let error = 0
    for (let i = 0; i < dialogue!.length; i += 4) {
      const mix = dialogue!.readFloatLE(i) + music!.readFloatLE(i) + fx!.readFloatLE(i)
      error = Math.max(error, Math.abs(mix - dry.readFloatLE(i + 12_000 * 8)))
    }
    expect(error).toBeLessThan(0.00001)
    expect(cut.sounds[0]!.volume).toBe(0.7)
  })

  it('keeps the picture animation, removes every live camera gain and bakes reverse timing only once across a save', async () => {
    const cut: Cut = {
      ...base,
      fps: 29,
      clips: [
        { ...camera, id: 'intro', frames: 3 },
        { ...camera, retime: { reverse: true } },
      ],
      sounds: [],
    }
    const { input, files } = job(cut)
    const next = (await separate(input, { ...split, id: 'cam' })).cut!
    const saved = followCut(input.doc, input.episode, storedCut(next), NOTHING_OFFERED)
    expect(saved.clips[1]).toMatchObject({ volume: 0, keyframes: [{ frame: 0, x: 0.1 }], retime: { reverse: true } })
    expect(saved.sounds[0]?.start).toEqual(['cam', 0, 'cut'])
    const count = Math.round((15 * 48_000) / 29) - Math.round((3 * 48_000) / 29)
    for (const stem of playedCut(saved).sounds) {
      expect(stem).toMatchObject({
        start: 3,
        frames: 12,
        inFrame: 0,
        speed: 1,
        keyframes: [
          { frame: 0, volume: 0.3 },
          { frame: 8, volume: 1 },
        ],
      })
      expect(stem.retime).toBeUndefined()
      expect(pcm(files.get(stem.source.asset)!).length).toBe(count * 8)
    }
  })

  it('rebases a detached J-cut at the first playable frame without enabling a second copy of camera audio', async () => {
    const cut: Cut = { ...base, clips: [{ ...camera, id: 'intro', frames: 4 }, camera], sounds: [own] }
    const { input, origins } = job(cut)
    const result = await separate(input, { ...split, id: 'own' })
    const after = playedCut(cutSchema.parse(result.cut))
    expect(after.clips[1]?.volume).toBe(0)
    expect(after.sounds[0]?.volume).toBe(0)
    expect(after.sounds.slice(1).map((s) => [s.start, s.frames])).toEqual([
      [2, 12],
      [2, 12],
      [2, 12],
    ])
    expect(result.cut!.sounds[1]!.start).toEqual(['cam', -2, 'cut'])
    expect(origins).toEqual([[video.asset], [video.asset], [video.asset]])
  })

  it('leaves the source mix and its automation untouched when cancelled between file imports', async () => {
    const cut = structuredClone(base)
    const { input } = job(cut)
    const controller = new AbortController()
    input.signal = controller.signal
    let imports = 0
    input.put = async () => {
      imports++
      controller.abort(new Error('Cancelled'))
      return 'c'.repeat(64) + '.wav'
    }
    await expect(separate(input, split)).rejects.toThrow('Cancelled')
    expect(imports).toBe(1)
    expect(cut).toEqual(base)
  })

  it.skipIf(!process.env.PICREATION_TEST_DEMUCS_MODELS)(
    'separates with the explicitly supplied offline HTDemucs installation',
    async () => {
      const { input } = job(base)
      input.models = process.env.PICREATION_TEST_DEMUCS_MODELS!
      const result = await separate(input, { ...split, mode: 'model' })
      expect(
        playedCut(result.cut!)
          .sounds.slice(1)
          .map((s) => [s.track, s.frames]),
      ).toEqual([
        ['dialogue', 12],
        ['music', 12],
        ['effects', 12],
      ])
      expect(result.notices.join(' ')).toContain('HTDemucs')
    },
    90_000,
  )
})
