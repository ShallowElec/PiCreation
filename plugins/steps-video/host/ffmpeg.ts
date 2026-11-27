/**
 * FFmpeg for the video steps: the app's component (`need('ffmpeg')`, with ffprobe beside it), run through the kernel's
 * `context.process`, so every program is supervised and stopped when a step is cancelled. Probing, posters, encoder
 * lists and runs with progress live here, apart from what each step does with them.
 */
import { dirname, extname, join } from 'node:path'
import type { CancelSignal, PluginContext, ProcessService } from '@picreation/plugin-api'

export interface Ffmpeg {
  ffmpeg: string
  ffprobe: string
  process: ProcessService
}

/** The app's FFmpeg, found on the machine or downloaded now. */
export async function ffmpegOf(context: Pick<PluginContext, 'components' | 'process'>): Promise<Ffmpeg> {
  const ffmpeg = await context.components.need('ffmpeg')
  const ffprobe = join(dirname(ffmpeg), `ffprobe${extname(ffmpeg)}`)
  return { ffmpeg, ffprobe, process: context.process }
}

/** Runs one of the programs to its end and gives what it wrote on stdout, line by line; a failure says why in its words. */
async function exec(
  f: Ffmpeg,
  program: 'ffmpeg' | 'ffprobe',
  args: string[],
  options: { signal: CancelSignal; onLine?(line: string): void; env?: Record<string, string> },
): Promise<string[]> {
  const out: string[] = []
  const { code, tail } = await f.process.run({
    name: program === 'ffmpeg' ? 'FFmpeg' : 'ffprobe',
    command: f[program],
    args,
    signal: options.signal,
    ...(options.env ? { env: options.env } : {}),
    onLine(stream, line) {
      if (stream !== 'stdout') return
      out.push(line)
      options.onLine?.(line)
    },
  })
  if (code !== 0) throw new Error(`${program} 出错：${tail.at(-1) ?? (code === null ? '被系统终止' : `退出代码 ${code}`)}`)
  return out
}

/** What ffprobe tells of a video: its size as shown, frames per second, length, and the codec of its first audio stream. */
export interface Probed {
  width: number
  height: number
  fps?: number
  duration: number
  audio?: string
}

interface ProbeStream {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  tags?: { rotate?: string }
  side_data_list?: { rotation?: number }[]
}

/** `30000/1001` as a number; undefined for `0/0`, which ffprobe gives when it cannot tell. */
function rate(text: string | undefined): number | undefined {
  const [n, d] = (text ?? '').split('/').map(Number)
  return n && d ? n / d : undefined
}

/** What `ffprobe -show_format -show_streams -of json` printed, read; it throws when the file holds no video. */
export function probedOf(json: string): Probed {
  const { streams = [], format = {} } = JSON.parse(json) as { streams?: ProbeStream[]; format?: { duration?: string } }
  const video = streams.find((s) => s.codec_type === 'video' && s.width && s.height)
  if (!video) throw new Error('文件里没有视频画面')
  // A phone's portrait video is stored landscape and turned on playback; what the user sees is the turned size.
  const rotation = video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? Number(video.tags?.rotate ?? 0)
  const turned = Math.abs(rotation) % 180 === 90
  const duration = Number(format.duration ?? video.duration)
  if (!(duration > 0)) throw new Error('读不出视频的时长')
  const fps = rate(video.avg_frame_rate) ?? rate(video.r_frame_rate)
  const audio = streams.find((s) => s.codec_type === 'audio')?.codec_name
  return {
    width: turned ? video.height! : video.width!,
    height: turned ? video.width! : video.height!,
    ...(fps ? { fps } : {}),
    duration,
    ...(audio ? { audio } : {}),
  }
}

export async function probe(f: Ffmpeg, path: string, signal: CancelSignal): Promise<Probed> {
  const out = await exec(f, 'ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path], { signal })
  return probedOf(out.join('\n'))
}

/** The video's first frame as a PNG at `path`. */
export async function poster(f: Ffmpeg, video: string, path: string, signal: CancelSignal): Promise<void> {
  await exec(f, 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, '-frames:v', '1', path], { signal })
}

/** The encoders in what `ffmpeg -encoders` printed: the rows after the line of dashes, which ends the legend. */
export function encodersOf(lines: string[]): string[] {
  const legend = lines.findIndex((l) => /^ -+$/.test(l))
  return legend < 0 ? [] : lines.slice(legend + 1).flatMap((l) => /^ [VAS][.A-Z]{5} +(\S+)/.exec(l)?.[1] ?? [])
}

/** Listed again on each run: the kernel records the list with the component, but `components.need` gives only its path. */
export async function encoders(f: Ffmpeg, signal: CancelSignal): Promise<string[]> {
  return encodersOf(await exec(f, 'ffmpeg', ['-hide_banner', '-encoders'], { signal }))
}

/**
 * The share of a run done, from one line of `-progress pipe:1` for an output `duration` seconds long, or null for a line
 * that does not tell: ffmpeg writes `out_time_us=…` (N/A before the first frame, and below 0 at the very start) and
 * `progress=end` when it is done.
 */
export function progressOf(line: string, duration: number): number | null {
  if (line === 'progress=end') return 1
  const us = /^out_time_us=(-?\d+)$/.exec(line)?.[1]
  return us === undefined ? null : Math.min(1, Math.max(0, Number(us) / 1e6 / duration))
}

/** Runs ffmpeg with `args`, its progress as the share of an output `duration` seconds long. */
export async function encode(
  f: Ffmpeg,
  args: string[],
  job: { duration: number; signal: CancelSignal; progress(fraction: number): void },
): Promise<void> {
  await exec(f, 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', ...args], {
    signal: job.signal,
    // SVT-AV1 prints its banner and settings to stderr past -loglevel, which would fill the app's log on every cut.
    env: { SVT_LOG: '1' },
    onLine(line) {
      const fraction = progressOf(line, job.duration)
      if (fraction !== null) job.progress(fraction)
    },
  })
}

/**
 * The video encoder to write with, best first. H.264 only where the machine's FFmpeg has libx264, which the app's LGPL
 * build leaves out; that build has SVT-AV1 and libvpx, both BSD-licensed. Each is set to keep the picture close to the
 * source, as a trim should change nothing but the length.
 */
const VIDEO_ENCODERS: { name: string; args: string[] }[] = [
  { name: 'libx264', args: ['-crf', '18', '-preset', 'medium'] },
  { name: 'libsvtav1', args: ['-crf', '24', '-preset', '8'] },
  { name: 'libvpx-vp9', args: ['-crf', '24', '-b:v', '0', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4'] },
]

/**
 * Audio codecs MP4 holds, and the page plays, as they are; any other is encoded to AAC, which every FFmpeg has. MP4 also
 * holds ALAC, AC-3 and E-AC-3, but Chromium has no decoder for them, so a copy of them would play without sound.
 */
const MP4_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac'])

export interface Cut {
  input: string
  /** The MP4 file to write. */
  output: string
  start: number
  end: number
  /** The codec of the input's first audio stream, if it has one. */
  audio?: string
  encoders: readonly string[]
}

const seconds = (t: number) => String(Number(t.toFixed(6)))

/**
 * The ffmpeg arguments that write `start`–`end` of the input to `output`, to the frame. Seeking before the input
 * decodes from the keyframe before `start` and drops the frames up to it, so the cut starts on the frame asked for. The video is always encoded again: a copy can only cut at keyframes, and even between two of them takes in the
 * frames stored after the end but shown before it (B-frames), which made a 2 s cut of an H.264 file 2.08 s long. Only
 * the first video and audio streams are kept: a camera's timecode or data track would stop MP4 from being written.
 */
export function cutArgs(c: Cut): string[] {
  const head = ['-ss', seconds(c.start), '-i', c.input, '-t', seconds(c.end - c.start), '-map', '0:v:0', '-map', '0:a:0?']
  const video = VIDEO_ENCODERS.find((e) => c.encoders.includes(e.name))
  if (!video) throw new Error('这个 FFmpeg 没有能用的视频编码器（libx264、SVT-AV1 或 VP9）')
  const audio = !c.audio || MP4_AUDIO.has(c.audio) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']
  // yuv420p: browsers play no other pixel format; a 10-bit or 4:4:4 source would make a file the page cannot show. It
  // halves the colour in both directions, so libx264 refuses an odd width or height (853×480 is the usual 480p): the
  // last row or column is cropped off, which leaves every other pixel as it was, where scaling would soften them all.
  const even = ['-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2', '-pix_fmt', 'yuv420p']
  return [...head, '-c:v', video.name, ...video.args, ...even, ...audio, '-movflags', '+faststart', c.output]
}
