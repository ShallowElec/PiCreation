import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateRequest, JobState } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeMp4, encodeMp4 } from './mp4.ts'
import { runVideoTask } from './video.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-fake-video-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const [WIDTH, HEIGHT, FPS] = [32, 16, 8]
/** Four frames, each of one colour. */
const COLOURS = [
  [200, 40, 40],
  [40, 200, 40],
  [40, 40, 200],
  [200, 200, 40],
]
const frames = () => COLOURS.map((c) => new Uint8Array(WIDTH * HEIGHT * 4).map((_, i) => (i % 4 === 3 ? 255 : (c[i % 4] ?? 0))))

describe('the stand-in’s videos', () => {
  it('a video it wrote reads back as the frames it was written from', () => {
    const read = decodeMp4(encodeMp4(frames(), WIDTH, HEIGHT, FPS))
    expect([read.width, read.height, read.fps, read.frames.length]).toEqual([WIDTH, HEIGHT, FPS, 4])
    // Within the rounding of the colours to YCbCr and back.
    read.frames.forEach((f, n) => expect([...f.subarray(0, 3)].every((v, c) => Math.abs(v - (COLOURS[n]?.[c] ?? 0)) <= 2)).toBe(true))
  })

  it('refuses a video another encoder wrote', () => {
    expect(() => decodeMp4(new Uint8Array(64))).toThrow('演示引擎只能读取它自己生成的视频')
  })

  it.each([
    ['video-interpolate', { multiplier: 2 }, {}, { width: 32, height: 16, fps: 16, frames: 8 }],
    ['video-upscale', { factor: 2 }, {}, { width: 64, height: 32, fps: 8, frames: 4 }],
    ['video-extend', {}, { duration: 1 }, { width: 32, height: 16, fps: 8, frames: 8 }],
  ])('answers %s with a video of the expected length, rate and size', async (task, params: Record<string, JobState>, more, expected) => {
    const input = join(dir, 'in.mp4')
    await writeFile(input, encodeMp4(frames(), WIDTH, HEIGHT, FPS))
    const r = { kind: 'video', task, media: [input], params, prompt: '', width: WIDTH, height: HEIGHT, dir, ...more } as GenerateRequest
    const [output] = (await runVideoTask(r)).outputs
    const read = decodeMp4(await readFile(output?.file ?? ''))
    expect({ width: read.width, height: read.height, fps: read.fps, frames: read.frames.length }).toEqual(expected)
    expect(output).toMatchObject({ kind: 'video', duration: expected.frames / expected.fps, fps: expected.fps })
  })

  it.each([
    ['video-to-audio', 'as long as the video', { duration: 0.5, prompt: '' }, 0.5],
    ['text-to-speech', 'for each character of the text', { prompt: '你好' }, 0.3],
  ])('answers %s with sound %s', async (task, _, more, duration) => {
    const r = { kind: 'video', task, media: [], width: WIDTH, height: HEIGHT, dir, ...more } as unknown as GenerateRequest
    const [output] = (await runVideoTask(r)).outputs
    expect(output).toMatchObject({ kind: 'audio', mime: 'audio/wav', duration })
    // The WAV's data chunk holds two bytes a sample at 16 kHz.
    expect((await readFile(output?.file ?? '')).readUInt32LE(40)).toBe(duration * 16_000 * 2)
  })
})
