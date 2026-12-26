import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { GenerateRequest, PluginContext, Progress, RunSpec, StudioTool } from '@picreation/plugin-api'
import { png, requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { generateVideo, runVideo, videoChoices, videoProblem } from './video.ts'

async function clip(input: Partial<GenerateRequest>) {
  const request = await requestFor({ kind: 'video', model: 'h3', width: 832, height: 480, fps: 24, duration: 5, ...input })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  return request
}

it('keeps reference and keyframe sockets separate and requires CLI support for the directors', () => {
  const features = { direct: true, reference: true, audio: true, video: true }
  const [legacy] = videoChoices(new Set(['h3-ref']), { ...features, reference: false })
  expect(legacy?.creative).toEqual({ motion: { mode: 'prompt' } })
  const [base, ref] = videoChoices(new Set(['h3', 'h3-ref']), features)
  expect(base?.creative).toEqual({ motion: { mode: 'prompt' }, studio: { kind: 'direct', maxInputs: 12 } })
  expect(ref?.creative).toEqual({ motion: { mode: 'prompt' }, studio: { kind: 'reference', maxInputs: 9 } })
  expect(base?.capabilities).toContain('last-frame')
  expect(base?.capabilities).not.toContain('references')
  expect(ref?.capabilities).toContain('references')
  expect(ref?.capabilities).not.toContain('image-to-video')
  expect(ref?.imageInputs?.maxReferences).toBe(9)
})

it.each([
  { prompt: '  ' },
  { task: 'video-extend' },
  { height: 720 },
  { width: 4128 },
  { duration: 346 / 24 },
  { duration: 0 },
  { fps: 30 },
  { lastFrame: 'last.png' },
  { references: ['reference.png'] },
  { model: 'h3-ref' },
  { model: 'h3-ref', references: ['sound.wav'] },
  { model: 'h3-ref', references: Array<string>(10).fill('reference.png') },
  { model: 'h3-ref', references: ['reference.png'], firstFrame: 'first.png' },
  { model: 'h3-ref', media: ['reference.webm'], references: ['reference.png'] },
])('blocks incompatible H3 settings before generation: %j', async (input) => {
  expect(videoProblem(await clip(input))).toBeTruthy()
})

it.each([
  { mode: 't2va', input: {}, duration: 5, frames: 124, images: [] },
  { mode: 'fl2va', input: { firstFrame: 'a b.jpg' }, duration: 8, frames: 192, images: ['a b.jpg'] },
  { mode: 'fl2va', input: { firstFrame: 'a.webp', lastFrame: 'b.png' }, duration: 14, frames: 345, images: ['a.webp', 'b.png'] },
  { mode: 'ref2va', input: { model: 'h3-ref', references: ['b.png', 'a.jpg'] }, duration: 2, frames: 56, images: ['b.png', 'a.jpg'] },
])('sends $mode inputs in order and rounds $duration s up to $frames frames', async ({ mode, input, duration, frames, images }) => {
  const prompt = '日落。0–1s: the boat moves to the right.'
  const request = await clip({ ...input, duration, seed: null, prompt })
  expect(videoProblem(request)).toBeUndefined()
  const command = 'h3-ncnn-vulkan'
  let args: string[] = []
  const run = async (spec: RunSpec) => {
    if (spec.command === command) args = spec.args
    else if (spec.command.includes('ffprobe')) {
      const video = { width: 832, height: 480, avg_frame_rate: '24/1' }
      spec.onLine?.('stdout', JSON.stringify({ streams: [video], format: { duration: String(frames / 24) } }))
    }
    return { code: 0, tail: [] }
  }
  const ctx = { components: { need: async () => '/bin/ffmpeg' }, process: { run } } as unknown as PluginContext
  const job = { signal: new AbortController().signal, credentials: {}, progress: () => {}, submitted: () => {} }
  const made = await generateVideo({ ctx, request, job, command, root: '/models/ncnn', seed: 123, cpu: false })
  const value = (flag: string) => args[args.indexOf(flag) + 1]
  expect(value('-t')).toBe(mode)
  expect(value('-p')).toBe(prompt)
  expect(value('-m')).toBe(join('/models/ncnn', 'h3'))
  expect(value('-s')).toBe('832,480')
  expect(value('-f')).toBe(String(frames))
  expect(value('-r')).toBe('123')
  expect(args.filter((_, i) => args[i - 1] === '-i')).toEqual(images)
  expect(made.seed).toBe(123)
  expect(made.outputs[0]).toMatchObject({ kind: 'video', file: value('-o'), mime: 'video/webm', fps: 24, duration: frames / 24 })
})

const direct = {
  kind: 'direct' as const,
  segments: [
    { frames: 22, prompt: '向左' },
    { frames: 39, prompt: '航拍' },
  ],
}
const directInput = { prompt: '', media: ['a.png', 'b.jpg', 'c.webp'], creation: { studio: direct }, duration: 60 / 24 }
const director: StudioTool = { kind: 'direct', audio: true }
const reference: StudioTool = { kind: 'reference', video: true, audio: true }
function referenceInput(media: string[]) {
  return {
    model: 'h3-ref',
    media,
    prompt: '<Picture 1> as shown in <Video 1>, voice of <Audio 1>.',
    creation: {
      studio: {
        kind: 'reference' as const,
        seconds: 5,
        subjects: media.map((_, index) => ({ index, role: `用途 ${index + 1}` })),
        shots: [{ start: 0, end: 5, camera: '固定', action: '回头' }],
      },
    },
  }
}

it('rejects inconsistent segments, uninstalled encoders and out-of-order references before launching H3', async () => {
  expect(videoProblem(await clip(directInput), director)).toBeUndefined()
  const tooLong = Array.from({ length: 5 }, () => ({ frames: 345, prompt: '推镜' }))
  for (const change of [
    { model: 'h3-ref' },
    { firstFrame: 'a.jpg' },
    { media: ['a.png', 'b.png'] },
    { media: ['a.png', 'b.png', 'c.png', 'voice.wav'] },
    { duration: 61 / 24 },
    { creation: { studio: { ...direct, segments: [direct.segments[0]!, { frames: 38, prompt: '横移' }] } }, duration: 59 / 24 },
    { creation: { studio: { ...direct, segments: tooLong } }, media: Array<string>(6).fill('a.png'), duration: (5 * 344 + 1) / 24 },
    { creation: { studio: { ...direct, segments: [direct.segments[0]!, { frames: 39, prompt: '  ' }] } } },
  ])
    expect(videoProblem(await clip({ ...directInput, ...change }), director)).toBeTruthy()
  expect(videoProblem(await clip(referenceInput(['a.wav'])), reference)).toBeUndefined()
  expect(videoProblem(await clip(referenceInput(['a.mp4'])), { kind: 'reference' })).toContain('参考视频')
  expect(videoProblem(await clip(referenceInput(['a.mp3'])), { kind: 'reference' })).toContain('参考音频')
  for (const media of [
    ['a.mp3', 'a.webp'],
    ['clip.webm', 'a.png'],
    ['poster.gif'],
    Array<string>(10).fill('a.jpg'),
    Array<string>(4).fill('clip.webm'),
    Array<string>(4).fill('tone.mp3'),
  ]) {
    expect(videoProblem(await clip(referenceInput(media)), reference)).toBeTruthy()
  }
  const bad = referenceInput(['pic.png', 'sound.mp3'])
  const shots = [{ ...bad.creation.studio.shots[0]!, speaker: 1, dialogue: '说话' }]
  expect(videoProblem(await clip({ ...bad, creation: { studio: { ...bad.creation.studio, shots } } }), reference)).toContain('发言角色')
})

async function execution(input: Partial<GenerateRequest>, frames: number, cancel = false) {
  const request = await clip(input)
  const calls: RunSpec[] = []
  const updates: Progress[] = []
  const stop = new AbortController()
  const command = 'h3-ncnn-vulkan'
  const run = async (spec: RunSpec) => {
    calls.push(spec)
    if (spec.command === command) {
      for (const line of ['FL2VA segment 1/2', 'DiT 49/49 1.02 s', 'FL2VA segment 2/2', 'DiT 1/49 0.92 s', 'DiT 49/49 0.92 s'])
        spec.onLine?.('stderr', line)
      if (cancel) stop.abort(new Error('cancelled'))
    } else if (spec.name === 'ffprobe') {
      const video = { codec_type: 'video', codec_name: 'h264', width: 832, height: 480, avg_frame_rate: '24/1' }
      spec.onLine?.('stdout', JSON.stringify({ streams: [video, { codec_type: 'audio' }], format: { duration: String(frames / 24) } }))
    } else if (spec.name === 'FFmpeg') await writeFile(spec.args.at(-1)!, 'temporary')
    return { code: 0, tail: [] }
  }
  const ctx = { components: { need: async () => '/bin/ffmpeg' }, process: { run } } as unknown as PluginContext
  const job = { signal: stop.signal, credentials: {}, progress: (p: Progress) => updates.push(p), submitted: () => {} }
  return { calls, updates, e: { request, job, ctx, command, root: request.dir, cpu: false, seed: 42 } }
}

it('runs one joined FL2VA request with the shared audio, per-pair prompts, monotone progress and no duplicate boundary', async () => {
  const { e, calls, updates } = await execution(
    { ...directInput, creation: { studio: { ...direct, audio: true } }, media: [...directInput.media, 'tone.mp3'] },
    60,
  )
  expect(videoProblem(e.request, { kind: 'direct' })).toContain('关键帧音频')
  expect(videoProblem(e.request, director)).toBeUndefined()
  const made = await generateVideo(e)
  const native = calls.filter((s) => s.command === e.command)
  expect(native).toHaveLength(1)
  const { args, env } = native[0]!
  const values = (flag: string) => args.filter((_, i) => args[i - 1] === flag)
  expect(values('-t')).toEqual(['fl2va'])
  expect(values('-p')).toEqual(['向左', '航拍'])
  expect(values('-f')).toEqual(['22', '39'])
  expect(values('-i')).toEqual(directInput.media)
  expect(values('--reference-audio')).toEqual([calls[0]!.args.at(-1)])
  expect(calls[0]!.args).toContain('pcm_s16le')
  expect(calls.every((s) => s.signal === e.job.signal && s.log?.skip)).toBe(true)
  expect(existsSync(env!.H3_WEIGHT_TMPDIR!)).toBe(false)
  expect(made.outputs[0]).toMatchObject({ duration: 60 / 24 })
  expect(made.note).toBeUndefined()
  const shots = updates.filter((p) => p.phase?.startsWith('生成镜头'))
  expect(shots.map((p) => p.phase)).toEqual(['生成镜头 1/2', '生成镜头 2/2', '生成镜头 2/2'])
  expect(shots[1]!.fraction).toBeGreaterThan(shots[0]!.fraction!)
})

it('keeps reference roles aligned after stripping the embedded soundtrack and cleans private conversions on cancel', async () => {
  const { e, calls } = await execution(referenceInput(['one.jpg', 'two.webp', 'cam.mp4', 'tone.wav']), 124, true)
  expect(videoProblem(e.request, reference)).toBeUndefined()
  await expect(generateVideo(e)).rejects.toThrow('cancelled')
  const command = calls.at(-1)!
  expect(command.command).toBe(e.command)
  const converted = calls.filter((s) => s.name === 'FFmpeg')
  expect(converted[0]!.args).toContain('-an')
  expect(converted[0]!.args).toContain('libvpx-vp9')
  const { args } = command
  expect(args.slice(args.indexOf('-i'), args.indexOf('-f'))).toEqual([
    '-i',
    'one.jpg',
    '-i',
    'two.webp',
    '--reference-video',
    converted[0]!.args.at(-1),
    '--reference-audio',
    converted[1]!.args.at(-1),
  ])
  expect(args[args.indexOf('-p') + 1]).toBe(e.request.prompt)
  expect(args[args.indexOf('-f') + 1]).toBe('124')
  for (const s of converted) expect(existsSync(s.args.at(-1)!)).toBe(false)
})

// With just the release CLI the native decoder reaches the tokenizer. Point the optional root at a complete
// ncnn directory to exercise the graph planner too. Neither mode downloads weights or samples a video.
const cli = process.env.PICREATION_H3_CLI
it.skipIf(!cli)(
  'passes native FL2VA and Ref2VA media preparation with real FFmpeg and the Vulkan planner',
  async ({ signal }) => {
    const processes = localProcesses(() => {})
    onTestFinished(() => processes.close())
    const request = await clip({ ...directInput, width: 128, height: 96 })
    const { dir } = request
    const images = ['one.png', 'two.png', 'three.png'].map((name) => join(dir, name))
    for (const path of images) await writeFile(path, png(128, 96))
    const video = join(dir, 'small.mp4')
    const audio = join(dir, 'mono.wav')
    const args = [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=128x96:rate=25:duration=0.8',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=16000:cl=mono:d=0.8',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      video,
      '-map',
      '1:a',
      audio,
    ]
    expect((await processes.run({ name: 'FFmpeg', command: 'ffmpeg', args, signal, log: { skip: true } })).code).toBe(0)
    const root = process.env.PICREATION_H3_MODEL_ROOT
    const runs: string[] = []
    const run = async (s: RunSpec) => {
      if (s.command !== cli) return processes.run({ ...s, signal })
      expect(s.args[0]).toBe('--estimate-memory')
      return processes.run({
        ...s,
        signal,
        onLine(stream, line) {
          if (/^(?:canvas |FL2VA |workflow = |cannot open .*vocab\.txt)/.test(line)) runs.push(line)
          s.onLine?.(stream, line)
        },
      })
    }
    const ctx = { components: { need: async () => 'ffmpeg' }, process: { run } } as unknown as PluginContext
    for (const input of [
      { ...directInput, creation: { studio: { ...direct, audio: true as const } }, media: [...images, audio] },
      { ...referenceInput([images[0]!, video, audio]), duration: 5 },
    ]) {
      const r = { ...request, ...input }
      expect(videoProblem(r, r.model === 'h3' ? director : reference)).toBeUndefined()
      const plan = runVideo({ ctx, request: r, command: cli!, root: root ?? dir })
      const outcome = await plan.then(
        ({ frames }) => ({ frames }),
        (error: Error) => ({ error: error.message, last: runs.at(-1) }),
      )
      const missingWeights = { error: expect.stringContaining('退出'), last: expect.stringContaining('vocab.txt') }
      expect(outcome).toEqual(root ? { frames: r.model === 'h3' ? 60 : 124 } : missingWeights)
    }
    expect(runs).toContain('FL2VA 2 segments, 60 output frames at 24 fps')
    expect(runs).toContain('canvas 128x96, 22 frames at 24 fps')
    expect(runs).toContain('workflow = ref2va')
    expect(runs).toContain('canvas 128x96, 124 frames at 24 fps')
    expect(existsSync(join(dir, 'video.webm'))).toBe(false)
  },
  20000,
)
