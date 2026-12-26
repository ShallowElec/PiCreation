import { readFile } from 'node:fs/promises'
import type { EditStepRunner, Made, PluginContext, RunSpec, StepCall, StepRunContext, TaskRequest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { activate } from './index.ts'

/** A video as the stand-in ffprobe below describes it. */
interface Video {
  width: number
  height: number
  fps: number
  duration: number
  audio?: boolean
}

const INPUT = '/project/assets/in.mp4'
const SOURCE: Video = { width: 1280, height: 720, fps: 25, duration: 4, audio: true }

/**
 * The plugin with its steps, on a stand-in for FFmpeg through `context.process`: ffprobe describes the files in
 * `videos`, and ffmpeg writes nothing but records its arguments, and a join's output, as long as the two parts it joins.
 * ffmpeg has `encoders`, and with the first of them it fails, saying `error`, when that is given.
 */
function plugin({ encoders = ['libx264'], error }: { encoders?: string[]; error?: string } = {}) {
  const runners = new Map<string, EditStepRunner>()
  const videos = new Map<string, Video>([[INPUT, SOURCE]])
  const ran: string[][] = []
  const run = async ({ command, args, onLine }: RunSpec) => {
    if (command.endsWith('ffprobe')) {
      const v = videos.get(args.at(-1) ?? '')
      if (!v) return { code: 1, tail: ['No such file or directory'] }
      const streams = [{ codec_type: 'video', codec_name: 'h264', width: v.width, height: v.height, avg_frame_rate: `${v.fps}/1` }]
      if (v.audio) streams.push({ codec_type: 'audio', codec_name: 'aac' } as (typeof streams)[number])
      onLine?.('stdout', JSON.stringify({ streams, format: { duration: String(v.duration) } }))
    } else if (args.includes('-encoders')) {
      for (const line of [' ------', ...encoders.map((name) => ` V....D ${name}  a picture`), ' A....D aac  AAC']) onLine?.('stdout', line)
    } else {
      ran.push(args)
      if (error && args.includes(encoders[0]!)) {
        onLine?.('stderr', error)
        return { code: 187, tail: [error, 'Conversion failed!'] }
      }
      const inputs = args.flatMap((a, i) => (args[i - 1] === '-i' ? [videos.get(a)] : []))
      const [first, second] = inputs
      if (args.join(' ').includes('concat') && first && second)
        videos.set(args.at(-1) ?? '', { ...first, duration: first.duration + second.duration })
      else if (first) videos.set(args.at(-1) ?? '', first)
    }
    return { code: 0, tail: [] }
  }
  activate({
    components: { need: async () => '/usr/bin/ffmpeg' },
    process: { run },
    editSteps: { register: (id: string, r: EditStepRunner) => runners.set(id, r) },
  } as unknown as PluginContext)
  const runner = (id: string) => {
    const r = runners.get(id)
    if (!r) throw new Error(`no step ${id}`)
    return r
  }
  return { runner, videos, ran }
}

const call = (settings: Record<string, unknown>): StepCall => ({
  settings,
  input: { path: INPUT, kind: 'video', ...SOURCE },
  description: '',
  assets: {},
})

/** A run's context whose engine answers each task with `answer`, a file described to ffprobe as `video`. */
function context(videos: Map<string, Video>, answer: { kind: 'video' | 'audio'; video?: Video }) {
  const asked: [string, TaskRequest][] = []
  const ctx = {
    dir: '/run',
    signal: new AbortController().signal,
    progress: () => undefined,
    engine: async (task: string, r: TaskRequest): Promise<Made> => {
      asked.push([task, r])
      const file = `/run/engine/answer-${asked.length}.${answer.kind === 'video' ? 'mp4' : 'wav'}`
      if (answer.video) videos.set(file, answer.video)
      const output =
        answer.kind === 'audio'
          ? { kind: 'audio' as const, file, mime: 'audio/wav', duration: 2 }
          : { kind: 'video' as const, file, mime: 'video/mp4', ...answer.video!, fps: answer.video!.fps }
      return { outputs: [output] }
    },
  } as unknown as StepRunContext
  return { ctx, asked }
}

describe('修剪', () => {
  it.each([
    ['the chosen range', { start: 2, end: 3.5 }, 1.5],
    ['all of the video when nothing is chosen', null, 4],
    ['only up to the video’s end when the range runs past it', { start: 3, end: 12 }, 1],
  ])('plan makes a video as long as %s, without an engine', async (_, range, duration) => {
    expect(await plugin().runner('trim').plan(call({ range }))).toEqual({ output: { width: 1280, height: 720, duration }, calls: [] })
  })

  it.each([
    ['a range shorter than 0.1 s', { start: 2, end: 2.05 }],
    ['a range that starts past the video’s end', { start: 11, end: 12 }],
  ])('plan blocks %s', async (_, range) => {
    expect((await plugin().runner('trim').plan(call({ range }))).blocker).toBe('修剪范围太短')
  })

  /** The encoders a trim tried, one after the other, on a Mac whose ffmpeg fails with Apple's encoder and says `error`. */
  async function tried(error: string, others: string[], cancelled = false) {
    const { runner, videos, ran } = plugin({ encoders: ['h264_videotoolbox', ...others], error })
    const { ctx } = context(videos, { kind: 'video' })
    const run = runner('trim').run(call({ range: { start: 1, end: 2 } }), cancelled ? { ...ctx, signal: AbortSignal.abort() } : ctx)
    const made = await run.then(
      ({ outputs }) => outputs[0]?.path,
      (failure: Error) => failure.message,
    )
    return { made, encoders: ran.flatMap((args) => args.filter((_, i) => args[i - 1] === '-c:v')) }
  }
  const REFUSED = '[h264_videotoolbox @ 0x80b024000] Cannot create compression session: -12902'

  it('goes on with the next encoder when Apple’s refuses the video', async () => {
    const { made, encoders } = await tried(REFUSED, ['libsvtav1', 'libvpx-vp9'])
    expect(encoders).toEqual(['h264_videotoolbox', 'libsvtav1'])
    expect(made).toBe('/run/trimmed.mp4')
  })

  it.each<[string, string, string[], boolean?]>([
    ['another failure than the encoder’s', '[out#0/mp4 @ 0x80ac] Error writing trailer: No space left on device', ['libsvtav1']],
    ['a cancel', REFUSED, ['libsvtav1'], true],
    ['a refusal with no other encoder to go on with', REFUSED, []],
  ])('fails at once after %s', async (_, error, others, cancelled) => {
    const { made, encoders } = await tried(error, others, cancelled)
    expect(encoders).toEqual(['h264_videotoolbox'])
    expect(made).toContain('ffmpeg 出错')
  })
})

const sound = { prompt: '海浪', keep: true }
const voice = { text: '你好', keep: true }

/** What the plugin's manifest says each step needs of the backends. */
async function needs(): Promise<Map<string, string[]>> {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8')) as {
    contributes: { editSteps: { id: string; needs: string[] }[] }
  }
  return new Map(manifest.contributes.editSteps.map((s) => [s.id, s.needs]))
}

describe('the steps on an engine', () => {
  it.each([
    ['补帧', 'interpolate', { multiplier: 2 }, 'video-interpolate', { width: 1280, height: 720, duration: 4 }],
    ['视频放大', 'upscale', { factor: 4 }, 'video-upscale', { width: 5120, height: 2880, duration: 4 }],
    ['延长', 'extend', { prompt: '', seconds: 5 }, 'video-extend', { width: 1280, height: 720, duration: 5 }],
    ['音效', 'soundtrack', sound, 'video-to-audio', { width: 1280, height: 720, duration: 4 }],
    ['配音', 'voiceover', voice, 'text-to-speech', { width: 1280, height: 720, duration: 4 }],
  ])('%s plans its one engine call at the size and length the backends price', async (_, step, settings, task, size) => {
    const plan = await plugin().runner(step).plan(call(settings))
    expect(plan.calls).toEqual([{ task, ...size }])
    expect(plan.blocker).toBeUndefined()
  })

  // The add menu dims a step whose `needs` no ready backend offers; one that needs less is offered where it cannot run.
  it.each([
    ['补帧', 'interpolate', { multiplier: 2 }],
    ['视频放大', 'upscale', { factor: 2 }],
    ['延长', 'extend', { prompt: '', seconds: 5 }],
    ['音效', 'soundtrack', sound],
    ['配音', 'voiceover', voice],
    ['提取人声', 'isolate-speech', { model: '' }],
    ['修复音频', 'restore-audio', { model: '' }],
    ['自动字幕', 'caption', { model: '', language: 'auto' }],
  ])('%s needs the task it plans', async (_, step, settings) => {
    const plan = await plugin().runner(step).plan(call(settings))
    expect((await needs()).get(step)).toEqual(plan.calls.map((c) => c.task))
  })

  it.each([
    ['upscale', { factor: 4 }],
    ['soundtrack', { ...sound, keep: false }],
    ['voiceover', voice],
  ] as const)('%s keeps version 1 settings and leaves model selection to the app', async (step, settings) => {
    const { runner, videos } = plugin()
    const r = runner(step)
    const migrated = r.migrate!(settings, 1)
    expect(migrated).toEqual({ ...settings, model: '' })
    const { ctx, asked } = context(videos, step === 'upscale' ? { kind: 'video', video: SOURCE } : { kind: 'audio' })
    const plan = await r.plan(call(migrated))
    await r.run(call(migrated), ctx)
    expect(plan.calls[0]).not.toHaveProperty('model')
    expect(asked[0]![1]).not.toHaveProperty('model')
  })

  it.each([
    ['upscale', 'video-upscale', { factor: 2 }, 'realcugan', { media: [INPUT], params: { factor: 2 }, width: 2560, height: 1440 }],
    ['upscale', 'video-upscale', { factor: 4 }, 'realesrgan', { media: [INPUT], params: { factor: 4 }, width: 5120, height: 2880 }],
    ['soundtrack', 'video-to-audio', sound, 'controlfoley', { media: [INPUT], prompt: sound.prompt }],
    ['voiceover', 'text-to-speech', voice, 'kokoro', { prompt: voice.text }],
    ['voiceover', 'text-to-speech', voice, 'qwen3-tts', { prompt: voice.text }],
    ['voiceover', 'text-to-speech', voice, 'kokoro:q8_0', { prompt: voice.text }],
  ] as const)('%s uses the selected model for both pricing and execution', async (step, task, settings, model, request) => {
    const { runner, videos } = plugin()
    const { ctx, asked } = context(videos, step === 'upscale' ? { kind: 'video', video: SOURCE } : { kind: 'audio' })
    const input = call({ ...settings, model })
    const plan = await runner(step).plan(input)
    await runner(step).run(input, ctx)
    expect(plan.calls).toMatchObject([{ task, model }])
    expect(asked).toMatchObject([[task, { ...request, model }]])
  })

  it.each([
    ['isolate-speech', 'dbs-tiger'],
    ['restore-audio', 'overtone'],
  ])('%s replaces the original sound without changing the length of the picture', async (step, model) => {
    const { runner, videos, ran } = plugin()
    const { ctx, asked } = context(videos, { kind: 'audio' })
    const input = call({ model })
    const { output, calls } = await runner(step).plan(input)
    const { outputs } = await runner(step).run(input, ctx)
    expect(calls).toEqual([{ task: step, model, width: 1280, height: 720, duration: 4 }])
    expect(asked).toEqual([[step, { model, media: [INPUT], width: 1280, height: 720, duration: 4 }]])
    const mux = ran.find((args) => args.at(-1) === outputs[0]?.path)!
    expect(mux.filter((_, i) => mux[i - 1] === '-i')).toEqual([INPUT, '/run/engine/answer-1.wav'])
    expect(mux.filter((_, i) => mux[i - 1] === '-map')).toEqual(['0:v:0', '1:a:0'])
    expect(mux[mux.indexOf('-t') + 1]).toBe('4')
    expect(outputs[0]).toMatchObject({ ...output, kind: 'video', duration: 4 })
  })

  it.each(['auto', 'zh', 'en'])('自动字幕 sends the video and %s language to the caption model and returns its copy', async (language) => {
    const { runner, videos } = plugin()
    const { ctx, asked } = context(videos, { kind: 'video', video: SOURCE })
    const model = language === 'auto' ? '' : 'asr'
    const input = call({ language, model })
    const { output, calls } = await runner('caption').plan(input)
    const { outputs } = await runner('caption').run(input, ctx)
    const size = { width: 1280, height: 720, duration: 4 }
    const selected = model ? { model } : {}
    expect(output).toEqual(size)
    expect(calls).toEqual([{ task: 'video-caption', ...size, ...selected }])
    expect(asked).toEqual([['video-caption', { ...size, ...selected, media: [INPUT], params: { language } }]])
    expect(outputs[0]).toMatchObject({ ...size, kind: 'video', path: '/run/engine/answer-1.mp4' })
  })

  it('配音 without a text to read is blocked before it asks an engine', async () => {
    const plan = await plugin()
      .runner('voiceover')
      .plan(call({ ...voice, text: '  ' }))
    expect(plan).toMatchObject({ blocker: '尚未填写要朗读的文字', calls: [] })
  })

  it.each([
    [
      '插帧',
      'interpolate',
      { multiplier: 2 },
      'video-interpolate',
      { kind: 'video', video: { ...SOURCE, fps: 50 } },
      { fps: 50, duration: 4 },
    ],
    [
      '视频放大',
      'upscale',
      { factor: 2 },
      'video-upscale',
      { kind: 'video', video: { ...SOURCE, width: 2560, height: 1440 } },
      { width: 2560, height: 1440, duration: 4 },
    ],
    [
      '续写, given the whole video',
      'extend',
      { prompt: '', seconds: 5 },
      'video-extend',
      { kind: 'video', video: { ...SOURCE, duration: 9 } },
      { duration: 9 },
    ],
    ['音效', 'soundtrack', sound, 'video-to-audio', { kind: 'audio' }, { width: 1280, height: 720, duration: 4 }],
    ['配音', 'voiceover', voice, 'text-to-speech', { kind: 'audio' }, { duration: 4 }],
  ] as const)('%s asks its task once and returns a video of the expected length', async (_, step, settings, task, answer, expected) => {
    const { runner, videos } = plugin()
    const { ctx, asked } = context(videos, answer)
    const { outputs } = await runner(step).run(call(settings), ctx)
    expect(asked.map(([t]) => t)).toEqual([task])
    expect(outputs).toHaveLength(1)
    expect(outputs[0]).toMatchObject({ kind: 'video', poster: '/run/poster.png', ...expected })
  })

  it('a continuation is joined after the input', async () => {
    const { runner, videos, ran } = plugin()
    const { ctx, asked } = context(videos, { kind: 'video', video: { ...SOURCE, duration: 5.04, audio: false } })
    const { outputs } = await runner('extend').run(call({ prompt: '镜头拉远', seconds: 5 }), ctx)
    expect(asked).toEqual([['video-extend', { media: [INPUT], prompt: '镜头拉远', width: 1280, height: 720, duration: 5 }]])
    const joined = ran.find((args) => args.at(-1) === '/run/extended.mp4') ?? []
    expect(joined.filter((_, i) => joined[i - 1] === '-i')).toEqual([INPUT, '/run/engine/answer-1.mp4'])
    expect(outputs[0]).toMatchObject({ path: '/run/extended.mp4', duration: 9.04 })
  })
})
