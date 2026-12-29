import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { emptyCut, type Cut, type PlayedClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { inputOf, videoFrames } from './composite'
import { renderCut, renderStems, soundWindow } from './render'

const fps = 10
const curve = [
  { frame: 0, speed: 0.5 },
  { frame: 20, speed: 1.5 },
]
const clip: PlayedClip = {
  id: 'v',
  name: '灰阶',
  start: 0,
  inFrame: 12,
  frames: 20,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  source: { name: '灰阶', asset: 'a'.repeat(64) + '.mp4', kind: 'video', duration: 6 },
}
const ffmpeg = (...args: string[]) =>
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '1', ...args], { maxBuffer: 4 * 1024 * 1024 })
const available = ['ffmpeg', 'ffprobe'].every((command) => !spawnSync(command, ['-version']).error)

function frequency(pcm: Buffer, start: number, end: number): number {
  let cycles = 0
  for (let n = Math.round(start * 48_000); n < Math.round(end * 48_000); n++) {
    if (pcm.readFloatLE(n * 4 - 4) <= 0 && pcm.readFloatLE(n * 4) > 0) cycles++
  }
  return cycles / (end - start)
}

describe.skipIf(!available)('FFmpeg clip clocks', () => {
  const process = localProcesses(() => {})
  const runtime = { process, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }
  let dir: string
  let video: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retime-'))
    video = join(dir, 'frames.mkv')
    ffmpeg('-f', 'lavfi', '-i', "nullsrc=s=16x16:r=10:d=6,geq=lum='16+3*N':cb=128:cr=128", '-c:v', 'ffv1', video)
  })
  afterAll(async () => {
    await process.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it.each([
    { retime: { freeze: true }, expected: [12, 12, 12, 12, 12] },
    { retime: { reverse: true }, expected: [25, 24, 23, 22, 21] },
    { retime: { curve }, expected: [15, 16, 17, 18, 19] },
    { retime: { curve, reverse: true }, expected: [27, 26, 25, 24, 23] },
  ])('decodes the actual source frames for a range inside $retime', ({ retime, expected }) => {
    const window = { clip: { ...clip, retime }, from: 6, frames: 5, pictureEnd: 6, path: video }
    const frame = 16 * 16 * 1.5
    const pixels = ffmpeg(
      ...inputOf(window, { fps }),
      '-vf',
      videoFrames(window, fps).join(','),
      '-pix_fmt',
      'yuv420p',
      '-f',
      'rawvideo',
      '-',
    )
    expect(pixels.length).toBe(frame * 5)
    expect(expected.map((_, i) => (pixels[frame * i]! - 16) / 3)).toEqual(expected)
  })

  it.each([
    { preservePitch: true, hz: 440 },
    { preservePitch: false, hz: 880 },
  ])('renders a 2× recording at $hz Hz', ({ preservePitch, hz }) => {
    const filters = soundWindow({ ...clip, speed: 2, frames: 10, retime: { preservePitch } }, fps)
    const pcm = ffmpeg('-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=4', '-af', filters.join(','), '-f', 'f32le', '-')
    expect(frequency(pcm, 0.2, 0.8)).toBeCloseTo(hz, -1)
  })

  const stem = async (name: string, filter: string, frames: number, retime: PlayedClip['retime']) => {
    const path = join(dir, `${name}.wav`)
    ffmpeg('-f', 'lavfi', '-i', filter, '-c:a', 'pcm_f32le', path)
    const cut: Cut = {
      ...emptyCut('edit'),
      fps,
      sounds: [
        {
          id: 's',
          track: 'dialogue',
          start: 0,
          frames,
          inFrame: 0,
          retime,
          fadeIn: 0,
          fadeOut: 0,
          volume: 1,
          source: { kind: 'audio', asset: 'b'.repeat(64) + '.wav', name },
        },
      ],
    }
    const [result] = await renderStems({ cut, dir: join(dir, name), runtime, resolve: () => path }, ['dialogue'])
    return ffmpeg('-i', result!.path, '-af', 'pan=mono|c0=c0', '-f', 'f32le', '-')
  }

  it('keeps attacks in step with the picture when a reversed speed ramp preserves pitch', async () => {
    const pcm = await stem('attack', "aevalsrc='0.5*sin(2*PI*440*t)*between(t,0.9,1.25)':s=48000:d=2", 20, { curve, reverse: true })
    const signal = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4)
    const first = signal.findIndex((sample) => Math.abs(sample) > 0.1)
    // At frame 10 the ramp has consumed 7.5 frames, bringing the end of the attack to 1 s.
    expect(Math.abs(first / 48_000 - 1)).toBeLessThan(0.065)
  })

  it.skipIf(!available || !ffmpeg('-encoders').toString().includes('libx264 '))(
    'exports a range across reverse chunks without restarting the clock at a seam',
    async () => {
      const { start: _, ...picture } = clip
      const cut = { ...emptyCut('cut'), fps, width: 32, height: 32, clips: [{ ...picture, frames: 42, retime: { reverse: true } }] }
      const result = await renderCut({
        cut,
        dir: join(dir, 'film'),
        runtime: { ...runtime, encoders: ['libx264'] },
        resolve: () => video,
        range: { start: 3, end: 38 },
        format: 'mp4',
        captions: 'none',
      })
      const pixels = ffmpeg('-i', result.output, '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-')
      const stride = 32 * 32 * 1.5
      expect(pixels.length).toBe(35 * stride)
      for (const n of [0, 7, 8, 16, 24, 31, 32, 34]) expect(Math.abs(pixels[n * stride]! - (16 + 3 * (50 - n)))).toBeLessThan(3)
    },
  )

  it('reverses audio across bounded render runs without a dropped or repeated sample at the seam', async () => {
    const pcm = await stem('reverse', 'aevalsrc=t/16:s=48000:d=13', 130, { reverse: true })
    expect(pcm.length).toBe(13 * 48_000 * 4)
    for (const n of [0, 48_000, 12 * 48_000 - 1, 12 * 48_000, 13 * 48_000 - 1])
      expect(pcm.readFloatLE(n * 4)).toBeCloseTo((13 * 48_000 - 1 - n) / (16 * 48_000), 6)
  })

  it.each([true, false])('retimes the rendered stem along a ramp (preserve pitch: %s)', async (preservePitch) => {
    const pcm = await stem(`ramp-${preservePitch}`, 'sine=f=440:r=48000:d=2', 20, { curve, preservePitch })
    expect(pcm.length).toBe(2 * 48_000 * 4)
    expect(Math.abs(frequency(pcm, 0.2, 0.6) - (preservePitch ? 440 : 308))).toBeLessThan(15)
    expect(Math.abs(frequency(pcm, 1.4, 1.8) - (preservePitch ? 440 : 572))).toBeLessThan(15)
  })
})
