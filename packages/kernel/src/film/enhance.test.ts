import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { enhanceSchema } from '../shared/enhance'
import { emptyEpisode } from '../shared/film'
import { NOTHING_OFFERED } from '../shared/image'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { enhance } from './enhance'
import type { ProductionInput } from './productionInput'
import { probe } from './render'
import { clipFile, replacedVideo } from './workingMedia'

const fps = 12,
  width = 96,
  height = 64
const clip = (id = 'a'): FilmClip => ({
  id,
  name: id,
  fit: 'cover',
  inFrame: 4,
  frames: 12,
  speed: 1,
  volume: 0.6,
  transition: 'cut',
  transitionFrames: 0,
  source: { kind: 'video', name: id, asset: `${id.repeat(64)}.mp4`, width, height, duration: 4 },
})
const timeline = (...clips: FilmClip[]): Cut => ({ ...emptyCut('film'), clips, width, height, fps })
const runner = localProcesses(() => {})
const runtime = { process: runner, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libvpx-vp9', 'aac'] }
const available = ['ffmpeg', 'ffprobe'].every((cmd) => !spawnSync(cmd, ['-version']).error)
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '1', ...args])
const encoders = available ? ffmpeg('-encoders').toString() : ''
let dir: string

function job(cut: Cut) {
  const episode = emptyEpisode('e', 'Film')
  const files: string[] = []
  const origins: string[][] = []
  const unexpected = () => {
    throw new Error('Unexpected external work')
  }
  const input: ProductionInput = {
    cut,
    episode,
    doc: { nodes: {}, edges: {} },
    film: { episodes: [episode], entities: [], materials: [] },
    offering: NOTHING_OFFERED,
    media: unexpected,
    newId: unexpected,
    deliver: unexpected,
    local: true,
    models: dir,
    dir,
    signal: new AbortController().signal,
    progress: () => {},
    room: async () => {},
    runtime: async () => runtime,
    resolve: async (asset) => join(dir, asset),
    async put(path, assets) {
      files.push(path)
      origins.push(assets)
      return files.length.toString().repeat(64) + extname(path)
    },
  }
  return { input, files, origins }
}

afterAll(async () => {
  await runner.close()
  if (dir) await rm(dir, { recursive: true, force: true })
})

it('refuses locked, nonadjacent or out-of-scope work before resolving any source', async () => {
  const { input } = job(timeline(clip(), clip('b'), clip('c')))
  input.resolve = () => {
    throw new Error('Unexpected read')
  }
  const target = { type: 'enhance', id: 'a' } as const
  await expect(enhance(input, { ...target, action: 'bridge', next: 'c', frames: 4 })).rejects.toThrow(/相邻/)
  await expect(enhance(input, { ...target, action: 'interpolate', fps })).rejects.toThrow(/帧率/)
  await expect(enhance({ ...input, local: false }, { ...target, action: 'upscale', scale: 2 })).rejects.toThrow(/本机/)
  input.cut.clips[1]!.protected = true
  await expect(enhance(input, { ...target, action: 'interpolate', slow: 2 })).rejects.toThrow(/保护/)
  await expect(enhance(input, { ...target, action: 'bridge', next: 'b', frames: 4 })).rejects.toThrow(/保护/)
  input.cut.locked.push('picture')
  await expect(clipFile(input, 'a')).rejects.toThrow(/解锁/)
  expect(enhanceSchema.safeParse({ ...target, action: 'upscale', scale: 2, command: 'external' }).success).toBe(false)
})

it('does not silently trim a detached J-cut or reinterpret cancellation as missing footage', async () => {
  const { input } = job(timeline(clip()))
  input.cut.sounds = [{ id: 's', track: 'dialogue', start: ['a', -2, 'cut', 'own'], frames: 14, fadeIn: 0, fadeOut: 0, volume: 1 }]
  await expect(clipFile(input, 'a')).rejects.toThrow(/跨越/)
  input.cut.sounds = []
  const stop = new AbortController()
  input.signal = stop.signal
  input.resolve = async () => {
    stop.abort(new Error('Stopped'))
    return undefined
  }
  await expect(clipFile(input, 'a')).rejects.toThrow('Stopped')
})

const luma = (file: string) => ffmpeg('-i', file, '-map', '0:v:0', '-pix_fmt', 'gray', '-f', 'rawvideo', '-')
function center(pixels: Buffer, frame: number): number {
  let weighted = 0,
    mass = 0
  for (let x = 0; x < width; x++) {
    const ink = Math.max(0, pixels[(frame * height + 30) * width + x]! - 20)
    weighted += ink * x
    mass += ink
  }
  return weighted / mass
}

describe.skipIf(!encoders.includes('libvpx-vp9'))('local film enhancement', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-enhance-'))
    const moving = `nullsrc=s=${width}x${height}:r=${fps}:d=4,geq=lum='if(between(X,4+2*N,19+2*N)*between(Y,16,47),228,20)':cb=128:cr=128`
    const click = "aevalsrc='0.5*sin(2*PI*440*t)*between(t,0.85,1.1)':s=48000:d=4"
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      moving,
      '-f',
      'lavfi',
      '-i',
      click,
      '-c:v',
      'mpeg4',
      '-q:v',
      '1',
      '-c:a',
      'aac',
      join(dir, clip().source!.asset),
    )
    const solid = (y: string) => `nullsrc=s=${width}x${height}:r=${fps}:d=4,geq=lum='${y}':cb=128:cr=128`
    for (const [id, value] of [
      ['b', '210'],
      ['c', '24'],
      ['d', '90+80*mod(N,2)'],
      ['e', '118+17*random(1)'],
    ] as const)
      ffmpeg('-f', 'lavfi', '-i', solid(value), '-c:v', 'mpeg4', '-q:v', '1', join(dir, clip(id).source!.asset))
  })

  it('creates actual in-between pictures in a high-fps asset, leaving trim, effects and cut clock independent', async () => {
    const shot = {
      ...clip(),
      speed: 2,
      shotId: 'shot',
      follows: true as const,
      grade: { exposure: 1, saturation: 0, contrast: 1, temperature: 0 },
    }
    const { input, files } = job(timeline(shot))
    const result = await enhance(input, { type: 'enhance', id: 'a', action: 'interpolate', fps: 24 })
    const edit = cutSchema.parse(result.cut)
    expect(edit.fps).toBe(12)
    expect(edit.clips[0]).toMatchObject({ id: 'a', shotId: 'shot', speed: 1, frames: 12, inFrame: 0, grade: shot.grade, volume: 0.6 })
    expect(edit.clips[0]!.follows).toBeUndefined()
    expect(input.cut.clips[0]).toBe(shot)
    expect(await probe(runtime, files[0]!, input.signal, true)).toMatchObject({ fps: 24, frames: 24, audio: true, width, height })
    const pixels = luma(files[0]!)
    expect(Math.abs(center(pixels, 0) - 19.5)).toBeLessThan(1)
    const middle = center(pixels, 9)
    expect(middle).toBeGreaterThan(center(pixels, 8) + 0.5)
    expect(middle).toBeLessThan(center(pixels, 10) - 0.5)
  })

  it('stretches a detached guide signal in sync with the motion and ripples the next shot and its cue', async () => {
    const cut = timeline(clip(), clip('b'))
    cut.sounds.push({
      id: 's',
      track: 'dialogue',
      start: ['a', 0, 'cut', 'own'],
      frames: 12,
      cutEnd: true,
      fadeIn: 0,
      fadeOut: 0,
      volume: 1,
    })
    cut.captions.push({ id: 'cue', start: ['b', 1], text: 'B', frames: 3 })
    const { input, files } = job(cut)
    const result = await enhance(input, { type: 'enhance', id: 'a', action: 'interpolate', slow: 2 })
    const next = playedCut(cutSchema.parse(result.cut))
    expect(next.clips[0]).toMatchObject({ volume: 0, speed: 1, frames: 24 })
    expect(result.cut!.clips[0]!.volume).toBe(0.6)
    expect(next.clips[1]!.start).toBe(24)
    expect(next.captions[0]!.start).toBe(25)
    expect(next.sounds[0]).toMatchObject({ start: 0, frames: 24, inFrame: 0, speed: 1, source: next.clips[0]!.source })
    const pcm = ffmpeg('-i', files[0]!, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-')
    const first = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2).findIndex((x) => Math.abs(x) > 2000)
    expect(Math.abs(first / 8000 - 2 * (0.85 - 4 / fps))).toBeLessThan(0.09)
  })

  it('joins the two untouched anchors through a continuous sequence without shifting the edit', async () => {
    const { input, files, origins } = job(timeline(clip('c'), clip('b')))
    const result = await enhance(input, { type: 'enhance', id: 'c', action: 'bridge', next: 'b', frames: 5 })
    const next = playedCut(cutSchema.parse(result.cut))
    expect(next.clips.map(({ id, start, frames }) => [id, start, frames])).toEqual([
      ['c', 0, 12],
      ['b', 12, 12],
    ])
    expect(origins).toEqual([
      [clip('c').source!.asset, clip('b').source!.asset],
      [clip('b').source!.asset, clip('c').source!.asset],
    ])
    const pixels = Buffer.concat(files.map(luma))
    const values = Array.from({ length: 7 }, (_, i) => pixels[(9 + i) * width * height]!)
    expect(values[0]).toBeLessThan(16)
    expect(values[6]).toBeGreaterThan(210)
    for (let i = 1; i < values.length; i++) expect(values[i]! - values[i - 1]!).toBeGreaterThan(15)
  })

  it('deflickers a reversed overlay without baking its transform or losing the later frames', async () => {
    const { input, files } = job(timeline(clip()))
    const layer = { ...clip('d'), frames: 36, source: clip('d').source!, retime: { reverse: true }, lane: 1, start: 3, zoom: 1.5 }
    input.cut.overlays = [layer]
    const result = await enhance(input, { type: 'enhance', action: 'deflicker', id: 'd' })
    const edit = cutSchema.parse(result.cut)
    expect(edit.overlays![0]).toMatchObject({ id: 'd', frames: 36, speed: 1, inFrame: 0, start: 3, zoom: 1.5, lane: 1 })
    expect(edit.overlays![0]!.retime).toBeUndefined()
    expect(edit.clips).toEqual(input.cut.clips)
    const pixels = luma(files[0]!)
    const levels = Array.from({ length: 32 }, (_, n) => pixels[width * height * n]!)
    expect(Math.max(...levels) - Math.min(...levels)).toBeLessThan(30)
  })

  it.each(['stabilize', 'denoise', 'sharpen'] as const)('keeps the full media and timing through %s', async (action) => {
    const { input, files } = job(timeline(clip()))
    await enhance(input, { type: 'enhance', action, id: 'a' })
    expect(await probe(runtime, files[0]!, input.signal, true)).toMatchObject({ frames: 12, fps, width, height, audio: true })
    expect(center(luma(files[0]!), 10)).toBeGreaterThan(25)
  })

  it('reduces more grain at higher denoise strength', async () => {
    const variance = async (strength: number) => {
      const { input, files } = job(timeline(clip('e')))
      await enhance(input, { type: 'enhance', action: 'denoise', id: 'e', strength })
      const pixels = luma(files[0]!)
      const mean = pixels.reduce((sum, x) => sum + x, 0) / pixels.length
      return pixels.reduce((sum, x) => sum + (x - mean) ** 2, 0) / pixels.length
    }
    expect(await variance(5)).toBeLessThan((await variance(1)) * 0.75)
  })

  it('retains the actual WebM alpha plane across a temporal filter', async () => {
    const layer = clip('f')
    const asset = 'f'.repeat(64) + '.webm'
    layer.source = { ...layer.source!, asset }
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=red@0.25:s=96x64:r=12:d=2,format=yuva420p',
      '-c:v',
      'libvpx-vp9',
      '-auto-alt-ref',
      '0',
      join(dir, asset),
    )
    const { input, files } = job(timeline(layer))
    await enhance(input, { type: 'enhance', action: 'interpolate', id: 'f', fps: 24 })
    const mask = ffmpeg('-c:v', 'libvpx-vp9', '-i', files[0]!, '-vf', 'alphaextract', '-f', 'rawvideo', '-')
    expect(mask.length).toBe(width * height * 24)
    expect(Math.abs(mask[width * height * 11]! - 64)).toBeLessThan(4)
  })

  it('never silently resizes if the optional NCNN tool reports success but writes no frames', async () => {
    const { input, files } = job(timeline({ ...clip(), frames: 2 }))
    input.runtime = async () => ({
      ...runtime,
      process: {
        async run(spec) {
          if (spec.command !== 'realesrgan-ncnn-vulkan') return runner.run(spec)
          if (spec.args.includes('-h')) spec.onLine?.('stderr', 'realesrgan-x4plus')
          return { code: 0, tail: [] }
        },
      },
    })
    await expect(enhance(input, { type: 'enhance', action: 'upscale', id: 'a', scale: 2 })).rejects.toThrow(/输出帧不完整/)
    expect(files).toEqual([])
  })

  it.skipIf(!process.env['PICREATION_TEST_REALESRGAN'] || !!spawnSync('realesrgan-ncnn-vulkan', ['-h']).error)(
    'performs a real two-frame x4plus run, preserving playback rate and audio at the requested 2× size',
    { timeout: 60_000 },
    async () => {
      const { input, files } = job(timeline({ ...clip(), frames: 2 }))
      await enhance(input, { type: 'enhance', action: 'upscale', id: 'a', scale: 2 })
      expect(await probe(runtime, files[0]!, input.signal, true)).toMatchObject({
        frames: 2,
        fps,
        width: width * 2,
        height: height * 2,
        audio: true,
      })
    },
  )

  it('refuses a mismatched frame count or a lost soundtrack before adding a derivative to the project', async () => {
    const { input, files } = job(timeline(clip()))
    const work = await clipFile(input, 'a')
    await expect(replacedVideo(input, work.clip, join(dir, clip('b').source!.asset))).rejects.toThrow(/帧数/)
    const silent = join(dir, 'silent.mp4')
    ffmpeg('-i', work.path, '-an', '-c:v', 'copy', silent)
    await expect(replacedVideo(input, work.clip, silent)).rejects.toThrow(/原声/)
    expect(files).toEqual([])
  })
})
