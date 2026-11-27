/**
 * The video steps. 剪切 keeps the part of a video between two times, cut to the frame with the app's FFmpeg. 插帧,
 * 视频放大, 续写, 配乐 and 配音 each ask the backends for one engine task, then use FFmpeg to read what came back, to join
 * a continuation to the video it continues and to put a new sound on the video.
 */
import { join } from 'node:path'
import type {
  EditStepRunner,
  EngineCall,
  Made,
  PluginContext,
  StepCall,
  StepMade,
  StepRunContext,
  TaskRequest,
} from '@picreation/plugin-api'
import { cutArgs, encode, encoders, ffmpegOf, joinArgs, muxArgs, poster, probe, type Clip, type Ffmpeg } from './ffmpeg.ts'

type Context = Pick<PluginContext, 'components' | 'process'>

/** Seconds into the video; null keeps all of it. */
type Range = { start: number; end: number } | null

/** Shorter than this, a cut is no more than a frame or two, which is a slip of the handle rather than what is wanted. */
const SHORTEST = 0.1

/**
 * How much longer than the seconds asked for an engine's video may be and still be only the continuation: engines make
 * a whole number of frames, or round to their own lengths, so a 5 s continuation can come back a little over 5 s.
 */
const CONTINUATION_SLACK = 0.5

/** The part of a video `length` seconds long that `range` keeps, within the video. */
function kept(range: Range, length: number): { start: number; end: number } {
  const end = Math.min(range?.end ?? length, length)
  return { start: Math.min(range?.start ?? 0, end), end }
}

const rangeOf = (call: StepCall) => call.settings['range'] as Range

/** The video a run made, as the step's output: what the probe of its file says, and a poster of its first frame. */
async function made(f: Ffmpeg, file: string, ctx: StepRunContext): Promise<StepMade> {
  const { width, height, duration, fps } = await probe(f, file, ctx.signal)
  const cover = join(ctx.dir, 'poster.png')
  await poster(f, file, cover, ctx.signal)
  return { outputs: [{ path: file, kind: 'video', width, height, duration, ...(fps ? { fps } : {}), poster: cover }] }
}

/**
 * The first video an engine gave, or for `sound` the first file that can hold sound: a sound file, or a video with its
 * sound, as some video-to-audio models answer. An engine that gave none failed.
 */
function fileOf(m: Made, kind: 'video' | 'sound'): string {
  const file = m.outputs.find((o) => (kind === 'video' ? o.kind === 'video' : o.kind !== 'image'))?.file
  if (!file) throw new Error(kind === 'video' ? '后端没有给出视频' : '后端没有给出声音')
  return file
}

function trim(context: Context): EditStepRunner {
  return {
    plan(call) {
      const { width, height, duration } = call.input
      const { start, end } = kept(rangeOf(call), duration ?? Number.POSITIVE_INFINITY)
      const length = end - start
      if (length < SHORTEST) return { blocker: '剪切范围太短', output: { width, height }, calls: [] }
      return { output: { width, height, ...(Number.isFinite(length) ? { duration: length } : {}) }, calls: [] }
    },
    async run(call, ctx) {
      const f = await ffmpegOf(context)
      const input = call.input.path
      const source = await probe(f, input, ctx.signal)
      const { start, end } = kept(rangeOf(call), source.duration)
      if (end - start < SHORTEST) throw new Error('剪切范围太短')
      const file = join(ctx.dir, 'trimmed.mp4')
      const args = cutArgs({
        input,
        output: file,
        start,
        end,
        ...(source.audio ? { audio: source.audio } : {}),
        encoders: await encoders(f, ctx.signal),
      })
      await encode(f, args, { duration: end - start, signal: ctx.signal, progress: (fraction) => ctx.progress({ fraction }) })
      return made(f, file, ctx)
    },
  }
}

/** The input's length, for an engine call; left out while it is not known. */
const lengthOf = (call: StepCall) => (call.input.duration === undefined ? {} : { duration: call.input.duration })

/** A step that is one engine task on the video, whose answer is the step's output as it is. */
function task(
  context: Context,
  name: string,
  ask: (call: StepCall) => { width: number; height: number; params: Record<string, number> },
): EditStepRunner {
  const callOf = (call: StepCall): EngineCall => {
    const { width, height } = ask(call)
    return { task: name, width, height, ...lengthOf(call) }
  }
  return {
    plan(call) {
      const { width, height, duration } = callOf(call)
      return { output: { width, height, ...(duration === undefined ? {} : { duration }) }, calls: [callOf(call)] }
    },
    async run(call, ctx) {
      const f = await ffmpegOf(context)
      const { width, height, params } = ask(call)
      const answer = await ctx.engine(name, { media: [call.input.path], params, width, height, ...lengthOf(call) })
      return made(f, fileOf(answer, 'video'), ctx)
    },
  }
}

const numberOf = (call: StepCall, key: string) => call.settings[key] as number

const interpolate = (context: Context) =>
  task(context, 'video-interpolate', (call) => ({
    width: call.input.width,
    height: call.input.height,
    params: { multiplier: numberOf(call, 'multiplier') },
  }))

const upscale = (context: Context) =>
  task(context, 'video-upscale', (call) => {
    const factor = numberOf(call, 'factor')
    return { width: call.input.width * factor, height: call.input.height * factor, params: { factor } }
  })

function extend(context: Context): EditStepRunner {
  const callOf = (call: StepCall): EngineCall => ({
    task: 'video-extend',
    width: call.input.width,
    height: call.input.height,
    duration: numberOf(call, 'seconds'),
  })
  return {
    plan(call) {
      const { width, height, duration } = call.input
      const more = numberOf(call, 'seconds')
      return { output: { width, height, ...(duration === undefined ? {} : { duration: duration + more }) }, calls: [callOf(call)] }
    },
    async run(call, ctx) {
      const f = await ffmpegOf(context)
      const { width, height, duration: seconds } = callOf(call)
      const prompt = call.settings['prompt'] as string
      const answer = await ctx.engine('video-extend', { media: [call.input.path], prompt, width, height, duration: seconds })
      const file = fileOf(answer, 'video')
      const continuation: Clip = { path: file, ...(await probe(f, file, ctx.signal)) }
      // Some engines give the whole video, continued; others only the part they added, which goes after the input.
      if (continuation.duration > (seconds ?? 0) + CONTINUATION_SLACK) return made(f, file, ctx)
      const input: Clip = { path: call.input.path, ...(await probe(f, call.input.path, ctx.signal)) }
      const output = join(ctx.dir, 'extended.mp4')
      const args = joinArgs({ input, continuation, output, encoders: await encoders(f, ctx.signal) })
      const length = input.duration + continuation.duration
      await encode(f, args, { duration: length, signal: ctx.signal, progress: (fraction) => ctx.progress({ fraction }) })
      return made(f, output, ctx)
    },
  }
}

/**
 * A step that puts on the video the sound one engine task makes, mixed over the video's own with 保留原声 on, else in its
 * place. `blocker` says why a call cannot run yet, before any engine is asked.
 */
function sounding(
  context: Context,
  name: 'video-to-audio' | 'text-to-speech',
  file: string,
  ask: (call: StepCall) => TaskRequest,
  blocker: (call: StepCall) => string | undefined = () => undefined,
): EditStepRunner {
  return {
    plan(call) {
      const { width, height, duration } = call.input
      const output = { width, height, ...(duration === undefined ? {} : { duration }) }
      const why = blocker(call)
      if (why) return { blocker: why, output, calls: [] }
      return { output, calls: [{ task: name, width, height, ...lengthOf(call) }] }
    },
    async run(call, ctx) {
      const f = await ffmpegOf(context)
      const answer = await ctx.engine(name, ask(call))
      const video: Clip = { path: call.input.path, ...(await probe(f, call.input.path, ctx.signal)) }
      const output = join(ctx.dir, file)
      const keep = call.settings['keep'] as boolean
      const args = muxArgs({ video, sound: fileOf(answer, 'sound'), keep, output, encoders: await encoders(f, ctx.signal) })
      await encode(f, args, { duration: video.duration, signal: ctx.signal, progress: (fraction) => ctx.progress({ fraction }) })
      return made(f, output, ctx)
    },
  }
}

/** 配乐: sound made for the picture, as a description says. */
const soundtrack = (context: Context) =>
  sounding(context, 'video-to-audio', 'scored.mp4', (call) => ({
    media: [call.input.path],
    prompt: call.settings['prompt'] as string,
    width: call.input.width,
    height: call.input.height,
    ...lengthOf(call),
  }))

/** 配音: a voice reading a text. */
function voiceover(context: Context): EditStepRunner {
  const textOf = (call: StepCall) => (call.settings['text'] as string).trim()
  return sounding(
    context,
    'text-to-speech',
    'voiced.mp4',
    (call) => ({ prompt: textOf(call) }),
    (call) => (textOf(call) ? undefined : '尚未填写要朗读的文字'),
  )
}

export function activate(context: PluginContext): void {
  context.editSteps.register('trim', trim(context))
  context.editSteps.register('interpolate', interpolate(context))
  context.editSteps.register('upscale', upscale(context))
  context.editSteps.register('extend', extend(context))
  context.editSteps.register('soundtrack', soundtrack(context))
  context.editSteps.register('voiceover', voiceover(context))
}
