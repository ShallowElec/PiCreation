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
  options: { signal: CancelSignal; onLine?(line: string): void; onError?(line: string): void; env?: Record<string, string> },
): Promise<string[]> {
  const out: string[] = []
  const { code, tail } = await f.process.run({
    name: program === 'ffmpeg' ? 'FFmpeg' : 'ffprobe',
    command: f[program],
    args,
    signal: options.signal,
    log: { skip: true },
    ...(options.env ? { env: options.env } : {}),
    onLine(stream, line) {
      if (stream === 'stderr') {
        options.onError?.(line)
        return
      }
      out.push(line)
      options.onLine?.(line)
    },
  })
  if (code !== 0) throw new Error(`${program} 出错：${tail.at(-1) ?? (code === null ? '被系统终止' : `退出代码 ${code}`)}`)
  return out
}

/** What ffprobe tells of a video: its size as shown, frames per second, length, and the codecs of its first streams. */
export interface Probed {
  width: number
  height: number
  fps?: number
  duration: number
  /** The codec of its first video stream. */
  codec: string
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
    codec: video.codec_name ?? '',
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
async function encoders(f: Ffmpeg, signal: CancelSignal): Promise<string[]> {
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

/** Apple's own, on every Mac: in the chip, which takes no size above 4K, and else in software. */
const APPLE = 'h264_videotoolbox'

/**
 * Runs ffmpeg with the arguments `argsFor` gives for the encoders it has, its progress as the share of an output
 * `duration` seconds long. When Apple's encoder refuses the video, as it may a very large one, the next encoder starts
 * over; what else fails would only fail again.
 */
export async function encode(
  f: Ffmpeg,
  argsFor: (encoders: readonly string[]) => string[],
  job: { duration: number; signal: CancelSignal; progress(fraction: number): void },
): Promise<void> {
  /** What Apple's encoder said went wrong; what the rest of ffmpeg says begins with another name. */
  const refusals: string[] = []
  const run = (among: readonly string[]) =>
    exec(f, 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', ...argsFor(among)], {
      signal: job.signal,
      // SVT-AV1 prints its banner and settings to stderr past -loglevel, which would fill the app's log on every cut.
      env: { SVT_LOG: '1' },
      onLine(line) {
        const fraction = progressOf(line, job.duration)
        if (fraction !== null) job.progress(fraction)
      },
      onError(line) {
        if (line.startsWith(`[${APPLE} @`)) refusals.push(line)
      },
    })
  const all = await encoders(f, job.signal)
  const others = all.filter((name) => name !== APPLE)
  try {
    await run(all)
  } catch (error) {
    const next = VIDEO_ENCODERS.some(({ name }) => others.includes(name))
    if (job.signal.aborted || !refusals.length || !next) throw error
    await run(others)
  }
}

/**
 * The video encoder to write with, best first. H.264, which every player opens, only where the machine's FFmpeg has
 * libx264, which the app's LGPL build leaves out, or on a Mac, where the system has it; that build has SVT-AV1 and libvpx,
 * both BSD-licensed. Each is set to keep the picture close to the source, as a trim should change nothing but the length.
 */
const VIDEO_ENCODERS: { name: string; args: string[] }[] = [
  { name: 'libx264', args: ['-crf', '18', '-preset', 'medium'] },
  // Nothing is tried out before a run, so this must hold with the encoder chip and without: Apple's encoder in software
  // refuses a constant quality. Left alone, the chip blurs fast movement; a bound on how coarse a frame may get gives it
  // the bits, and the software one only passes over it.
  { name: APPLE, args: ['-allow_sw', '1', '-qmax', '32'] },
  { name: 'libsvtav1', args: ['-crf', '24', '-preset', '8'] },
  { name: 'libvpx-vp9', args: ['-crf', '24', '-b:v', '0', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4'] },
]

/**
 * Audio codecs MP4 holds, and the page plays, as they are; any other is encoded to AAC, which every FFmpeg has. MP4 also
 * holds ALAC, AC-3 and E-AC-3, but Chromium has no decoder for them, so a copy of them would play without sound.
 */
const MP4_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac'])

/** The first of VIDEO_ENCODERS that `encoders` has, with its arguments. */
function videoEncoder(encoders: readonly string[]): string[] {
  const video = VIDEO_ENCODERS.find((e) => encoders.includes(e.name))
  if (!video) throw new Error('这个 FFmpeg 没有能用的视频编码器（libx264、SVT-AV1 或 VP9）')
  return ['-c:v', video.name, ...video.args]
}

/**
 * yuv420p: browsers play no other pixel format; a 10-bit or 4:4:4 source would make a file the page cannot show. It
 * halves the colour in both directions, so libx264 refuses an odd width or height (853×480 is the usual 480p): the last
 * row or column is cropped off, which leaves every other pixel as it was, where scaling would soften them all.
 */
const EVEN = 'crop=trunc(iw/2)*2:trunc(ih/2)*2'
const PIXELS = ['-pix_fmt', 'yuv420p']
/** Sound written again, as AAC, which every FFmpeg has and every MP4 player plays. */
const AAC = ['-c:a', 'aac', '-b:a', '192k']
const FASTSTART = ['-movflags', '+faststart']

/**
 * Video codecs MP4 holds and the page plays as they are, so a step that changes only the sound copies the picture.
 * HEVC is left out: Chromium plays it only where the system has a decoder for it.
 */
const MP4_VIDEO = new Set(['h264', 'vp9', 'av1'])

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
  const audio = !c.audio || MP4_AUDIO.has(c.audio) ? ['-c:a', 'copy'] : AAC
  return [...head, ...videoEncoder(c.encoders), '-vf', EVEN, ...PIXELS, ...audio, ...FASTSTART, c.output]
}

/** A video file, with what a probe of it said. */
export type Clip = Probed & { path: string }

export interface Join {
  /** The video the continuation follows; the joined video has its size and frame rate. */
  input: Clip
  continuation: Clip
  /** The MP4 file to write. */
  output: string
  encoders: readonly string[]
}

/**
 * The ffmpeg arguments that write `continuation` after `input`, as one video. The concat filter needs both parts at one
 * size and pixel shape, and a steady rate needs one frame rate: the continuation is fitted inside the input's size, with
 * bars where its shape differs, at the input's rate. A part without sound gets silence, and each part's sound is padded
 * or cut to its picture's length, so picture and sound stay together after the join.
 */
export function joinArgs(j: Join): string[] {
  const { width: w, height: h, fps } = j.input
  const sound = !!(j.input.audio || j.continuation.audio)
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,`
  const parts = [j.input, j.continuation].flatMap((clip, i) => {
    const video = `[${i}:v:0]${i ? fit : ''}setsar=1${fps ? `,fps=${seconds(fps)}` : ''},format=yuv420p[v${i}]`
    const from = clip.audio ? `[${i}:a:0]` : 'anullsrc=r=48000:cl=stereo,'
    const audio = `${from}aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=end=${seconds(clip.duration)}[a${i}]`
    return sound ? [video, audio] : [video]
  })
  const joined = sound ? '[v0][a0][v1][a1]concat=n=2:v=1:a=1[j][a]' : '[v0][v1]concat=n=2:v=1:a=0[j]'
  const graph = [...parts, joined, `[j]${EVEN}[v]`].join(';')
  return [
    ...['-i', j.input.path, '-i', j.continuation.path, '-filter_complex', graph, '-map', '[v]'],
    ...videoEncoder(j.encoders),
    ...PIXELS,
    ...(sound ? ['-map', '[a]', ...AAC] : []),
    ...FASTSTART,
    j.output,
  ]
}

export interface Mux {
  video: Clip
  /** A file whose first audio stream is the new sound: a sound file, or a video an engine gave sound to. */
  sound: string
  /** Keeps the video's own sound under the new one; else the new one replaces it. */
  keep: boolean
  /** The MP4 file to write. */
  output: string
  encoders: readonly string[]
}

/**
 * The ffmpeg arguments that give `video` the new sound. The picture is copied where MP4 holds it and the page plays it.
 * Kept, the video's own sound goes 6 dB down, so a voice or music is heard over it, and is mixed in without amix's
 * default scaling, which would lower both by the number of inputs. The result lasts as long as the video: a longer
 * sound is cut, a shorter one ends early.
 */
export function muxArgs(m: Mux): string[] {
  const video = MP4_VIDEO.has(m.video.codec) ? ['-c:v', 'copy'] : [...videoEncoder(m.encoders), '-vf', EVEN, ...PIXELS]
  const audio =
    m.keep && m.video.audio
      ? ['-filter_complex', '[0:a:0]volume=-6dB[own];[own][1:a:0]amix=inputs=2:duration=longest:normalize=0[a]', '-map', '[a]']
      : ['-map', '1:a:0']
  return [
    ...['-i', m.video.path, '-i', m.sound, '-map', '0:v:0', ...audio],
    ...video,
    ...AAC,
    ...['-t', seconds(m.video.duration)],
    ...FASTSTART,
    m.output,
  ]
}
