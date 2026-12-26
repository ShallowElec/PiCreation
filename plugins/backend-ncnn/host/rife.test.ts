import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { PluginContext, ProcessService } from '@picreation/plugin-api'
import { decodePng, png, requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { interpolate, rifeProblem } from './rife.ts'
import { ffmpeg } from './run.ts'
import type { Execution } from './types.ts'

async function plan() {
  const request = await requestFor({ model: 'rife', kind: 'video', task: 'video-interpolate', width: 64, height: 64, prompt: '' })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  return request
}

it('accepts the video step plan before files are available but rejects unsupported interpolation requests', async () => {
  const r = await plan()
  expect(rifeProblem(r)).toBeUndefined()
  expect(rifeProblem({ ...r, media: ['clip.mp4'], params: { multiplier: 2 } })).toBeUndefined()
  expect(rifeProblem({ ...r, media: ['clip.mp4'], params: { multiplier: 3 } })).toContain('2 倍或 4 倍')
  expect(rifeProblem({ ...r, media: [], params: { multiplier: 4 } })).toContain('一个视频')
  expect(rifeProblem({ ...r, task: 'video-upscale' })).toContain('补帧')
})

async function execution(command: string, run: ProcessService['run'], signal: AbortSignal) {
  const r = await plan()
  const input = join(r.dir, 'source.mp4')
  const dir = join(r.dir, 'output')
  await mkdir(dir)
  const e: Execution = {
    ctx: { process: { run }, components: { need: async () => 'ffmpeg' } } as unknown as PluginContext,
    job: { signal, credentials: {}, progress: () => {}, submitted: () => {} },
    request: { ...r, dir, media: [input], params: { multiplier: 4 } },
    command,
    cpu: true,
    root: r.dir,
    seed: 0,
  }
  return { e, input }
}

it.each([
  [1, '至少需要两帧'],
  [2, '输出的视频帧不完整'],
] as const)('cleans up %i decoded frames when the input is too short or RIFE fails to save its output', async (count, reason) => {
  const run: ProcessService['run'] = async ({ command, args, onLine }) => {
    if (command === 'ffprobe') onLine?.('stdout', '{"streams":[{"codec_type":"video","avg_frame_rate":"24/1"}]}')
    if (command === 'ffmpeg') {
      for (let i = 1; i <= count; i++) await writeFile(args.at(-1)!.replace('%08d', String(i).padStart(8, '0')), png(64, 64))
    }
    return { code: 0, tail: [] }
  }
  const { e } = await execution('rife', run, new AbortController().signal)
  await expect(interpolate(e)).rejects.toThrow(reason)
  expect(await readdir(e.request.dir)).toEqual([])
})

const command = process.env['PICREATION_NCNN_RIFE']

it.skipIf(!command)('quadruples a fractional frame rate with RIFE on CPU and retains the soundtrack', async ({ signal }) => {
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const { e, input } = await execution(command!, processes.run, signal)
  // Three frames with a fractional time base and a tone, written by the same FFmpeg service as the plugin uses.
  // prettier-ignore
  await ffmpeg(e, [
    '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=6000/1001:duration=0.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.5', '-c:v', 'mpeg4', '-c:a', 'aac', input,
  ])
  const [video] = (await interpolate(e)).outputs
  if (video?.kind !== 'video' || !video.poster) throw new Error('RIFE did not return a video and poster')
  expect(video).toMatchObject({ width: 64, height: 64, mime: 'video/mp4' })
  expect(video.fps).toBeCloseTo(24000 / 1001, 5)
  expect(video.duration).toBeCloseTo(0.5005, 2)
  expect(decodePng(await readFile(video.poster))).toMatchObject({ width: 64, height: 64 })
  const entries = 'stream=codec_type,codec_name,avg_frame_rate,nb_read_frames'
  const json = await ffmpeg(e, ['-v', 'error', '-count_frames', '-show_entries', entries, '-of', 'json', video.file], true)
  const { streams } = JSON.parse(json) as { streams: { nb_read_frames: string }[] }
  expect(streams).toMatchObject([
    { codec_type: 'video', avg_frame_rate: '24000/1001', nb_read_frames: '12' },
    { codec_type: 'audio', codec_name: 'aac' },
  ])
  expect(Number(streams[1]?.nb_read_frames)).toBeGreaterThan(0)
  expect((await readdir(e.request.dir)).sort()).toEqual([basename(video.file), basename(video.poster)].sort())
})
