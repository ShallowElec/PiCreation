/**
 * The video steps. 剪切 keeps the part of a video between two times, cut to the frame with the app's FFmpeg.
 */
import { join } from 'node:path'
import type { EditStepRunner, PluginContext, StepCall } from '@picreation/plugin-api'
import { cutArgs, encode, encoders, ffmpegOf, poster, probe } from './ffmpeg.ts'

/** Seconds into the video; null keeps all of it. */
type Range = { start: number; end: number } | null

/** Shorter than this, a cut is no more than a frame or two, which is a slip of the handle rather than what is wanted. */
const SHORTEST = 0.1

/** The part of a video `length` seconds long that `range` keeps, within the video. */
function kept(range: Range, length: number): { start: number; end: number } {
  const end = Math.min(range?.end ?? length, length)
  return { start: Math.min(range?.start ?? 0, end), end }
}

const rangeOf = (call: StepCall) => call.settings['range'] as Range

function trim(context: Pick<PluginContext, 'components' | 'process'>): EditStepRunner {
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
      const made = await probe(f, file, ctx.signal)
      const cover = join(ctx.dir, 'poster.png')
      await poster(f, file, cover, ctx.signal)
      const { width, height, duration, fps } = made
      return { outputs: [{ path: file, kind: 'video', width, height, duration, ...(fps ? { fps } : {}), poster: cover }] }
    },
  }
}

export function activate(context: PluginContext): void {
  context.editSteps.register('trim', trim(context))
}
