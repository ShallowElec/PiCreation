/** Local, deterministic FFmpeg export. The route resolves every asset before this boundary. */
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CancelSignal, ProcessService } from '@picreation/plugin-api'
import { cornerMark } from '../label/mark'
import { loadSharp } from '../loadSharp'
import { within } from '../processes'
import { cutSchema, audible, fadeFrames, pictureLength, type Cut, type FilmClip, type SoundClip } from '../shared/timeline'
import type { CaptionExport, ExportFormat, FilmCodec, FilmIssue, FilmPreflight } from '../shared/filmExport'
import { KernelError } from '../shared/rpc'
import { ENDS_MS, untilStopped } from './jobs'
export type { ExportFormat, FilmPreflight } from '../shared/filmExport'
export type ResolveFilmAsset = (asset: string) => string | undefined | Promise<string | undefined>

export interface FilmRuntime {
  ffmpeg: string
  ffprobe: string
  encoders: readonly string[]
  process: Pick<ProcessService, 'run'>
}

export interface RenderFilm {
  cut: Cut
  runtime: FilmRuntime
  resolve: ResolveFilmAsset
  /** A private, per-export directory. The renderer writes no other location. */
  dir: string
  format: ExportFormat
  captions: CaptionExport
  /** The AI label the film carries. */
  label?: string | undefined
  /** Shows 「AI 生成」 at its start. */
  mark?: boolean
  signal?: CancelSignal
  /** Hears how far it is, from 0 to 1. */
  progress?: (value: number) => void
  /** Rejects when the disk has no room for `bytes` more. */
  room?: (bytes: number) => Promise<void>
}

interface BlackInterval {
  start: number
  end: number
}
interface ExportWarning {
  code: 'black' | 'silence' | 'duration-drift' | 'encoder' | 'incomplete-media'
  message: string
  start?: number
  end?: number
}
interface ExportInspection {
  duration: number
  frames: number
  width: number
  height: number
  fps: number
  audio: boolean
  soundEnd: number
  black: BlackInterval[]
  /** Decoded-output findings for review; authored black and silence never silently fail export. */
  warnings: ExportWarning[]
  /** PNGs taken from the decoded output, not source media. */
  framesAt: { first: string; middle: string; last: string }
}

export interface RenderedFilm {
  output: string
  captions?: string
  inspection: ExportInspection
}

interface Probe {
  duration: number
  /** Where its picture ends, in seconds; its sound may go on. 0 when the file does not say, as WebM never does for certain. */
  pictureEnd: number
  width: number
  height: number
  frames: number
  fps: number
  audio: boolean
  /** Whether its sound has one channel. */
  mono: boolean
  /** Where its sound ends, in seconds; 0 without one, or when the file does not say. */
  soundEnd: number
  /** Whether it says by which matrix its colours are coded. */
  tagged: boolean
}
/** A clip of the film with its file. */
interface ClipInput {
  clip: FilmClip
  path: string
  /** Whether the file has a sound, and whether that has one channel. */
  audio: boolean
  mono: boolean
  /** For how many frames the film may show the file's last picture. */
  hold: number
  /** A video without a tag that a player takes for BT.709 by its height; FFmpeg takes all of them for BT.601. */
  hd: boolean
  /** A picture with an alpha channel: what is cut out of it still has its colours, which FFmpeg would show. */
  alpha: boolean
}
interface SoundInput {
  sound: SoundClip
  path: string
  mono: boolean
}

const number = (value: number): string => {
  if (!Number.isFinite(value)) throw new Error('无效的时间线数值')
  return String(Math.round(value * 1_000_000) / 1_000_000)
}
const seconds = (frames: number, fps: number): number => frames / fps
const clipSourceFrames = (clip: FilmClip): number => clip.inFrame + Math.ceil(clip.frames * clip.speed)
export const clipNamed = (clip: FilmClip): string => `镜头「${clip.name}」`
const soundNamed = (sound: SoundClip): string => `声音「${sound.source.name}」`
const dissolveFrames = (clip: FilmClip): number => (clip.transition === 'dissolve' ? Math.min(clip.transitionFrames, clip.frames) : 0)

/** The cut's picture timing is authoritative: effects never silently shorten a clip. */
export function renderedFrames(cut: Cut): number {
  return pictureLength(cut)
}

/** A video encoder at a visually clean constant quality; left to its defaults, most aim at a low bitrate instead. */
interface VideoEncoder {
  name: string
  codec: FilmCodec
  args: string[]
  /** For one that only takes frames in the graphics card's memory: what opens the card, and the filter that puts them there. */
  upload?: { device: string[]; filter: string }
}

/** In the order they are tried. The computer's own H.264 comes first: an FFmpeg under the LGPL, as the app's is, has no libx264. */
const VIDEO_ENCODERS: Record<ExportFormat, VideoEncoder[]> = {
  mp4: [
    {
      name: 'h264_nvenc',
      codec: 'H.264',
      args: ['-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '0', '-pix_fmt', 'yuv420p'],
    },
    { name: 'h264_qsv', codec: 'H.264', args: ['-global_quality', '20', '-pix_fmt', 'nv12'] },
    {
      name: 'h264_vaapi',
      codec: 'H.264',
      args: ['-rc_mode', 'CQP', '-qp', '20'],
      upload: { device: ['-init_hw_device', 'vaapi=card', '-filter_hw_device', 'card'], filter: 'format=nv12,hwupload' },
    },
    {
      name: 'h264_amf',
      codec: 'H.264',
      args: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', '19', '-qp_p', '19', '-qp_b', '21', '-pix_fmt', 'yuv420p'],
    },
    { name: 'h264_mf', codec: 'H.264', args: ['-rate_control', 'quality', '-quality', '80', '-pix_fmt', 'nv12'] },
    // Intel Macs have no constant quality, which FFmpeg refuses there.
    { name: 'h264_videotoolbox', codec: 'H.264', args: ['-q:v', '65', '-pix_fmt', 'yuv420p'] },
    { name: 'libx264', codec: 'H.264', args: ['-crf', '18', '-pix_fmt', 'yuv420p'] },
    { name: 'libsvtav1', codec: 'AV1', args: ['-preset', '8', '-crf', '20', '-pix_fmt', 'yuv420p'] },
  ],
  webm: [
    {
      name: 'libvpx-vp9',
      codec: 'VP9',
      // Left alone, libvpx codes 1080p at a few frames a second, whatever the processor. Rows and tiles share the work out
      // among the cores; its realtime mode is four times as fast again, for a larger file, not a worse picture.
      args: [
        ...['-crf', '32', '-b:v', '0', '-pix_fmt', 'yuv420p'],
        ...['-deadline', 'realtime', '-cpu-used', '6', '-row-mt', '1', '-tile-columns', '6'],
      ],
    },
  ],
}

/** Long enough for a card that is waking up; a driver that hangs answers never. */
const TRIAL_MS = 20_000

/**
 * The encoders whose trial hung in the driver, by the list they are in, which is made anew when the FFmpeg in use changes.
 * None is tried again: each trial would leave one more FFmpeg there, which not even a kill ends.
 */
const hung = new WeakMap<readonly string[], Set<VideoEncoder>>()

/** Whether `encoder` works on this computer for a film like `cut`: that FFmpeg lists it says nothing of the card, its driver or its sizes. */
async function works(runtime: FilmRuntime, encoder: VideoEncoder, { width, height, fps }: Cut): Promise<boolean> {
  if (hung.get(runtime.encoders)?.has(encoder)) return false
  const picture = `color=s=${width}x${height}:r=${fps},${encoder.upload?.filter ?? 'format=yuv420p'}`
  const trial = runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    args: [
      // A computer without the card is no error to log.
      ...['-hide_banner', '-loglevel', 'quiet', ...(encoder.upload?.device ?? []), '-filter_complex', picture],
      // As MP4 asks for it; an encoder that cannot give its header apart only fails there.
      ...['-frames:v', '4', '-c:v', encoder.name, ...encoder.args, '-flags', '+global_header', '-f', 'null', '-'],
    ],
    timeoutMs: TRIAL_MS,
  })
  if (await within(trial, TRIAL_MS + ENDS_MS)) return (await trial).code === 0
  hung.set(runtime.encoders, (hung.get(runtime.encoders) ?? new Set<VideoEncoder>()).add(encoder))
  return false
}

/** For how long an encoder that failed is passed over: a card that a model had filled is free again once the model goes. */
const RETRY_MS = 60_000

/** What a kind of film came down to, and until when that holds. */
interface Choice {
  encoder: Promise<VideoEncoder | undefined>
  until: number
}

/** By the list of encoders tried, which is made anew when the FFmpeg in use changes. */
const choices = new WeakMap<readonly string[], Map<string, Choice>>()

/** The encoder to use for a film like `cut`: the first of `format`'s that works here, after `failed` when that gave up on the film. */
function videoEncoder(runtime: FilmRuntime, format: ExportFormat, cut: Cut, failed?: VideoEncoder): Promise<VideoEncoder | undefined> {
  const known = choices.get(runtime.encoders) ?? new Map<string, Choice>()
  choices.set(runtime.encoders, known)
  const kind = [format, cut.width, cut.height, cut.fps].join(' ')
  const before = known.get(kind)
  if (before && !failed && Date.now() < before.until) return before.encoder
  const listed = VIDEO_ENCODERS[format].filter(({ name }) => runtime.encoders.includes(name))
  const choice: Choice = {
    encoder: (async () => {
      for (const encoder of listed.slice(failed ? listed.indexOf(failed) + 1 : 0)) if (await works(runtime, encoder, cut)) return encoder
    })(),
    until: Infinity,
  }
  known.set(kind, choice)
  choice.encoder.then(
    (encoder) => {
      // When none gets through the film, the next export starts over with the first.
      if (encoder !== listed[0]) choice.until = encoder || !failed ? Date.now() + RETRY_MS : 0
    },
    // An FFmpeg that could not be started says nothing about its encoders.
    () => {
      choice.until = 0
    },
  )
  return choice.encoder
}

function audioEncoderFor(format: ExportFormat, encoders: readonly string[]): string | undefined {
  const preferred = format === 'mp4' ? ['aac'] : ['libopus']
  return preferred.find((encoder) => encoders.includes(encoder))
}

/** Whether FFmpeg can draw captions, which one built without libass cannot, as Homebrew's is. Asked, it says so and exits with 0. */
async function drawsCaptions(runtime: FilmRuntime): Promise<boolean> {
  const said: string[] = []
  await run(runtime, ['-h', 'filter=subtitles'], { onLine: (_stream, line) => said.push(line) })
  return !said.some((line) => line.startsWith('Unknown filter'))
}

/** Checks timeline geometry and only resolves opaque asset ids; paths never enter the timeline. */
export async function preflightCut(
  cutInput: Cut,
  resolve: ResolveFilmAsset,
  options?: { format?: ExportFormat; captions?: CaptionExport; runtime?: FilmRuntime },
): Promise<FilmPreflight> {
  const cut = cutSchema.parse(cutInput)
  const errors: FilmIssue[] = []
  const warnings: FilmIssue[] = []
  const clips = cut.clips.filter((clip) => !clip.excluded)
  const sounds = cut.sounds.filter((sound) => audible(cut, sound.track))
  const durationFrames = renderedFrames(cut)
  if (!clips.length || !durationFrames) errors.push({ code: 'empty-picture', message: '没有可导出的画面' })
  const format = options?.format ?? 'mp4'
  const encoder = options?.runtime && (await videoEncoder(options.runtime, format, cut))
  if (options?.runtime && !encoder) errors.push({ code: 'encoder', message: '没有可用的视频编码器' })
  if (format === 'mp4' && encoder?.codec === 'AV1')
    warnings.push({ code: 'encoder', message: '没有可用的 H.264 编码器，将使用 AV1，旧设备可能无法播放' })
  if (options?.runtime && sounds.length && !audioEncoderFor(format, options.runtime.encoders)) {
    errors.push({ code: 'encoder', message: '没有可用的音频编码器' })
  }
  if (options?.runtime && options.captions === 'burn' && srtOf(cut) && !(await drawsCaptions(options.runtime)))
    errors.push({ code: 'caption-burn', message: '当前 FFmpeg 不支持烧录字幕，请改用「内嵌字幕」或「单独 SRT」' })
  for (const [index, clip] of clips.entries()) {
    if (!clip.source) {
      errors.push({ code: 'empty-clip', message: '镜头没有媒体', item: clip.id })
      continue
    }
    if (clip.source.kind === 'audio') {
      errors.push({ code: 'empty-clip', message: '镜头媒体没有画面', item: clip.id })
      continue
    }
    if (!(await resolve(clip.source.asset))) errors.push({ code: 'missing-media', message: '找不到镜头媒体', item: clip.id })
    if (clip.source.kind !== 'image' && clip.source.duration && clipSourceFrames(clip) > Math.floor(clip.source.duration * cut.fps)) {
      errors.push({ code: 'source-range', message: '镜头超过源媒体时长', item: clip.id })
    }
    const maximumTransition =
      clip.transition === 'fade'
        ? Math.min(Math.floor(clip.frames / 2), clips[index - 1] ? Math.floor(clips[index - 1]!.frames / 2) : Infinity)
        : clip.frames
    if (clip.transition !== 'cut' && clip.transitionFrames > maximumTransition) {
      warnings.push({ code: 'transition-clamped', message: '转场长度超过镜头，已按可用长度处理', item: clip.id })
    }
  }
  for (const caption of cut.captions) {
    if (!caption.text.trim()) errors.push({ code: 'empty-caption', message: '字幕内容为空', item: caption.id })
    if (caption.start + caption.frames > durationFrames)
      errors.push({ code: 'caption-overflow', message: '字幕超出画面', item: caption.id })
    if (options?.captions && options.captions !== 'none' && caption.review)
      warnings.push({ code: 'caption-review', message: '字幕待复核', item: caption.id })
  }
  for (const sound of sounds) {
    if (sound.source.kind === 'image') {
      errors.push({ code: 'missing-media', message: '声音媒体没有音频', item: sound.id })
      continue
    }
    if (!(await resolve(sound.source.asset))) errors.push({ code: 'missing-media', message: '找不到声音媒体', item: sound.id })
    if (sound.source.duration && seconds(sound.inFrame + sound.frames, cut.fps) > sound.source.duration + 1 / 48000) {
      errors.push({ code: 'source-range', message: '声音超过源媒体时长', item: sound.id })
    }
    if (sound.start + sound.frames > durationFrames) {
      errors.push({ code: 'audio-overflow', message: '声音超出画面', item: sound.id })
    }
  }
  if (cut.sounds.length && !sounds.length) {
    warnings.push({ code: 'muted-sound', message: '全部声音轨已静音' })
  }
  return { durationFrames, ...(encoder ? { codec: encoder.codec } : {}), errors, warnings }
}

/** Escapes SRT syntax by making each cue a single block; FFmpeg reads this sidecar, never caption text in a filter. */
export function srtOf(cut: Cut): string {
  return cut.captions
    .filter((caption) => caption.frames > 0 && caption.text.trim())
    .map(
      (caption, index) =>
        `${index + 1}\n${srtTime(seconds(caption.start, cut.fps))} --> ${srtTime(seconds(caption.start + caption.frames, cut.fps))}\n${caption.text
          .replace(/\r/g, '')
          .replace(/\n{3,}/g, '\n\n')
          .trim()}\n`,
    )
    .join('\n')
}

function srtTime(value: number): string {
  const ms = Math.max(0, Math.round(value * 1_000))
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor(ms / 60_000) % 60
  const seconds = Math.floor(ms / 1_000) % 60
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(ms % 1_000).padStart(3, '0')}`
}

/**
 * `srt` for FFmpeg to draw or to embed. FFmpeg reads it as markup, and leaves out what it takes for a tag, which `<` opens, or
 * for a code, as `\` and `{` do; a character of no width after each of them keeps it text.
 */
function withoutMarkup(srt: string, captions: CaptionExport, format: ExportFormat): string {
  const marks: Record<string, string> = { '\\': '\\\u2060', '{': '{\u2060', '<': '<\u2060' }
  // What draws them takes every brace for one, unless it is escaped.
  if (captions === 'burn') marks['{'] = '\\{\u2060'
  // WebVTT has escapes of its own, which FFmpeg passes on as they are.
  else if (format === 'webm') Object.assign(marks, { '<': '&lt;', '&': '&amp;' })
  return srt.replace(/[\\{<&]/g, (mark) => marks[mark] ?? mark)
}

export const diskFull = () => new KernelError('unavailable', '磁盘空间不足，腾出空间后重试')

/** Runs FFmpeg, and answers what it wrote to stderr, where its filters report. */
async function run(
  runtime: FilmRuntime,
  args: string[],
  options: { cwd?: string; signal?: CancelSignal; onLine?: (stream: 'stdout' | 'stderr', line: string) => void } = {},
): Promise<string[]> {
  const report: string[] = []
  const running = runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    args: ['-hide_banner', '-y', ...args],
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    onLine(stream, line) {
      if (stream === 'stderr') report.push(line)
      options.onLine?.(stream, line)
    },
  })
  const ended = await running.catch((error: unknown) => {
    if (error instanceof KernelError) throw error
    // It ran when its encoders were tried, so it has gone since, as when it is updated: no file is at fault.
    throw Object.assign(new KernelError('unavailable', 'FFmpeg 无法启动，请重试'), { cause: error })
  })
  if (ended.code === 0) return report
  if (report.some((line) => line.includes('No space left on device'))) throw diskFull()
  throw new Error(`FFmpeg: ${ended.tail.at(-1) ?? `exit code ${ended.code}`}`)
}

/** `5.04`, or `00:00:05.04` as WebM says it. */
const secondsOf = (time: string): number => time.split(':').reduce((total, part) => total * 60 + Number(part), 0)

/** What ffprobe says of a file, with its frames counted if `count`; undefined when it cannot read the file. */
export async function probe(runtime: FilmRuntime, path: string, signal?: CancelSignal, count = false): Promise<Probe | undefined> {
  const lines: string[] = []
  const ended = await runtime.process.run({
    name: 'ffprobe',
    command: runtime.ffprobe,
    args: ['-v', 'error', ...(count ? ['-count_frames'] : []), '-show_format', '-show_streams', '-of', 'json', path],
    ...(signal ? { signal } : {}),
    // What it warns of goes to stderr, about many a file that plays all the same.
    onLine(stream, line) {
      if (stream === 'stdout') lines.push(line)
    },
  })
  if (ended.code !== 0) return
  const value = JSON.parse(lines.join('\n')) as {
    format?: { duration?: string }
    streams?: {
      codec_type?: string
      width?: number
      height?: number
      nb_read_frames?: string
      duration?: string
      avg_frame_rate?: string
      channels?: number
      color_space?: string
      tags?: { DURATION?: string }
    }[]
  }
  const video = value.streams?.find((stream) => stream.codec_type === 'video')
  const audio = value.streams?.find((stream) => stream.codec_type === 'audio')
  const duration = Number(value.format?.duration ?? video?.duration)
  if (!(duration > 0)) return
  const frames = Number(video?.nb_read_frames)
  const [rateNumerator, rateDenominator] = (video?.avg_frame_rate ?? '').split('/').map(Number)
  return {
    duration,
    pictureEnd: Number(video?.duration ?? 0),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    frames: Number.isFinite(frames) ? frames : 0,
    fps: rateNumerator && rateDenominator ? rateNumerator / rateDenominator : 0,
    audio: audio !== undefined,
    mono: audio?.channels === 1,
    soundEnd: secondsOf(audio?.duration ?? audio?.tags?.DURATION ?? '0'),
    tagged: (video?.color_space ?? 'unknown') !== 'unknown',
  }
}

/** The filters that play a sound at `speed`. */
export function atempo(speed: number): string[] {
  const filters: string[] = []
  let remaining = speed
  while (remaining > 2) {
    filters.push('atempo=2')
    remaining /= 2
  }
  while (remaining < 0.5) {
    filters.push('atempo=0.5')
    remaining /= 0.5
  }
  // Even at a speed of 1 it drops some samples, which is heard where a sound goes on over a cut.
  if (remaining !== 1) filters.push(`atempo=${number(remaining)}`)
  return filters
}

/** The whole second of its file that a clip is read from. */
const seekOf = (clip: FilmClip, cut: Cut): number => Math.floor(seconds(clip.inFrame, cut.fps))

/** What FFmpeg reads for a clip's pictures: of a video no more than from the last key picture before the clip on. */
const inputOf = ({ clip, path }: ClipInput, cut: Cut): string[] =>
  clip.source!.kind === 'image'
    ? ['-framerate', String(cut.fps), '-i', path]
    : ['-threads', '1', '-noaccurate_seek', '-ss', String(seekOf(clip, cut)), '-i', path]

/**
 * A video's pictures at the film's frames, each the last whose time has come, as a player shows them. A recording may give
 * none for as long as nothing moves, so what stands at the in-point is often from before it.
 */
function videoFrames({ clip, hold }: ClipInput, cut: Cut): string[] {
  // A millisecond early: WebM rounds its times to one, and a picture just too late for its frame would be left out for good.
  const start = seconds(clip.inFrame, cut.fps) - seekOf(clip, cut) + 0.001
  return [
    'settb=AVTB',
    `tpad=stop_mode=clone:stop_duration=${number(seconds(hold * clip.speed, cut.fps))}`,
    `setpts=(PTS-${number(start)}/TB)/${number(clip.speed)}`,
    `fps=${cut.fps}:start_time=0:round=up`,
    `trim=end_frame=${clip.frames}`,
  ]
}

/** A clip's pictures as the film shows them, `clip.frames` of them exactly. */
function clipPictures(input: ClipInput, cut: Cut): string[] {
  const { clip, hd, alpha } = input
  const image = clip.source!.kind === 'image'
  const filters = image ? [] : videoFrames(input, cut)
  // Laid over black, as the monitor shows it. Not every picture: FFmpeg keeps two more of its full size for each until it ends.
  if (alpha) filters.push('format=gbrap', 'premultiply=inplace=1')
  const size = `scale=${cut.width}:${cut.height}`
  // To BT.709, limited range, from whatever the source is in. The scaler's fast arithmetic makes a JPEG or a WebP darker.
  const exact = 'flags=bicubic+accurate_rnd+full_chroma_int'
  const colours = `${hd ? 'in_color_matrix=bt709:' : ''}out_color_matrix=bt709:out_range=tv:${exact}`
  if (clip.fit === 'contain')
    filters.push(
      `${size}:force_original_aspect_ratio=decrease:${colours}`,
      'format=yuv420p',
      `pad=${cut.width}:${cut.height}:(ow-iw)/2:(oh-ih)/2`,
    )
  else {
    const x = number(((clip.panX ?? 0) + 1) / 2)
    const y = number(((clip.panY ?? 0) + 1) / 2)
    // Crop the source around the same anchor as object-position before scaling to the delivery size.
    if (clip.zoom && clip.zoom > 1) {
      const zoom = number(clip.zoom)
      filters.push(`crop=iw/${zoom}:ih/${zoom}:(iw-ow)*${x}:(ih-oh)*${y}:exact=1`)
    }
    filters.push(
      `${size}:force_original_aspect_ratio=increase:${colours}`,
      'format=yuv420p',
      `crop=${cut.width}:${cut.height}:(iw-ow)*${x}:(ih-oh)*${y}`,
    )
  }
  filters.push('setsar=1', 'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709')
  // Scaled once, however long it stands.
  if (image) filters.push(`fps=${cut.fps}`, `tpad=stop_mode=clone:stop=${input.hold}`, `trim=end_frame=${clip.frames}`)
  return filters
}

/**
 * The filters that take `length` seconds of a file's sound from `start` on, silent for as long as it has none there: a
 * recording's microphone may start after its picture.
 */
export const soundFrom = (start: number, length: number): string[] => [
  `atrim=start=${number(start)}:duration=${number(length)}`,
  `asetpts=PTS-${number(start)}/TB`,
  'aresample=async=1:first_pts=0',
]

const clipSound = (clip: FilmClip, cut: Cut): string[] => [
  ...soundFrom(seconds(clip.inFrame, cut.fps), seconds(clip.frames * clip.speed, cut.fps)),
  ...atempo(clip.speed),
  `volume=${number(clip.volume)}`,
]

function trackSound(sound: SoundClip, cut: Cut): string[] {
  const filters = [...soundFrom(seconds(sound.inFrame, cut.fps), seconds(sound.frames, cut.fps)), `volume=${number(sound.volume)}`]
  if (sound.fadeIn) filters.push(`afade=t=in:st=0:d=${number(seconds(Math.min(sound.fadeIn, sound.frames), cut.fps))}`)
  if (sound.fadeOut)
    filters.push(
      `afade=t=out:st=${number(seconds(Math.max(0, sound.frames - sound.fadeOut), cut.fps))}:d=${number(seconds(Math.min(sound.fadeOut, sound.frames), cut.fps))}`,
    )
  return filters
}

function captionStyle(cut: Cut): string {
  // FFmpeg converts SRT to ASS at PlayResY 288. Pixel values here would scale twice on HD exports.
  const height = 288
  const size = number(((cut.captionSize ?? 4.4) * height) / 100)
  const margin = Math.round(height * 0.08)
  return `Fontsize=${size},MarginV=${margin},Alignment=2,Bold=1,Outline=1,Shadow=0.5`
}

/**
 * How many clips one FFmpeg reads. Each video it opens keeps some 18 MB of 1080p pictures until its turn comes, whatever
 * its length, and a film has a hundred of them; so the picture is encoded in parts, which are then joined as they are.
 */
const OPEN_CLIPS = 8

/** How many sounds one FFmpeg mixes: each takes some 270 characters of its command, and Windows allows 32,767 in all. */
const OPEN_SOUNDS = 32

/** Clips `from` up to `to` of the film, which start at its frame `start` and last `frames`. */
interface Part {
  from: number
  to: number
  start: number
  frames: number
}

/** The film's clips in parts of about the same number each, so that none is left with a frame or two. */
function partsOf(clips: ClipInput[]): Part[] {
  const count = Math.ceil(clips.length / OPEN_CLIPS)
  const length = (from: number, to: number) => clips.slice(from, to).reduce((frames, { clip }) => frames + clip.frames, 0)
  return Array.from({ length: count }, (_, n) => {
    const from = Math.round((n * clips.length) / count)
    const to = Math.round(((n + 1) * clips.length) / count)
    return { from, to, start: length(0, from), frames: length(from, to) }
  })
}

/** For how many seconds a film shows 「AI 生成」, from its first frame on. GB 45438—2025 asks for two. */
const MARK_SECONDS = 3

/** The clips `part` reads, and the filters that make its picture, `[picture]`, of them, with the film's captions or mark on it. */
function pictureOf(
  clips: ClipInput[],
  part: Part,
  cut: Cut,
  encoder: VideoEncoder,
  { burn, mark }: { burn: boolean; mark: boolean },
): { read: ClipInput[]; graph: string } {
  // A part that opens on a dissolve starts from the last frame of the clip before it, which it reads for that alone.
  const lead = part.from > 0 && dissolveFrames(clips[part.from]!.clip) > 0
  const first = lead ? part.from - 1 : part.from
  const read = clips.slice(first, part.to)
  const graph = read.map((input, i) => {
    const { clip } = input
    const filters = clipPictures(input, cut)
    if (lead && i === 0) filters.push(`trim=start_frame=${clip.frames - 1}`, 'setpts=PTS-STARTPTS')
    else {
      const fadeIn = fadeFrames(clip, clips[first + i - 1]?.clip)
      const fadeOut = fadeFrames(clips[first + i + 1]?.clip, clip)
      if (fadeIn) filters.push(`fade=t=in:st=0:d=${number(seconds(fadeIn, cut.fps))}`)
      if (fadeOut) filters.push(`fade=t=out:st=${number(seconds(clip.frames - fadeOut, cut.fps))}:d=${number(seconds(fadeOut, cut.fps))}`)
    }
    return `[${i}:v]${filters.join(',')}[v${i}]`
  })
  let label = 'v0'
  let frames = lead ? 1 : read[0]!.clip.frames
  for (const [i, { clip }] of read.entries()) {
    if (i === 0) continue
    const next = `join${i}`
    const dissolve = dissolveFrames(clip)
    if (dissolve) {
      graph.push(`[${label}]tpad=stop_mode=clone:stop=${dissolve}[hold${i}]`)
      graph.push(
        `[hold${i}][v${i}]xfade=transition=fade:duration=${number(seconds(dissolve, cut.fps))}:offset=${number(seconds(frames, cut.fps))}[${next}]`,
      )
      // concat counts in microseconds, which xfade does not take, and starts what follows a single frame at that frame's own time.
    } else graph.push(`[${label}][v${i}]concat=n=2:v=1:a=0,settb=1/${cut.fps},setpts=N[${next}]`)
    frames += clip.frames
    label = next
  }
  const marked = mark ? Math.round(MARK_SECONDS * cut.fps) - part.start : 0
  if (marked > 0) {
    // At the top right, as captions stand at the bottom.
    graph.push(`movie=mark.png[mark]`, `[${label}][mark]overlay=W-w:0:enable='lt(n,${marked + (lead ? 1 : 0)})'[marked]`)
    label = 'marked'
  }
  const finish = [
    ...(lead ? ['trim=start_frame=1', 'setpts=PTS-STARTPTS'] : []),
    // The captions are timed by the film.
    ...(burn
      ? [
          `setpts=PTS+${part.start}/(${cut.fps}*TB)`,
          `subtitles=filename=captions.srt:force_style='${captionStyle(cut)}'`,
          'setpts=PTS-STARTPTS',
        ]
      : []),
    encoder.upload?.filter ?? 'null',
  ]
  graph.push(`[${label}]${finish.join(',')}[picture]`)
  return { read, graph: graph.join(';') }
}

/** Something the film sounds of: what the person calls it, its file, what is done to that, and its frames `start` up to `end`. */
interface Layer {
  what: string
  path: string
  filters: string[]
  start: number
  end: number
}

/** All the film sounds of, in the order it starts. */
function layersOf(clips: ClipInput[], sounds: SoundInput[], cut: Cut): Layer[] {
  const layers: Layer[] = []
  const add = (what: string, path: string, mono: boolean, start: number, frames: number, filters: string[]) => {
    // A film is in stereo, whichever sound starts it. FFmpeg would share one channel out between two, a player plays it in both.
    const stereo = mono ? 'pan=stereo|c0=c0|c1=c0' : 'aformat=channel_layouts=stereo'
    // Silent where its file ends early, so that a film whose sound ends before it should has lost some.
    const whole = `apad=whole_dur=${number(seconds(frames, cut.fps))}`
    layers.push({ what, path, filters: [...filters, stereo, whole], start, end: start + frames })
  }
  let start = 0
  for (const { clip, path, audio, mono } of clips) {
    if (audio && audible(cut, 'dialogue')) add(clipNamed(clip), path, mono, start, clip.frames, clipSound(clip, cut))
    start += clip.frames
  }
  for (const { sound, path, mono } of sounds) add(soundNamed(sound), path, mono, sound.start, sound.frames, trackSound(sound, cut))
  return layers.sort((a, b) => a.start - b.start)
}

/** The filters that mix `layers`, which FFmpeg reads from its input `first` on, into `[mix]`, the film's sound from frame `start`. */
function mixOf(layers: Layer[], cut: Cut, first = 0, start = 0): string {
  const graph = layers.map((layer, i) => {
    const delay = `aresample=48000,adelay=${Math.round(seconds(layer.start - start, cut.fps) * 48_000)}S:all=1`
    return `[${first + i}:a]${[...layer.filters, delay].join(',')}[a${i}]`
  })
  const inputs = layers.map((_, i) => `[a${i}]`).join('')
  // Timed by its samples: `adelay` may send its silence without a time, and `amix` passes on the times of its first input.
  graph.push(`${inputs}amix=inputs=${layers.length}:duration=longest:normalize=0,asetpts=N/SR/TB[mix]`)
  return graph.join(';')
}

function blackOf(lines: string[]): BlackInterval[] {
  return lines.flatMap((line) => {
    const match = /black_start:([\d.]+) black_end:([\d.]+)/.exec(line)
    return match ? [{ start: Number(match[1]), end: Number(match[2]) }] : []
  })
}

function silenceOf(lines: string[]): BlackInterval[] {
  const starts: number[] = []
  const intervals: BlackInterval[] = []
  for (const line of lines) {
    const start = /silence_start: ([\d.]+)/.exec(line)
    if (start) starts.push(Number(start[1]))
    const end = /silence_end: ([\d.]+)/.exec(line)
    if (end && starts.length) intervals.push({ start: starts.shift()!, end: Number(end[1]) })
  }
  return intervals
}

async function inspect(runtime: FilmRuntime, output: string, dir: string, signal?: CancelSignal): Promise<ExportInspection> {
  const probed = await probe(runtime, output, signal, true)
  if (!probed?.width || !probed.height || !probed.frames) throw new KernelError('unavailable', '导出文件无法解码画面')
  // A container can outlast its last picture by an audio frame. Select decoded video frames by index.
  const requested = [0, Math.floor(probed.frames / 2), probed.frames - 1]
  const unique = [...new Set(requested)]
  const select = unique.map((n) => 'eq(n,' + n + ')').join('+')
  const inspection = await run(
    runtime,
    [
      '-loglevel',
      'info',
      '-i',
      output,
      '-map',
      '0:v:0',
      '-vf',
      `blackdetect=d=0.25:pix_th=0.10,select='${select}'`,
      '-fps_mode',
      'passthrough',
      '-start_number',
      '0',
      join(dir, 'frame-%d.png'),
      ...(probed.audio ? ['-map', '0:a:0', '-af', 'silencedetect=n=-50dB:d=1', '-f', 'null', '-'] : []),
    ],
    { signal },
  )
  const still = (index: number) => join(dir, 'frame-' + unique.indexOf(index) + '.png')
  const first = still(0),
    middle = still(Math.floor(probed.frames / 2)),
    last = still(probed.frames - 1)
  await Promise.all([first, middle, last].map((file) => access(file)))
  const black = blackOf(inspection)
  const quiet = silenceOf(inspection)
  return {
    duration: probed.duration,
    frames: probed.frames,
    width: probed.width,
    height: probed.height,
    fps: probed.fps,
    audio: probed.audio,
    soundEnd: probed.soundEnd,
    black,
    warnings: [
      ...black.map((interval) => ({ code: 'black' as const, message: '检测到黑场，请确认是否为创作意图', ...interval })),
      ...quiet.map((interval) => ({ code: 'silence' as const, message: '检测到长静音，请确认是否为创作意图', ...interval })),
    ],
    framesAt: { first, middle, last },
  }
}

/** The part of an export its picture takes; adding the sound and checking the file share the rest. */
const PICTURE = 0.9

/**
 * Renders a validated cut below its private temporary directory. The output filename and every filter argument are
 * renderer-controlled; source paths only occupy FFmpeg's argv input positions.
 */
export async function renderCut(options: RenderFilm): Promise<RenderedFilm> {
  const cut = cutSchema.parse(options.cut)
  // Either may wait for encoders to be tried, each of which takes as long as TRIAL_MS when its driver hangs.
  const check = await untilStopped(
    () => preflightCut(cut, options.resolve, { format: options.format, captions: options.captions, runtime: options.runtime }),
    options.signal,
  )
  const choose = (failed?: VideoEncoder) => untilStopped(() => videoEncoder(options.runtime, options.format, cut, failed), options.signal)
  if (check.errors.length) throw new KernelError('invalid', check.errors.map((issue) => issue.message).join('；'))
  let encoder = await choose()
  if (!encoder) throw new KernelError('unavailable', '没有可用的视频编码器')
  await mkdir(options.dir, { recursive: true })
  const clips: ClipInput[] = []
  for (const clip of cut.clips.filter((value) => !value.excluded)) {
    if (!clip.source) continue
    const path = await options.resolve(clip.source.asset)
    if (!path) throw new KernelError('not-found', `${clipNamed(clip)}找不到媒体`)
    if (clip.source.kind === 'image') {
      const sharp = await loadSharp()
      const picture = await sharp(path)
        .metadata()
        .catch(() => undefined)
      if (!picture) throw new KernelError('unavailable', `${clipNamed(clip)}无法读取`)
      clips.push({ clip, path, audio: false, mono: false, hold: clip.frames, hd: false, alpha: picture.hasAlpha })
      continue
    }
    const source = await probe(options.runtime, path, options.signal)
    if (!source) throw new KernelError('unavailable', `${clipNamed(clip)}无法读取`)
    if (!source.width || !source.height) throw new KernelError('invalid', `${clipNamed(clip)}没有画面`)
    // Its length may be when its last frame begins (mediaLength.ts), which shows for one more of its own frames.
    if (seconds(clipSourceFrames(clip), cut.fps) > source.duration + 1 / Math.min(cut.fps, source.fps || cut.fps))
      throw new KernelError('invalid', `${clipNamed(clip)}超过源媒体时长`)
    const own = Math.floor(((source.pictureEnd - seconds(clip.inFrame, cut.fps)) / clip.speed) * cut.fps)
    // One more, for a rounding. A file that gives less than it says it holds is damaged.
    const hold = Math.max(0, clip.frames - own) + 1
    const { audio, mono } = source
    clips.push({ clip, path, audio, mono, hold, hd: !source.tagged && source.height >= 720, alpha: false })
  }
  const sounds: SoundInput[] = []
  for (const sound of cut.sounds.filter((sound) => audible(cut, sound.track))) {
    const path = await options.resolve(sound.source.asset)
    if (!path) throw new KernelError('not-found', `${soundNamed(sound)}找不到媒体`)
    const source = await probe(options.runtime, path, options.signal)
    if (!source) throw new KernelError('unavailable', `${soundNamed(sound)}无法读取`)
    if (!source.audio) throw new KernelError('invalid', `${soundNamed(sound)}没有音频`)
    if (seconds(sound.inFrame + sound.frames, cut.fps) > source.duration + 1 / cut.fps)
      throw new KernelError('invalid', `${soundNamed(sound)}超过源媒体时长`)
    sounds.push({ sound, path, mono: source.mono })
  }
  const duration = seconds(check.durationFrames, cut.fps)
  const srt = srtOf(cut)
  const captions = join(options.dir, 'captions.srt')
  const text = options.captions === 'srt' ? srt : withoutMarkup(srt, options.captions, options.format)
  if (options.captions !== 'none' && srt) await writeFile(captions, text, 'utf8')
  const layers = layersOf(clips, sounds, cut)
  const audioEncoder = audioEncoderFor(options.format, options.runtime.encoders)
  if (layers.length && !audioEncoder) throw new KernelError('unavailable', '没有可用的音频编码器')
  /** The clips and sounds whose file breaks off, as a WebM does whose recorder crashed: FFmpeg takes that for its end, and only says so. */
  const incomplete = new Set<string>()
  /** Runs FFmpeg in the export's folder on what `inputs` names in turn, and answers how many frames it wrote. */
  const ffmpeg = async (args: string[], inputs: string[], progress?: (frames: number) => void): Promise<number> => {
    let frames = 0
    const report = await run(options.runtime, ['-loglevel', 'error', '-progress', 'pipe:1', ...args], {
      cwd: options.dir,
      signal: options.signal,
      onLine(stream, line) {
        const written = stream === 'stdout' && /^frame=\s*(\d+)$/.exec(line)
        if (!written) return
        frames = Number(written[1])
        progress?.(frames)
      },
    })
    for (const line of report) {
      // Which input it is of, FFmpeg says from 8.1 on.
      const said = /^\[(?:in#(\d+)\/)?\S+ @ \w+\] File ended prematurely/.exec(line)
      if (said) incomplete.add(inputs[Number(said[1])] ?? '部分素材')
    }
    return frames
  }
  /** After a run of several files failed: each is read by itself, and the first that cannot be is named. */
  const unreadable = async (files: { what: string; args: string[]; frames?: number }[]): Promise<KernelError | undefined> => {
    for (const { what, args, frames = 0 } of files) {
      const read = await ffmpeg([...args, '-f', 'null', '-'], [what]).catch((error: unknown) => {
        if (error instanceof KernelError) throw error
        return -1
      })
      if (options.signal?.aborted) return
      if (read < frames) return new KernelError('unavailable', `${what}无法读取`)
    }
  }
  if (options.mark)
    await (
      await loadSharp()
    )(cornerMark(cut.width, cut.height, 'top'))
      .png()
      .toFile(join(options.dir, 'mark.png'))
  const parts = partsOf(clips)
  /** Encodes the film's picture with `by`; answers what to say when that failed although every clip can be read. */
  const encode = async (by: VideoEncoder): Promise<string | undefined> => {
    for (const [n, part] of parts.entries()) {
      const { read, graph } = pictureOf(clips, part, cut, by, { burn: options.captions === 'burn' && srt !== '', mark: !!options.mark })
      const frames = await ffmpeg(
        [
          ...(by.upload?.device ?? []),
          ...read.flatMap((input) => inputOf(input, cut)),
          ...['-filter_complex', graph, '-map', '[picture]', '-c:v', by.name, ...by.args, `part-${n}.mp4`],
        ],
        read.map(({ clip }) => clipNamed(clip)),
        (done) => options.progress?.(PICTURE * Math.min(1, (part.start + done) / check.durationFrames)),
      ).catch((error: unknown) => {
        if (options.signal?.aborted || error instanceof KernelError) throw error
      })
      if (frames === part.frames) continue
      const broken = await unreadable(
        read.map((input) => ({
          what: clipNamed(input.clip),
          args: [...inputOf(input, cut), '-vf', clipPictures(input, cut).join(',')],
          frames: input.clip.frames,
        })),
      )
      if (broken) throw broken
      return frames === undefined ? '视频编码失败，请关闭占用显存或内存的程序后重试' : '导出帧数与时间线不一致'
    }
  }
  for (let failure = await encode(encoder); failure; failure = await encode(encoder)) {
    // As a card does whose memory a model fills meanwhile. The next starts over, as it cannot go on with another's film.
    encoder = await choose(encoder)
    if (!encoder) throw new KernelError('unavailable', failure)
  }
  await writeFile(
    join(options.dir, 'parts.txt'),
    parts.map(({ frames }, n) => `file part-${n}.mp4\nduration ${number(seconds(frames, cut.fps))}\n`).join(''),
  )
  /** Runs `args`, whose inputs from `first` on are the files of `group`. */
  const mix = (group: Layer[], first: number, args: string[]) =>
    ffmpeg(args, [...Array<string>(first).fill(''), ...group.map(({ what }) => what)]).catch(async (error: unknown) => {
      if (error instanceof KernelError) throw error
      throw (await unreadable(group.map(({ what, path }) => ({ what, args: ['-i', path, '-map', '0:a:0'] })))) ?? error
    })
  const files = (group: Layer[]) => group.flatMap(({ path }) => ['-i', path])
  for (let n = 0; layers.length > OPEN_SOUNDS; n++) {
    const group = layers.splice(0, OPEN_SOUNDS)
    // Not the first one's: a mix made before starts where its own earliest does.
    const start = Math.min(...group.map((layer) => layer.start))
    const path = `sound-${n}.wav`
    // In floats, which keep what is louder than a file can hold until the last of the mix.
    await mix(group, 0, [...files(group), '-filter_complex', mixOf(group, cut, 0, start), '-map', '[mix]', '-c:a', 'pcm_f32le', path])
    layers.push({ what: '声音', path, filters: [], start, end: Math.max(...group.map((layer) => layer.end)) })
  }
  // The film is written beside its parts, and is as large as they are.
  const sizes = await Promise.all(parts.map((_, n) => stat(join(options.dir, `part-${n}.mp4`))))
  await options.room?.(sizes.reduce((sum, { size }) => sum + size, 0))
  const embedded = options.captions === 'embedded' && srt !== ''
  await mix(layers, 1, [
    ...['-f', 'concat', '-i', 'parts.txt', ...files(layers)],
    ...(embedded ? ['-i', captions] : []),
    ...['-map', '0:v', '-c:v', 'copy'],
    ...(layers.length ? ['-filter_complex', mixOf(layers, cut, 1), '-map', '[mix]', '-c:a', audioEncoder!] : ['-an']),
    ...(embedded ? ['-map', `${1 + layers.length}:0`, '-c:s', options.format === 'mp4' ? 'mov_text' : 'webvtt'] : []),
    // Those of a clip or a sound, with its names for them, are not the film's.
    ...['-map_chapters', '-1'],
    ...(options.format === 'mp4'
      ? // An MP4 takes a key of no known meaning, as the label's is, only with the second flag.
        ['-movflags', options.label === undefined ? '+faststart' : '+faststart+use_metadata_tags']
      : // A WebM's tracks get random numbers otherwise, and the same film would never be the same file.
        ['-fflags', '+bitexact']),
    ...(options.label === undefined ? [] : ['-metadata', `AIGC=${options.label}`]),
    ...['-t', number(duration), `film.${options.format}`],
  ])
  options.progress?.((1 + PICTURE) / 2)
  // Together they are as large as the film, and looking through that takes a while.
  await Promise.all(parts.map((_, n) => rm(join(options.dir, `part-${n}.mp4`))))
  const output = join(options.dir, `film.${options.format}`)
  const inspection = await inspect(options.runtime, output, options.dir, options.signal)
  if (inspection.width !== cut.width || inspection.height !== cut.height) throw new KernelError('unavailable', '导出分辨率与剪辑设置不一致')
  if (Math.abs(inspection.fps - cut.fps) > 0.001) throw new KernelError('unavailable', '导出帧率与剪辑设置不一致')
  if (Math.abs(inspection.frames - check.durationFrames) > 1) throw new KernelError('unavailable', '导出帧数与时间线不一致')
  const soundEnd = seconds(Math.max(0, ...layers.map((layer) => layer.end)), cut.fps)
  if (inspection.soundEnd < soundEnd - 1 / cut.fps) throw new KernelError('unavailable', '导出声音与时间线不一致')
  if (Math.abs(inspection.duration - duration) > 1 / cut.fps + 0.001) {
    inspection.warnings.push({ code: 'duration-drift', message: '导出时长与时间线不一致，请检查后再发布' })
  }
  for (const what of incomplete) inspection.warnings.push({ code: 'incomplete-media', message: `${what}的文件不完整，请检查后再发布` })
  // The check before the export may have promised H.264.
  if (options.format === 'mp4' && encoder.codec === 'AV1')
    inspection.warnings.push({ code: 'encoder', message: '视频使用 AV1 编码，旧设备可能无法播放' })
  return { output, ...(options.captions === 'srt' && srt ? { captions } : {}), inspection }
}
