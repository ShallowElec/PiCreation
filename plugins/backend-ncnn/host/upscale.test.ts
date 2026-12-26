import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { PluginContext, ProcessService, RunSpec } from '@picreation/plugin-api'
import { decodePng, encodePng, png, requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { ffmpeg } from './run.ts'
import type { Execution } from './types.ts'
import { upscale, upscaleProblem } from './upscale.ts'

it('plans without files but refuses invalid inputs, unsupported factors and oversized native frames', async () => {
  const r = await requestFor({ model: 'realesrgan', task: 'upscale' })
  onTestFinished(() => rm(r.dir, { recursive: true, force: true }))
  const video = { ...r, kind: 'video' as const, task: 'video-upscale' }
  expect(upscaleProblem(r)).toBeUndefined()
  expect(upscaleProblem(video)).toBeUndefined()
  expect(upscaleProblem({ ...r, task: 'video-upscale' })).toContain('超分')
  expect(upscaleProblem({ ...r, media: [], params: { factor: 2 } })).toContain('一张图片')
  expect(upscaleProblem({ ...r, media: ['a.png', 'b.png'], params: { factor: 2 } })).toContain('一张图片')
  expect(upscaleProblem({ ...r, media: ['a.png'], params: { factor: 16 } })).toContain('1.5')
  expect(upscaleProblem({ ...video, media: ['clip.mp4'], params: { factor: 3 } })).toContain('2 倍或 4 倍')
  const large = { ...r, media: ['photo.png'], params: { factor: 2 }, width: 8192, height: 6144 }
  expect(upscaleProblem(large)).toContain('原生')
  expect(upscaleProblem({ ...large, model: 'realcugan' })).toBeUndefined()
})

const fixtures = process.env['PICREATION_MEDIA_FIXTURES']

interface Task {
  model: string
  factor: number
  cpu?: boolean
  video?: boolean
}

async function execution({ model, factor, cpu = false, video = false }: Task, run: ProcessService['run'], signal: AbortSignal) {
  const r = await requestFor({ model, kind: video ? 'video' : 'image', task: video ? 'video-upscale' : 'upscale', prompt: '' })
  onTestFinished(() => rm(r.dir, { recursive: true, force: true }))
  const input = join(r.dir, video ? 'clip.mp4' : 'source.png')
  const dir = join(r.dir, 'output')
  await mkdir(dir)
  const tool = model === 'realesrgan' ? model : join(model, 'realcugan-ncnn-vulkan-20220728-ubuntu')
  const width = Math.round((video ? 64 : 63) * factor)
  const height = 48 * factor
  const e: Execution = {
    ctx: { process: { run }, components: { need: async () => 'ffmpeg' } } as unknown as PluginContext,
    job: { signal, credentials: {}, progress: () => {}, submitted: () => {} },
    request: { ...r, dir, media: [input], params: { factor }, width, height },
    command: join(fixtures ?? r.dir, tool, `${model}-ncnn-vulkan`),
    cpu,
    root: r.dir,
    seed: 0,
  }
  return { e, input, dir, width, height }
}

it.each([
  { model: 'realcugan', factor: 3, native: 3, cpu: true },
  { model: 'realcugan', factor: 1.5, native: 2, cpu: false },
  { model: 'realesrgan', factor: 2, native: 4, cpu: false },
])('uses the real native scale of $model for a $factor× image and keeps only the requested size', async (task) => {
  const calls: RunSpec[] = []
  const run: ProcessService['run'] = async (spec) => {
    calls.push(spec)
    const { command, args } = spec
    if (command === 'ffmpeg') await writeFile(args.at(-1)!, png(width, height))
    else {
      const scale = Number(args[args.indexOf('-s') + 1])
      await writeFile(args[args.indexOf('-o') + 1]!, png(63 * scale, 48 * scale))
    }
    return { code: 0, tail: [] }
  }
  const { e, input, dir, width, height } = await execution(task, run, new AbortController().signal)
  await writeFile(input, png(63, 48))
  const [image] = (await upscale(e)).outputs
  expect(calls.every((s) => s.log?.skip && s.signal === e.job.signal)).toBe(true)
  const { args, cwd } = calls[0]!
  expect(cwd).toBe(dirname(e.command))
  expect(args[args.indexOf('-i') + 1]).toBe(input)
  expect(args[args.indexOf('-n') + 1]).toBe(task.model === 'realcugan' ? '-1' : 'realesrgan-x4plus')
  expect(args.includes('-g')).toBe(task.cpu)
  expect(Number(args[args.indexOf('-s') + 1])).toBe(task.native)
  const filters = calls.filter((s) => s.command === 'ffmpeg').map((s) => s.args[s.args.indexOf('-vf') + 1])
  const resize = expect.stringContaining(`scale=${width}:${height}`)
  expect(filters).toEqual(task.native === task.factor ? [] : [resize])
  expect(image).toMatchObject({ kind: 'image', width, height, mime: 'image/png' })
  expect(await readdir(dir)).toEqual([basename(image!.file)])
})

it('refuses Real-ESRGAN on CPU and a source larger than the declared dimensions before running NCNN', async () => {
  const { e, input } = await execution(
    { model: 'realesrgan', factor: 4 },
    async () => {
      throw new Error('unexpected launch')
    },
    new AbortController().signal,
  )
  await expect(upscale({ ...e, cpu: true })).rejects.toThrow('Vulkan')
  await writeFile(input, png(126, 96))
  await expect(upscale(e)).rejects.toThrow('目标尺寸')
})

it('removes the full-resolution intermediate when cancelled while resampling', async () => {
  const controller = new AbortController()
  const run: ProcessService['run'] = async ({ command, args }) => {
    if (command === 'ffmpeg') {
      await writeFile(args.at(-1)!, 'incomplete')
      controller.abort(new Error('cancelled'))
    } else await writeFile(args[args.indexOf('-o') + 1]!, png(252, 192))
    return { code: 0, tail: [] }
  }
  const { e, input, dir } = await execution({ model: 'realesrgan', factor: 2 }, run, controller.signal)
  await writeFile(input, png(63, 48))
  await expect(upscale(e)).rejects.toThrow('cancelled')
  expect(await readdir(dir)).toEqual([])
})

it('uses the displayed size of a rotated clip and discards all frames and partial video on encoder failure', async () => {
  let encode: string[] = []
  const run: ProcessService['run'] = async ({ command, args, onLine }) => {
    if (command === 'ffprobe') {
      const video = { codec_type: 'video', width: 48, height: 64, avg_frame_rate: '6000/1001', side_data_list: [{ rotation: 90 }] }
      onLine?.('stdout', JSON.stringify({ streams: [video] }))
    } else if (command !== 'ffmpeg') {
      await writeFile(join(args[args.indexOf('-o') + 1]!, '00000001.png'), png(256, 192))
    } else if (args.includes('-framerate')) {
      encode = args
      await writeFile(args.at(-1)!, 'incomplete')
      return { code: 1, tail: [] }
    } else {
      await writeFile(args.at(-1)!.replace('%08d', '00000001'), png(64, 48))
    }
    return { code: 0, tail: [] }
  }
  const { e, dir } = await execution({ model: 'realesrgan', factor: 2, video: true }, run, new AbortController().signal)
  await expect(upscale(e)).rejects.toThrow('FFmpeg 无法处理视频')
  expect(encode[encode.indexOf('-framerate') + 1]).toBe('6000/1001')
  expect(encode[encode.indexOf('-vf') + 1]).toContain('scale=128:96')
  expect(await readdir(dir)).toEqual([])
})

async function real(task: Task, signal: AbortSignal) {
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  return execution(task, processes.run, signal)
}

for (const task of [
  { model: 'realcugan', factor: 2, cpu: true },
  { model: 'realcugan', factor: 1.5 },
  { model: 'realesrgan', factor: 4 },
]) {
  // Starting the Vulkan pipeline for x4plus alone can exceed Vitest's five-second unit-test limit.
  it.skipIf(!fixtures)(`preserves transparency with ${task.model} at ${task.factor}×`, { timeout: 60_000 }, async ({ signal }) => {
    const { e, input, width, height } = await real(task, signal)
    const pixels = new Uint8Array(63 * 48 * 4).fill(200)
    for (let i = 3; i < pixels.length / 2; i += 4) pixels[i] = 0
    await writeFile(input, encodePng(pixels, 63, 48))
    const [image] = (await upscale(e)).outputs
    const decoded = decodePng(await readFile(image!.file))
    expect(decoded).toMatchObject({ width, height })
    expect(decoded.rgba[3]).toBe(0)
    expect(Math.abs(decoded.rgba.at(-1)! - 200)).toBeLessThan(3)
  })
}

for (const task of [
  { model: 'realesrgan', factor: 2 },
  { model: 'realcugan', factor: 4 },
]) {
  it.skipIf(!fixtures)(
    `upscales with ${task.model} at ${task.factor}× without changing cadence or losing audio`,
    { timeout: 60_000 },
    async ({ signal }) => {
      const { e, input, width, height } = await real({ ...task, video: true }, signal)
      // prettier-ignore
      await ffmpeg(e, [
      '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=6000/1001:duration=0.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.5', '-c:v', 'mpeg4', '-c:a', 'aac', input,
    ])
      const [video] = (await upscale(e)).outputs
      if (video?.kind !== 'video' || !video.poster) throw new Error('No video and poster')
      expect(video).toMatchObject({ width, height, mime: 'video/mp4' })
      expect(video.duration).toBeCloseTo(0.5005, 2)
      expect(video.fps).toBeCloseTo(6000 / 1001, 5)
      expect(decodePng(await readFile(video.poster))).toMatchObject({ width, height })
      const entries = 'stream=codec_type,codec_name,nb_read_frames'
      const result = await ffmpeg(e, ['-v', 'error', '-count_frames', '-show_entries', entries, '-of', 'json', video.file], true)
      const { streams } = JSON.parse(result) as { streams: { nb_read_frames: string }[] }
      expect(streams).toMatchObject([
        { codec_type: 'video', nb_read_frames: '3' },
        { codec_type: 'audio', codec_name: 'aac' },
      ])
      expect(Number(streams[1]?.nb_read_frames)).toBeGreaterThan(0)
    },
  )
}
