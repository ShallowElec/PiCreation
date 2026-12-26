import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import { requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { FilmMedia, timeline } from './filmMedia.ts'
import type { FilmSpec } from './filmModels.ts'

const ffmpeg = process.env.PICREATION_FFMPEG
const paint = { kind: 'videoEdit', mode: 'paint', conform: true, strength: 0.85, feather: 5, grow: 2, invert: false } as const

it('adapts only by request, preserving every requested time position including the partial final frame', () => {
  expect(() => timeline(1920, 1080, 5)).toThrow('适配')
  expect(() => timeline(1280, 704, 5)).toThrow('适配')
  expect(timeline(1920, 1080, 5, true)).toMatchObject({ width: 1920, height: 1088, y: 4, frames: 124, count: 120 })
  expect(timeline(101, 69, 1 / 30, true)).toMatchObject({ width: 128, height: 96, count: 1, frames: 5, x: 13, y: 13 })
  expect(timeline(640, 384, 73 / 24 + 0.0000004, true).frames).toBe(73)
  expect(timeline(640, 384, 73 / 24 + 0.001, true)).toMatchObject({ frames: 90, count: 74 })
  expect(timeline(640, 384, 651 / 24).frames).toBe(651)
  expect(() => timeline(640, 384, 652 / 24, true)).toThrow('27.125')
})

async function fixture(signal: AbortSignal) {
  const process = localProcesses(() => {})
  const r = await requestFor({ model: 'tela', kind: 'video', width: 102, height: 76, duration: 1, fps: 24 })
  onTestFinished(async () => {
    await process.close()
    await rm(r.dir, { recursive: true, force: true })
  })
  const dir = r.dir
  const path = (name: string) => join(dir, name)
  const work = path('work')
  await mkdir(work)
  async function run(...args: string[]) {
    const result = await process.run({ command: ffmpeg!, name: 'FFmpeg', args: ['-nostdin', '-v', 'error', ...args], signal })
    if (result.code !== 0) throw new Error(`Fixture: ${result.tail.join(' ')}`)
  }
  const media = new FilmMedia({ process }, ffmpeg!, signal)
  const source = path('source.mp4')
  const clip = ['-f', 'lavfi', '-i', 'testsrc2=102x76:r=30:d=1']
  await run(...clip, '-f', 'lavfi', '-i', 'anoisesrc=seed=93:r=44100:d=1', '-c:v', 'mpeg4', '-c:a', 'aac', source)
  return { media, r, run, dir, path, work, source, clip }
}

it.skipIf(!ffmpeg)(
  'passes a moving matte through the same 30→24 fps padding and restores the original audio packets and full duration',
  async ({ signal }) => {
    const { media, r, run, path, work, source, dir } = await fixture(signal)
    const mask = path('matte.mp4')
    await run('-f', 'lavfi', '-i', 'testsrc2=102x76:r=30:d=1', '-vf', 'hue=s=0', '-c:v', 'mpeg4', mask)
    r.media = [source, mask]
    const footage = await media.inspect(r, paint)
    const [padded, matte] = await media.prepare(work, footage)
    expect(footage.grid).toMatchObject({ frames: 39, width: 128, height: 96 })
    const extract = async (file: string, frame: number) => {
      const bytes = path(`frame-${frame}`)
      await run('-i', file, '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', bytes)
      return readFile(bytes)
    }
    const last = await extract(matte!, 38)
    expect(last.length).toBe(128 * 96)
    expect(last.equals(await extract(matte!, 23))).toBe(true)
    expect(last.equals(await extract(matte!, 0))).toBe(false)
    const edited = path('edited.mp4')
    await run('-i', padded!, '-an', '-vf', 'negate', '-c:v', 'mpeg4', edited)
    const out = await media.finish(dir, edited, footage, paint)
    expect(out).toMatchObject({ width: r.width, height: r.height, duration: 1, fps: 30 })
    const aac = async (file: string) => {
      await run('-i', file, '-c:a', 'copy', '-vn', '-f', 'adts', file + '.aac')
      return readFile(file + '.aac')
    }
    expect((await aac(out.file)).equals(await aac(source))).toBe(true)
  },
  15_000,
)

it.skipIf(!ffmpeg)(
  'copies the original dub video stream and splices only the specified PCM samples at the original sample rate',
  async ({ signal }) => {
    const { media, r, run, path, source, dir } = await fixture(signal)
    const dub: FilmSpec = { ...paint, mode: 'dub', lock: [0.12345, 0.78912] }
    r.media = [source]
    const footage = await media.inspect(r, dub)
    const sound = path('generated.wav')
    await run('-f', 'lavfi', '-i', 'anullsrc=r=32000:cl=stereo:d=1.625', '-c:a', 'pcm_s16le', sound)
    const out = await media.finish(dir, sound, footage, dub)
    const demux = async (file: string, video: boolean) => {
      const args = video ? ['-an', '-c:v', 'copy', '-f', 'm4v'] : ['-vn', '-f', 's16le']
      const dest = file + (video ? '.m4v' : '.pcm')
      await run('-i', file, ...args, dest)
      return readFile(dest)
    }
    expect((await demux(out.file, true)).equals(await demux(source, true))).toBe(true)
    const before = await demux(source, false),
      after = await demux(out.file, false)
    const [lo, hi] = dub.lock!.map((s) => Math.round(s * 44100) * 2)
    expect(after.byteLength).toBe(88200)
    expect(after.subarray(lo, hi).equals(before.subarray(lo, hi))).toBe(true)
    expect(after.subarray(0, lo).some(Boolean)).toBe(false)
    expect(after.subarray(hi).some(Boolean)).toBe(false)
  },
  15_000,
)

it.skipIf(!ffmpeg)(
  'rejects time mismatches and silent locks, pads a still pin, and catches a truncated render',
  async ({ signal }) => {
    const { media, r, run, path, source, clip, dir, work } = await fixture(signal)
    const pin = path('pin.png'),
      short = path('short.mp4')
    await run(...clip, '-frames:v', '1', '-update', '1', pin)
    await run(...clip, '-frames:v', '29', '-c:v', 'mpeg4', short)
    await expect(media.inspect({ ...r, media: [source, short] }, paint)).rejects.toThrow('时间轴')
    await expect(media.inspect({ ...r, duration: 29 / 30, media: [short] }, { ...paint, mode: 'dub', lock: [0.01, 0.2] })).rejects.toThrow(
      '无声',
    )
    const remake: FilmSpec = { kind: 'remake', frames: [23], conform: true }
    const footage = await media.inspect({ ...r, media: [source, pin] }, remake)
    const [, frame] = await media.prepare(work, footage)
    const bytes = await readFile(frame!)
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([128, 96])
    await expect(media.finish(dir, short, footage, remake)).rejects.toThrow('未保存')
  },
  15_000,
)
