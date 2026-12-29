import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { maskAt, type Mask } from '../shared/effects'
import { emptyEpisode } from '../shared/film'
import { identity } from '../shared/motion'
import { cutSchema, emptyCut, type FilmClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import type { FinishInput } from './finish'
import { trackMask } from './trackMask'

const source = { kind: 'video', asset: 'a'.repeat(64) + '.mp4', name: 'Moving square' } as const
const mask: Mask = { shape: 'ellipse', x: 0.1875, y: 0.448, width: 0.14, height: 0.11, feather: 0.2 }
const clip: FilmClip = {
  id: 'shot',
  name: 'A',
  source,
  frames: 8,
  inFrame: 3,
  speed: 2,
  volume: 1,
  fit: 'contain',
  transition: 'cut',
  transitionFrames: 0,
  transform: { ...identity, x: 0.15, scale: 1.25 },
  effects: [{ type: 'blur', amount: 0.8, mask }],
}
const processes = localProcesses(() => {})
const input = (dir = tmpdir()): FinishInput => ({
  cut: { ...emptyCut('edit'), width: 96, height: 96, fps: 12, clips: [clip] },
  episode: emptyEpisode('episode', 'Film'),
  resolve: async (asset) => (asset === source.asset ? join(dir, asset) : undefined),
  runtime: async () => ({ process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }),
  signal: new AbortController().signal,
  dir,
  room: async () => {},
})
afterAll(() => processes.close())

it.each(['locked', 'protected'])('does not read the source of a %s picture', async (state) => {
  const job = input()
  if (state === 'locked') job.cut.locked.push('picture')
  else job.cut.clips = [{ ...clip, protected: true }]
  job.resolve = async () => {
    throw new Error('Source should not be read')
  }
  await expect(trackMask(job, 'shot', 0)).rejects.toThrow(/解锁|保护/)
})

it('propagates cancellation during media resolution rather than reporting a missing file', async () => {
  const controller = new AbortController()
  const reason = new Error('Cancelled')
  const job = input()
  job.signal = controller.signal
  job.resolve = async () => {
    controller.abort(reason)
    return undefined
  }
  await expect(trackMask(job, 'shot', 0)).rejects.toBe(reason)
})

const missing = (command: string) => !!spawnSync(command, ['-version']).error
describe.skipIf(missing('ffmpeg') || missing('ffprobe'))('local mask tracking', () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-mask-'))
    const background = 'color=0x181818:s=192x96:r=12:d=3,drawbox=x=128:y=24:w=32:h=32:c=yellow:t=fill'
    const video = `${background}[bg];color=white:s=16x12:r=12:d=3[fg];[bg][fg]overlay=x=12+4*n:y=24+2*n:enable='lt(n,21)'`
    const result = await processes.run({
      name: 'FFmpeg',
      command: 'ffmpeg',
      args: ['-v', 'error', '-f', 'lavfi', '-i', video, '-c:v', 'mpeg4', join(dir, source.asset)],
    })
    expect(result.code, result.tail.join('\n')).toBe(0)
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  it.each([false, true])('follows the trimmed, sped-up subject inside the letterbox before clip motion (reverse: %s)', async (reverse) => {
    const job = input(dir)
    if (reverse) {
      const seed: Mask = {
        ...mask,
        x: 92 / 192,
        y: 114 / 192,
        shape: 'polygon',
        invert: true,
        points: [
          { x: 0.5, y: 0 },
          { x: 1, y: 0.5 },
          { x: 0.5, y: 1 },
          { x: 0, y: 0.5 },
        ],
      }
      job.cut.clips = [{ ...clip, retime: { reverse }, effects: [{ type: 'mask', mask: seed }] }]
    }
    const result = await trackMask(job, 'shot', 0)
    const tracked = cutSchema.parse(result.cut).clips[0]!.effects![0]!.mask!
    for (const frame of [0, 3, 7]) {
      const at = maskAt(tracked, frame)
      const played = reverse ? 7 - frame : frame
      expect(Math.abs(at.x - (36 + 8 * played) / 192)).toBeLessThan(0.015)
      expect(Math.abs(at.y - (48 + 38 + 4 * played) / 192)).toBeLessThan(0.015)
    }
    expect(tracked.feather).toBe(mask.feather)
    expect(job.cut.clips[0]!.effects![0]!.mask!.keys).toBeUndefined()
  })

  it('uses the first key of a panned cover layer and replaces only that effect’s path in clip-local frames', async () => {
    const job = input(dir)
    const keys = [
      { frame: 0, x: 0.25, y: 38 / 96 },
      { frame: 7, x: 0.1, y: 0.2 },
    ]
    const seed: Mask = { ...mask, shape: 'rectangle', width: 0.25, height: 0.2, keys }
    job.cut.overlays = [
      {
        ...clip,
        source,
        id: 'layer',
        start: 30,
        lane: 2,
        fit: 'cover',
        panX: -0.75,
        effects: [...clip.effects!, { type: 'mosaic', amount: 0.5, mask: seed }],
      },
    ]
    const result = await trackMask(job, 'layer', 1)
    const cut = cutSchema.parse(result.cut)
    const effects = cut.overlays![0]!.effects!
    expect(cut.clips).toEqual(job.cut.clips)
    expect(effects[0]).toEqual(clip.effects![0])
    const tracked = effects[1]!.mask!
    expect(maskAt(tracked, 0)).toMatchObject({ x: 0.25, y: 38 / 96 })
    expect(tracked.keys!.at(-1)!.frame).toBe(7)
    expect(Math.abs(maskAt(tracked, 7).x - 80 / 96)).toBeLessThan(0.02)
    expect(Math.abs(maskAt(tracked, 7).y - 66 / 96)).toBeLessThan(0.02)
    expect(result.points[0]).toMatchObject({ item: 'layer', frame: 30 })
    expect(seed.keys!.at(-1)!.x).toBe(0.1)
  })

  it.each(['flat', 'lost'])('keeps the previous keys when the target is %s instead of inventing a path', async (condition) => {
    const job = input(dir)
    const seed = { ...mask, ...(condition === 'flat' && { x: 0.8, y: 0.65 }), keys: [{ frame: 4, x: 0.2, y: 0.3 }] }
    job.cut.clips = [{ ...clip, frames: 14, effects: [{ type: 'mask', mask: seed }] }]
    const result = await trackMask(job, 'shot', 0)
    expect(result.cut).toBeUndefined()
    expect(result.notices.join('')).toMatch(/跟踪|对比度/)
    expect(seed.keys).toEqual([{ frame: 4, x: 0.2, y: 0.3 }])
  })
})
