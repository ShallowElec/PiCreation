import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { emptyEpisode } from '../shared/film'
import { NOTHING_OFFERED } from '../shared/image'
import { lipSyncSchema } from '../shared/lipSync'
import { identity } from '../shared/motion'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip, type SoundClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { lipSync } from './lipSync'
import type { ProductionInput } from './productionInput'

const picture = { kind: 'video', name: 'Shapes', asset: 'a'.repeat(64) + '.mp4', duration: 3 } as const
const speech = { kind: 'audio', name: 'Pulses', asset: 'b'.repeat(64) + '.wav', duration: 3 } as const
const actor: FilmClip = {
  id: 'actor',
  name: 'Moving bar',
  source: picture,
  frames: 24,
  inFrame: 2,
  speed: 1,
  fit: 'contain',
  volume: 1,
  transform: { ...identity, x: 12 / 192 },
  transition: 'cut',
  transitionFrames: 0,
}
const dialogue: SoundClip = {
  id: 'voice',
  source: speech,
  start: ['actor', 3],
  frames: 18,
  inFrame: 2,
  track: 'dialogue',
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
}
// The monitor adds 48 px above the image and translates the clip 12 px to the right.
const op = lipSyncSchema.parse({
  type: 'lipSync',
  id: 'actor',
  audio: 'voice',
  box: [36 / 192, 76 / 192, 96 / 192, 112 / 192],
  strength: 1,
})

function job(): ProductionInput {
  const cut: Cut = {
    ...emptyCut('cut'),
    fps: 12,
    width: 192,
    height: 192,
    clips: [{ ...actor, id: 'intro', frames: 4 }, { ...actor }],
    sounds: [{ ...dialogue }],
  }
  const episode = emptyEpisode('e', 'Film')
  const unexpected = () => {
    throw new Error('Unexpected external work')
  }
  return {
    cut,
    episode,
    film: { episodes: [episode], entities: [], materials: [] },
    doc: { nodes: {}, edges: {} },
    offering: NOTHING_OFFERED,
    media: unexpected,
    newId: () => 'test',
    dir: tmpdir(),
    models: tmpdir(),
    local: true,
    resolve: unexpected,
    runtime: unexpected,
    deliver: unexpected,
    put: unexpected,
    progress: () => {},
    room: async () => {},
    signal: new AbortController().signal,
  }
}

it.each(['track', 'shot'])('does not decode speech for a protected %s', async (lock) => {
  const input = job()
  if (lock === 'track') input.cut.locked.push('picture')
  else input.cut.clips[1]!.protected = true
  await expect(lipSync(input, op)).rejects.toMatchObject({ code: 'refused' })
})

it('rejects a dialogue item ending at the picture in-point before opening either source', async () => {
  const input = job()
  input.cut.sounds = [{ ...dialogue, start: 0, frames: 4 }]
  await expect(lipSync(input, op)).rejects.toThrow('没有重叠')
})
const available = ['ffmpeg', 'ffprobe'].every((name) => !spawnSync(name, ['-version']).error)
describe.skipIf(!available)('local speech-driven mouth tracking', () => {
  const processes = localProcesses(() => {})
  let dir: string
  const run = async (...args: string[]) => {
    const result = await processes.run({ name: 'FFmpeg', command: 'ffmpeg', args: ['-v', 'error', '-y', ...args] })
    expect(result.code, result.tail.join('\n')).toBe(0)
  }
  const local = (): ProductionInput => ({
    ...job(),
    dir,
    resolve: async (asset) => join(dir, asset),
    runtime: async () => ({ process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libvpx-vp9', 'aac'] }),
  })
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-mouth-'))
    const shapes = [
      'color=0x888888:s=192x96:r=12:d=3[bg]',
      'color=0xf8f8f8:s=60x36:r=12:d=3,drawbox=x=10:y=16:w=40:h=4:c=black:t=fill[fg]',
      '[bg][fg]overlay=x=12+4*n:y=28',
    ]
    await run(
      '-f',
      'lavfi',
      '-i',
      shapes.join(';'),
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=175:duration=3',
      '-c:v',
      'mpeg4',
      '-q:v',
      '1',
      '-c:a',
      'aac',
      join(dir, picture.asset),
    )
    const pulses = '0.3*(sin(2*PI*400*t)*between(t,0.25,0.58)+sin(2*PI*4200*t)*between(t,0.92,1.25))'
    await run('-f', 'lavfi', '-i', `aevalsrc='${pulses}':s=48000:d=3`, join(dir, speech.asset))
  })
  afterAll(async () => {
    await processes.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('opens at the moving seam according to the selected audio trim and narrows for equal-energy sibilants without moving the edit', async () => {
    const input = local()
    let output = ''
    const asset = 'c'.repeat(64) + '.mp4'
    input.put = async (path, origins) => {
      output = path
      expect(origins).toEqual([picture.asset, speech.asset])
      return asset
    }
    const result = await lipSync(input, op)
    const after = cutSchema.parse(result.cut)
    expect(result.points[0]).toMatchObject({ item: 'actor', frame: 7, end: 25 })
    expect(after.clips[1]).toMatchObject({
      id: 'actor',
      source: { asset, width: 192, height: 96, duration: 2 },
      inFrame: 0,
      frames: 24,
      transform: actor.transform,
    })
    expect(after.clips[0]).toEqual(input.cut.clips[0])
    expect(playedCut(after).sounds).toEqual(playedCut(input.cut).sounds)
    expect(input.cut.clips[1]).toEqual(actor)
    const raw = join(dir, 'render.gray')
    await run('-i', output, '-map', '0:v:0', '-pix_fmt', 'gray', '-f', 'rawvideo', raw)
    const pixels = await readFile(raw)
    const dark = (frame: number, x = 54 + 4 * frame) => {
      let rows = 0
      for (let y = 28; y < 64; y++) if (pixels[(frame * 96 + y) * 192 + x]! < 65) rows++
      return rows
    }
    expect(pixels.length).toBe(24 * 192 * 96)
    const vowel = dark(6),
      hiss = dark(14)
    expect(vowel).toBeGreaterThan(12)
    expect(hiss).toBeLessThan(vowel - 5)
    expect(hiss).toBeGreaterThan(dark(10))
    for (const frame of [1, 10, 22]) expect(dark(frame)).toBeCloseTo(4, 0)
    expect(dark(14, 54)).toBe(0)
    // Its embedded steady guide tone must not be replaced by the pulsed dialogue.
    const guide = join(dir, 'guide.pcm')
    await run('-i', output, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', guide)
    const audio = await readFile(guide)
    let amplitude = 0
    for (let i = 100; i < 1000; i += 2) amplitude = Math.max(amplitude, Math.abs(audio.readInt16LE(i)))
    expect(amplitude).toBeGreaterThan(1000)
  })

  it('preserves the opacity of a translucent overlay, including through the animated patch', async () => {
    const source = { ...picture, asset: 'd'.repeat(64) + '.webm' }
    await run(
      '-i',
      join(dir, picture.asset),
      '-vf',
      'format=yuva420p,lut=a=160',
      '-an',
      '-auto-alt-ref',
      '0',
      '-c:v',
      'libvpx-vp9',
      join(dir, source.asset),
    )
    const input = local()
    input.cut.clips = [input.cut.clips[0]!]
    input.cut.overlays = [{ ...actor, start: 4, lane: 1, source }]
    input.cut.sounds = [{ ...dialogue, start: 7 }]
    let output = ''
    input.put = async (path) => {
      output = path
      return 'e'.repeat(64) + '.webm'
    }
    const result = await lipSync(input, op)
    expect(result.cut?.overlays?.[0]).toMatchObject({ id: 'actor', lane: 1, start: 4, frames: 24 })
    const raw = join(dir, 'overlay.gray')
    await run('-c:v', 'libvpx-vp9', '-i', output, '-vf', 'alphaextract', '-f', 'rawvideo', raw)
    const alpha = await readFile(raw)
    for (const x of [5, 78]) expect(Math.abs(alpha[(6 * 96 + 46) * 192 + x]! - 160)).toBeLessThan(5)
  })

  it('does not invent a performance when the selected dialogue only overlaps in silence', async () => {
    const input = local()
    input.cut.sounds = [{ ...dialogue, start: 0, inFrame: 14, frames: 10 }]
    await expect(lipSync(input, op)).rejects.toThrow('安静')
  })
})
