import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { emptyCut, type Cut, type FilmClip, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { renderStems } from './render'

const video = { kind: 'video', name: 'Camera', asset: 'a'.repeat(64) + '.mp4', duration: 1 } as const
const clip: FilmClip = {
  id: 'main',
  name: 'Camera',
  source: video,
  inFrame: 0,
  frames: 12,
  speed: 1,
  volume: 0.5,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
}
const bed: SoundClip = {
  id: 'bed',
  track: 'music',
  start: 0,
  frames: 12,
  inFrame: 0,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
  source: { kind: 'audio', name: 'Bed', asset: 'b'.repeat(64) + '.wav', duration: 1 },
}

/** Decode at the file's own rate and channel count. Resampling here would hide a delivery error. */
function pcm(path: string, samples: number) {
  const info = execFileSync('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=format_name:stream=sample_rate,channels',
    '-of',
    'json',
    path,
  ])
  expect(JSON.parse(info.toString())).toMatchObject({ format: { format_name: 'wav' }, streams: [{ sample_rate: '48000', channels: 2 }] })
  const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'f32le', '-'])
  expect(bytes.length).toBe(samples * 8)
  return (sample: number, channel = 0) => bytes.readFloatLE(sample * 8 + channel * 4)
}

describe.skipIf(['ffmpeg', 'ffprobe'].some((cmd) => spawnSync(cmd, ['-version']).error))('WAV stems', () => {
  let dir: string
  const process = localProcesses(() => {})
  const runtime = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [], process }
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-stems-'))
    // Lossless flat signals make even a single sample of bleed or a doubled clip audible in the assertions.
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=s=16x16:r=24:d=1',
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=0.25:s=48000:d=1',
      '-c:v',
      'mpeg4',
      '-c:a',
      'alac',
      join(dir, video.asset),
    ])
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.25|-0.25:s=24000:d=1', join(dir, bed.source!.asset)])
  })
  afterAll(async () => {
    await process.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('separates camera, overlay and detached sound from a faded and ducked bed, including the silent caption tail', async () => {
    const cut: Cut = {
      ...emptyCut('cut'),
      clips: [clip, { ...clip, id: 'second' }],
      overlays: [{ ...clip, source: video, id: 'over', lane: 1, start: 3, frames: 3, volume: 1 }],
      sounds: [
        { id: 'own', track: 'effects', start: ['second', 3, 'cut', 'own'], frames: 6, volume: 1, fadeIn: 0, fadeOut: 0 },
        {
          ...bed,
          start: 6,
          fadeIn: 6,
          master: {
            gain: 2,
            denoise: false,
            enhance: false,
            duck: [
              { frame: 0, volume: 1 },
              { frame: 6, volume: 0.5 },
            ],
          },
        },
      ],
      captions: [{ id: 'tail', start: 24, frames: 5, text: 'End' }],
    }
    const stems = await renderStems({ cut, dir: join(dir, 'mix'), runtime, resolve: (asset) => join(dir, asset) }, [
      'effects',
      'dialogue',
      'music',
    ])
    const samples = new Map(stems.map(({ track, path }) => [track, pcm(path, 58_000)]))
    const voice = samples.get('dialogue')!
    const fx = samples.get('effects')!
    const music = samples.get('music')!
    expect([voice(0), voice(5999), voice(6000), voice(6000, 1), voice(12000), voice(24000), voice(33000)]).toEqual([
      0.125, 0.125, 0.375, 0.375, 0.125, 0, 0,
    ])
    expect([fx(29999), fx(30000), fx(41999), fx(42000)]).toEqual([0, 0.25, 0.25, 0])
    expect(music(11999)).toBe(0)
    expect(music(18000)).toBeCloseTo(0.1875, 4)
    expect(music(18000, 1)).toBeCloseTo(-0.1875, 4)
    expect(music(30000)).toBeCloseTo(0.25, 4)
    for (const read of samples.values()) expect(read(57999)).toBe(0)
  })

  it('isolates exactly the chosen post-fader range without restarting its fade or decoding its neighbours', async () => {
    const range = { start: 4, end: 7 }
    const cut: Cut = {
      ...emptyCut('selection'),
      fps: 29,
      sounds: [
        { ...bed, start: 1, fadeIn: 6 },
        { ...bed, id: 'other', source: video },
      ],
    }
    const [stem] = await renderStems(
      {
        cut,
        dir: join(dir, 'selection'),
        runtime,
        resolve: (asset) => (asset === bed.source!.asset ? join(dir, asset) : undefined),
        pcm: { range, soundId: bed.id },
      },
      ['music'],
    )
    const data = await readFile(stem!.path)
    expect(data.length).toBe((Math.round((48_000 * 7) / 29) - Math.round((48_000 * 4) / 29)) * 8)
    expect(data.readFloatLE(0)).toBeCloseTo(0.125, 3)
    expect(data.readFloatLE(4)).toBeCloseTo(-0.125, 3)
    expect(data.readFloatLE(data.length - 8)).toBeCloseTo(0.25, 3)
  })

  it('preserves the start and headroom of overlapping sounds across intermediate mixes', async () => {
    const cut: Cut = {
      ...emptyCut('batch'),
      fps: 29,
      sounds: Array.from({ length: 33 }, (_, i) => ({ ...bed, id: `s${i}`, start: 3, frames: 10, volume: 0.25 })),
    }
    const [stem] = await renderStems({ cut, dir: join(dir, 'batch'), runtime, resolve: (asset) => join(dir, asset) }, ['music'])
    const sample = pcm(stem!.path, Math.round((48_000 * 13) / 29))
    const start = Math.round((48_000 * 3) / 29)
    expect(sample(start - 1)).toBe(0)
    expect(sample(start + 1000)).toBeCloseTo(33 * 0.25 * 0.25, 4)
  })

  it('keeps muted and non-solo stems aligned without opening those sources or unrequested tracks', async () => {
    const unheard = { ...bed, source: video }
    const cut: Cut = {
      ...emptyCut('solo'),
      fps: 29,
      clips: [clip],
      muted: ['ambience'],
      solo: ['ambience', 'music', 'effects'],
      sounds: [bed, { ...unheard, id: 'air', track: 'ambience', frames: 17 }, { ...unheard, id: 'fx', track: 'effects' }],
    }
    const resolve = (asset: string) => (asset === bed.source!.asset ? join(dir, asset) : undefined)
    const stems = await renderStems({ cut, dir: join(dir, 'solo'), runtime, resolve }, ['music', 'ambience', 'dialogue'])
    const samples = new Map(stems.map(({ track, path }) => [track, pcm(path, Math.round((48_000 * 17) / 29))]))
    expect(samples.get('music')!(1000)).toBeCloseTo(0.25, 4)
    for (const track of ['ambience', 'dialogue'] as const) expect(samples.get(track)!(1000)).toBe(0)
    await expect(renderStems({ cut, dir, runtime, resolve }, ['effects'])).rejects.toThrow('找不到媒体')
  })
})
