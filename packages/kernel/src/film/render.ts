/** Local, deterministic FFmpeg export. The route resolves every asset before this boundary. */
import { access, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CancelSignal, ProcessService } from '@picreation/plugin-api'
import { cornerMark } from '../label/mark'
import { loadSharp } from '../loadSharp'
import { within } from '../processes'
import {
  audible,
  captionLines,
  cutSchema,
  CAPTION_HEIGHT,
  captionFoot,
  clipAt,
  endOf,
  fadeFrames,
  ownSounds,
  pictureLength,
  playedCut,
  shortBy,
  sourceEnd,
  type Cut,
  type PlayedCaption,
  type PlayedClip,
  type PlayedCut,
  type PlayedSound,
  type SourceWindow,
} from '../shared/timeline'
import type { CaptionExport, ExportFormat, FilmIssue, FilmPreflight } from '../shared/filmExport'
import { NO_ROOM } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { lengthText } from '../shared/shotLength'
import { srtBlock } from '../shared/srt'
import { captionFont, lettersLacking, type CaptionFont } from './captionFont'
import { VIDEO_ENCODERS, type VideoEncoder } from './encoders'
import { ENDS_MS, untilStopped } from './jobs'
import { equal } from '@picreation/core'
import { identity } from '../shared/motion'
import { neutralGrade } from '../shared/finish'
import { sourceStart } from '../shared/retime'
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
  code: 'black' | 'silence' | 'duration-drift' | 'encoder' | 'incomplete-media' | 'caption-size' | 'caption-height'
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
  /** The decoder presents this video with width and height exchanged. */
  quarterTurn: boolean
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
  clip: PlayedClip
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
  sound: PlayedSound
  path: string
  mono: boolean
}

const number = (value: number): string => {
  if (!Number.isFinite(value)) throw new Error('无效的时间线数值')
  return String(Math.round(value * 1_000_000) / 1_000_000)
}
const seconds = (frames: number, fps: number): number => frames / fps
const clipNamed = (clip: PlayedClip): string => `镜头「${clip.name}」`
const soundNamed = (sound: PlayedSound): string => `声音「${sound.source.name}」`
const dissolveFrames = (clip: PlayedClip): number => (clip.transition === 'dissolve' ? Math.min(clip.transitionFrames, clip.frames) : 0)

/** The cut's picture timing is authoritative: effects never silently shorten a clip. */
export function renderedFrames(cut: Pick<Cut, 'clips'>): number {
  return pictureLength(cut)
}

/** Long enough for a card that is waking up; a driver that hangs answers never. */
const TRIAL_MS = 20_000

/**
 * The encoders whose trial hung in the driver, by the list they are in, which is made anew when the FFmpeg in use changes.
 * None is tried again: each trial would leave one more FFmpeg there, which not even a kill ends.
 */
const hung = new WeakMap<readonly string[], Set<VideoEncoder>>()

/** Whether `encoder` works on this computer for a film like `cut`: that FFmpeg lists it says nothing of the card, its driver or its sizes. */
async function works(runtime: FilmRuntime, encoder: VideoEncoder, { width, height, fps }: PlayedCut): Promise<boolean> {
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
function videoEncoder(
  runtime: FilmRuntime,
  format: ExportFormat,
  cut: PlayedCut,
  failed?: VideoEncoder,
): Promise<VideoEncoder | undefined> {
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

function checkStop(signal: CancelSignal | undefined): void {
  if (signal?.aborted) throw new KernelError('refused', '已取消')
}

/** Whether FFmpeg can draw captions, which one built without libass cannot, as Homebrew's is. Asked, it says so and exits with 0. */
async function drawsCaptions(runtime: FilmRuntime, signal?: CancelSignal): Promise<boolean> {
  const said: string[] = []
  await run(runtime, ['-h', 'filter=subtitles'], { signal, onLine: (_stream, line) => said.push(line) })
  return !said.some((line) => line.startsWith('Unknown filter'))
}

async function lackingIn(text: string, runtime: FilmRuntime, signal?: CancelSignal) {
  checkStop(signal)
  const dir = await mkdtemp(join(tmpdir(), 'picreation-letters-'))
  try {
    return await lettersLacking(text, dir, (args) => run(runtime, args, { cwd: dir, signal }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The clips' own sounds that nothing is heard of: their clip shows a still, or a video without a sound, as a new take may be. */
async function silentSounds(cut: Cut, resolve: ResolveFilmAsset, runtime: FilmRuntime, signal?: CancelSignal): Promise<string[]> {
  const own = ownSounds(cut).filter(({ track }) => audible(cut, track))
  const silent = new Set<string | undefined>([undefined])
  for (const asset of new Set(own.flatMap(({ source }) => source?.asset ?? []))) {
    checkStop(signal)
    const path = await resolve(asset)
    if (path && (await probe(runtime, path, signal))?.audio === false) silent.add(asset)
  }
  return own.flatMap(({ id, source }) => (silent.has(source?.asset) ? id : []))
}

const MULTITRACK = '当前版本无法完整渲染此剪辑，请用支持多轨渲染的 PiCreation 版本打开项目后导出'

function needsMultitrack(cut: PlayedCut, captions?: CaptionExport) {
  const styled = (style: PlayedCaption['style']) => style && Object.keys(style).length
  const edited = ({ keyframes, master, spatial, retime }: PlayedClip | PlayedSound) =>
    keyframes?.length ||
    (master && (master.gain !== 1 || master.denoise || master.enhance || master.duck?.length)) ||
    (spatial && (spatial.pan || spatial.distance || spatial.keys?.length)) ||
    (retime && (retime.reverse || retime.freeze || retime.curve || retime.preservePitch === false))
  return (
    !!cut.overlays?.length ||
    cut.adjustments?.some((layer) => !layer.disabled && layer.effects.some((effect) => !effect.disabled)) ||
    cut.clips.some(
      (clip) =>
        edited(clip) ||
        (clip.transform && !equal(clip.transform, identity)) ||
        (clip.grade && !equal(clip.grade, neutralGrade)) ||
        clip.effects?.some((effect) => !effect.disabled) ||
        (clip.blend && clip.blend !== 'normal') ||
        (clip.transition !== 'cut' && clip.transition !== 'fade' && clip.transition !== 'dissolve'),
    ) ||
    cut.sounds.some((sound) => edited(sound) && audible(cut, sound.track)) ||
    cut.captions.some(
      ({ lane, style, animation, timings, positions }) =>
        lane || (captions !== 'none' && (styled(cut.captionStyle) || styled(style) || animation || timings?.length || positions?.length)),
    )
  )
}

/** Checks timeline geometry and only resolves opaque asset ids; paths never enter the timeline. */
export async function preflightCut(
  cutInput: Cut,
  resolve: ResolveFilmAsset,
  options?: { format?: ExportFormat; captions?: CaptionExport; runtime?: FilmRuntime; signal?: CancelSignal | undefined },
): Promise<FilmPreflight> {
  const { signal, runtime } = options ?? {}
  checkStop(signal)
  const cut = playedCut(cutSchema.parse(cutInput))
  const durationFrames = renderedFrames(cut)
  if (needsMultitrack(cut, options?.captions)) return { durationFrames, errors: [{ code: 'encoder', message: MULTITRACK }], warnings: [] }
  const errors: FilmIssue[] = []
  const warnings: FilmIssue[] = []
  const { clips } = cut
  const sounds = cut.sounds.filter((sound) => audible(cut, sound.track))
  if (!clips.length || !durationFrames) errors.push({ code: 'empty-picture', message: '没有可导出的画面' })
  const format = options?.format ?? 'mp4'
  // Only the encoder trial is shared with other callers; every other process belongs to this check.
  const encoder = runtime && (await untilStopped(() => videoEncoder(runtime, format, cut), signal))
  if (options?.runtime && !encoder) errors.push({ code: 'encoder', message: '没有可用的视频编码器' })
  if (format === 'mp4' && encoder?.codec === 'AV1')
    warnings.push({ code: 'encoder', message: '没有可用的 H.264 编码器，将使用 AV1，旧设备可能无法播放' })
  if (options?.runtime && sounds.length && !audioEncoderFor(format, options.runtime.encoders)) {
    errors.push({ code: 'encoder', message: '没有可用的音频编码器' })
  }
  const burned = options?.captions === 'burn' && options.runtime ? captionLines(cut) : undefined
  if (options?.runtime && burned?.length) {
    if (await drawsCaptions(options.runtime, signal)) {
      const { lacking, most } = await lackingIn(burned.map(({ text }) => text).join('\n'), options.runtime, signal)
      if (most) errors.push({ code: 'caption-font', message: '没有能显示这些字幕的字体，请安装后重试，或改用「内嵌字幕」' })
      else if (lacking.length) warnings.push({ code: 'caption-font', message: `没有字体能显示「${lacking.slice(0, 6).join('')}」` })
    } else errors.push({ code: 'caption-burn', message: '当前 FFmpeg 不支持烧录字幕，请改用「内嵌字幕」或「单独 SRT」' })
  }
  for (const [index, clip] of clips.entries()) {
    checkStop(signal)
    if (!clip.source) {
      errors.push({ code: 'empty-clip', message: '镜头没有媒体', item: clip.id })
      continue
    }
    if (clip.source.kind === 'audio') {
      errors.push({ code: 'empty-clip', message: '镜头媒体没有画面', item: clip.id })
      continue
    }
    if (!(await resolve(clip.source.asset))) errors.push({ code: 'missing-media', message: '找不到镜头媒体', item: clip.id })
    const short = shortBy(clip, cut.fps)
    if (short === clip.frames) errors.push({ code: 'source-range', message: '截取范围在素材之外', item: clip.id })
    else if (short) {
      const message = `素材比镜头短 ${lengthText(short / cut.fps)}，最后一帧会停住`
      warnings.push({ code: 'source-range', message, item: clip.id })
    }
    const maximumTransition =
      clip.transition === 'fade'
        ? Math.min(Math.floor(clip.frames / 2), clips[index - 1] ? Math.floor(clips[index - 1]!.frames / 2) : Infinity)
        : clip.frames
    if (clip.transition !== 'cut' && clip.transitionFrames > maximumTransition) {
      warnings.push({ code: 'transition-clamped', message: '转场长度超过镜头，已按可用长度处理', item: clip.id })
    }
  }
  checkStop(signal)
  for (const caption of options?.captions === 'none' ? [] : cut.captions) {
    if (!caption.text.trim()) {
      warnings.push({ code: 'empty-caption', message: '空字幕不会导出', item: caption.id })
      continue
    }
    if (caption.start + caption.frames > durationFrames)
      errors.push({ code: 'caption-overflow', message: '字幕超出画面', item: caption.id })
    if (options?.captions && caption.review) warnings.push({ code: 'caption-review', message: '字幕待复核', item: caption.id })
  }
  for (const sound of sounds) {
    checkStop(signal)
    if (sound.source.kind === 'image') {
      errors.push({ code: 'missing-media', message: '声音媒体没有音频', item: sound.id })
      continue
    }
    if (!(await resolve(sound.source.asset))) errors.push({ code: 'missing-media', message: '找不到声音媒体', item: sound.id })
    if (sound.start + sound.frames > durationFrames) {
      errors.push({ code: 'audio-overflow', message: '声音超出画面', item: sound.id })
    }
  }
  // Another take was chosen for the picture, which is no reason not to export.
  for (const item of runtime ? await silentSounds(cutInput, resolve, runtime, signal) : [])
    warnings.push({ code: 'sound-review', message: '声音待复核：画面没有原声', item })
  checkStop(signal)
  if (cut.sounds.length && !sounds.length) {
    warnings.push({ code: 'muted-sound', message: '全部声音轨已静音' })
  }
  return { durationFrames, ...(encoder ? { codec: encoder.codec } : {}), errors, warnings }
}

/** Moving a clip shifts its captions in time without changing their stored order. Keep ties in stacking order. */
export const srtOf = (cut: PlayedCut): string =>
  srtFor(
    captionLines(cut).sort((a, b) => a.start - b.start),
    cut.fps,
  )

function srtFor(lines: readonly Pick<PlayedCaption, 'start' | 'frames' | 'text'>[], fps: number): string {
  return lines.map(({ start, frames, text }, i) => srtBlock(i, seconds(start, fps), seconds(start + frames, fps), text)).join('\n')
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

export const diskFull = (cause?: unknown) => new KernelError('unavailable', NO_ROOM, { cause })

/** Runs FFmpeg, and answers what it wrote to stderr, where its filters report. */
async function run(
  runtime: FilmRuntime,
  args: string[],
  options: { cwd?: string; signal?: CancelSignal | undefined; onLine?: (stream: 'stdout' | 'stderr', line: string) => void } = {},
): Promise<string[]> {
  checkStop(options.signal)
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
    throw new KernelError('unavailable', 'FFmpeg 无法启动，请重试', { cause: error })
  })
  checkStop(options.signal)
  if (ended.code === 0) return report
  if (report.some((line) => line.includes('No space left on device'))) throw diskFull()
  throw new Error(`FFmpeg: ${ended.tail.at(-1) ?? `exit code ${ended.code}`}`)
}

/**
 * Whether a sound of a cut at `fps` plays more than its file has. The length of a video may be when its last frame begins
 * (mediaLength.ts), which shows for one more of its own frames.
 */
const goesPast = (item: SourceWindow, file: Probe, fps: number): boolean =>
  seconds(sourceEnd(item), fps) > file.duration + 1 / Math.min(fps, file.fps || fps)

/** `5.04`, or `00:00:05.04` as WebM says it. */
const secondsOf = (time: string): number => time.split(':').reduce((total, part) => total * 60 + Number(part), 0)

/** What ffprobe says of a file, with its frames counted if `count`; undefined when it cannot read the file. */
export async function probe(runtime: FilmRuntime, path: string, signal?: CancelSignal, count = false): Promise<Probe | undefined> {
  checkStop(signal)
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
  checkStop(signal)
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
      tags?: { DURATION?: string; rotate?: string }
      side_data_list?: { rotation?: number }[]
    }[]
  }
  const video = value.streams?.find((stream) => stream.codec_type === 'video')
  const audio = value.streams?.find((stream) => stream.codec_type === 'audio')
  const duration = Number(value.format?.duration ?? video?.duration)
  if (!(duration > 0)) return
  const frames = Number(video?.nb_read_frames)
  const rotation = video?.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? Number(video?.tags?.rotate ?? 0)
  const [rateNumerator, rateDenominator] = (video?.avg_frame_rate ?? '').split('/').map(Number)
  return {
    duration,
    pictureEnd: Number(video?.duration ?? 0),
    quarterTurn: Math.abs(rotation % 180) === 90,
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
function atempo(speed: number): string[] {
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
const seekOf = (clip: PlayedClip, cut: PlayedCut): number => Math.floor(seconds(sourceStart(clip), cut.fps))

/** What FFmpeg reads for a clip's pictures: of a video no more than from the last key picture before the clip on. */
const inputOf = ({ clip, path }: ClipInput, cut: PlayedCut): string[] =>
  clip.source!.kind === 'image'
    ? ['-framerate', String(cut.fps), '-i', path]
    : ['-threads', '1', '-noaccurate_seek', '-ss', String(seekOf(clip, cut)), '-i', path]

/**
 * A video's pictures at the film's frames, each the last whose time has come, as a player shows them. A recording may give
 * none for as long as nothing moves, so what stands at the in-point is often from before it.
 */
function videoFrames({ clip, hold }: ClipInput, cut: PlayedCut): string[] {
  // A millisecond early: WebM rounds its times to one, and a picture just too late for its frame would be left out for good.
  const start = seconds(sourceStart(clip), cut.fps) - seekOf(clip, cut) + 0.001
  return [
    'settb=AVTB',
    `tpad=stop_mode=clone:stop_duration=${number(seconds(hold * clip.speed, cut.fps))}`,
    `setpts=(PTS-${number(start)}/TB)/${number(clip.speed)}`,
    `fps=${cut.fps}:start_time=0:round=up`,
    `trim=end_frame=${clip.frames}`,
  ]
}

/** A clip's pictures as the film shows them, `clip.frames` of them exactly. */
function clipPictures(input: ClipInput, cut: PlayedCut): string[] {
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
const soundFrom = (start: number, length: number): string[] => [
  `atrim=start=${number(start)}:duration=${number(length)}`,
  `asetpts=PTS-${number(start)}/TB`,
  'aresample=async=1:first_pts=0',
]

const clipSound = (item: PlayedClip | PlayedSound, cut: PlayedCut): string[] => [
  ...soundFrom(seconds(sourceStart(item), cut.fps), seconds(item.frames * item.speed, cut.fps)),
  ...atempo(item.speed),
  `volume=${number(item.volume)}`,
]

function trackSound(sound: PlayedSound, cut: PlayedCut): string[] {
  const filters = clipSound(sound, cut)
  if (sound.fadeIn) filters.push(`afade=t=in:st=0:d=${number(seconds(Math.min(sound.fadeIn, sound.frames), cut.fps))}`)
  if (sound.fadeOut)
    filters.push(
      `afade=t=out:st=${number(seconds(Math.max(0, sound.frames - sound.fadeOut), cut.fps))}:d=${number(seconds(Math.min(sound.fadeOut, sound.frames), cut.fps))}`,
    )
  return filters
}

/** FFmpeg converts SRT to ASS at this height. Pixel values would scale twice on HD exports. */
const SCRIPT_HEIGHT = 288

/** How tall a line of the cut's captions is drawn, in percent of the picture. */
const lineOf = (cut: PlayedCut, font: CaptionFont | undefined): number => (cut.captionSize ?? 4.4) * (font?.line ?? 1)

/** Captions that end `foot` percent of the picture above its foot. */
function captionStyle(cut: PlayedCut, font: CaptionFont | undefined, foot: number): string {
  const size = number((lineOf(cut, font) * SCRIPT_HEIGHT) / 100)
  const name = font?.name === undefined ? '' : `Fontname=${font.name},`
  return `${name}Fontsize=${size},MarginV=${Math.floor((foot * SCRIPT_HEIGHT) / 100)},Alignment=2,Bold=1,Outline=1,Shadow=0.5`
}

/** A caption file of the export's folder, and the style it is drawn in. */
interface Burnt {
  file: string
  style: string
}

/**
 * The captions of `cut` as `ffmpeg` is to draw them in the folder `dir`, a file for each height they stand at: some may be
 * too tall for the one the person set (`captionFoot`). How many lines each takes only FFmpeg knows, which breaks them, so
 * where some might be too tall it draws each once. `sure` is false when it cannot tell.
 */
async function burntCaptions(
  cut: PlayedCut,
  font: CaptionFont | undefined,
  dir: string,
  written: (srt: string) => string,
  ffmpeg: (args: string[]) => Promise<string[] | undefined>,
): Promise<{ burn: Burnt[]; sure: boolean }> {
  const height = cut.captionHeight ?? CAPTION_HEIGHT
  const line = lineOf(cut, font)
  const lines = captionLines(cut)
  const asSet = { burn: [{ file: 'captions.srt', style: captionStyle(cut, font, height) }], sure: true }
  // No letter is much wider than its em, nor a line than nine tenths of the picture.
  const letters = (0.9 * 100 * cut.width) / (1.1 * (cut.captionSize ?? 4.4) * cut.height)
  const most = ({ text }: PlayedCaption) => text.split('\n').reduce((sum, part) => sum + Math.max(1, Math.ceil(part.length / letters)), 0)
  // Those shown at once stand on each other.
  const stacks: PlayedCaption[][] = []
  let end = 0
  for (const caption of lines.toSorted((a, b) => a.start - b.start)) {
    if (stacks.length && caption.start < end) stacks.at(-1)!.push(caption)
    else stacks.push([caption])
    end = Math.max(end, caption.start + caption.frames)
  }
  const tall = (stack: PlayedCaption[], rows: (caption: PlayedCaption) => number) => stack.reduce((sum, one) => sum + rows(one), 0) * line
  if (stacks.every((stack) => height + tall(stack, most) <= 100)) return asSet
  await writeFile(
    join(dir, 'rows.srt'),
    written(
      srtFor(
        lines.map(({ text }, start) => ({ start, frames: 1, text })),
        1,
      ),
    ),
    'utf8',
  )
  const width = 2 * Math.round((SCRIPT_HEIGHT * cut.width) / cut.height / 2)
  const report = await ffmpeg([
    ...['-nostats', '-f', 'lavfi', '-i', `color=black:s=${width}x${SCRIPT_HEIGHT}:r=1:d=${lines.length}`],
    ...['-vf', `subtitles=filename=rows.srt:force_style='${captionStyle(cut, font, 0)}',bbox=min_val=60`, '-f', 'null', '-'],
  ])
  if (!report) return { ...asSet, sure: false }
  const tops = new Map(
    report.flatMap((said) => {
      const [, n, top] = /bbox.* n:(\d+) .* y1:(\d+) /.exec(said) ?? []
      return top === undefined ? [] : [[lines[Number(n)], Number(top)] as const]
    }),
  )
  const rows = (caption: PlayedCaption) => Math.ceil(((SCRIPT_HEIGHT - (tops.get(caption) ?? SCRIPT_HEIGHT)) * 100) / SCRIPT_HEIGHT / line)
  const files = Map.groupBy(stacks, (stack) => captionStyle(cut, font, captionFoot(height, tall(stack, rows))))
  const burn = [...files].map(([style, group], i) => ({ file: `captions-${i}.srt`, style, group }))
  for (const { file, group } of burn) await writeFile(join(dir, file), written(srtFor(group.flat(), cut.fps)), 'utf8')
  return { burn: burn.map(({ file, style }) => ({ file, style })), sure: true }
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

function partOf(clips: PlayedClip[], from: number, to: number): Part {
  const start = clips[from]!.start
  return { from, to, start, frames: endOf(clips[to - 1]!) - start }
}

/** The film's clips in parts of about the same number each, so that none is left with a frame or two. */
function partsOf(clips: PlayedClip[]): Part[] {
  const count = Math.ceil(clips.length / OPEN_CLIPS)
  const edge = (n: number) => Math.round((n * clips.length) / count)
  return Array.from({ length: count }, (_, n) => partOf(clips, edge(n), edge(n + 1)))
}

/** For how many seconds a film shows 「AI 生成」, from its first frame on. GB 45438—2025 asks for two. */
const MARK_SECONDS = 3

/** A part opening on a dissolve needs the last frame of the previous clip. */
const firstRead = ({ from }: Part, cut: PlayedCut) => (from > 0 && dissolveFrames(cut.clips[from]!) ? from - 1 : from)

/** The filters that make `[picture]` from `read`, including the film's captions and mark. */
function pictureOf(
  read: ClipInput[],
  part: Part,
  cut: PlayedCut,
  encoder: VideoEncoder | undefined,
  { burn, mark }: { burn: readonly Burnt[]; mark: boolean },
): string {
  const first = firstRead(part, cut)
  const lead = first < part.from
  const graph = read.map((input, i) => {
    const { clip } = input
    const filters = clipPictures(input, cut)
    if (lead && i === 0) filters.push(`trim=start_frame=${clip.frames - 1}`, 'setpts=PTS-STARTPTS')
    else {
      const fadeIn = fadeFrames(clip, cut.clips[first + i - 1])
      const fadeOut = fadeFrames(cut.clips[first + i + 1], clip)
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
    ...(burn.length
      ? [
          `setpts=PTS+${part.start}/(${cut.fps}*TB)`,
          ...burn.map(({ file, style }) => `subtitles=filename=${file}:force_style='${style}'`),
          'setpts=PTS-STARTPTS',
        ]
      : []),
    encoder?.upload?.filter ?? 'null',
  ]
  graph.push(`[${label}]${finish.join(',')}[picture]`)
  return graph.join(';')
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
function layersOf(clips: ClipInput[], sounds: SoundInput[], cut: PlayedCut): Layer[] {
  const layers: Layer[] = []
  const add = (what: string, path: string, mono: boolean, start: number, frames: number, filters: string[]) => {
    // A film is in stereo, whichever sound starts it. FFmpeg would share one channel out between two, a player plays it in both.
    const stereo = mono ? 'pan=stereo|c0=c0|c1=c0' : 'aformat=channel_layouts=stereo'
    // Silent where its file ends early, so that a film whose sound ends before it should has lost some.
    const whole = `apad=whole_dur=${number(seconds(frames, cut.fps))}`
    layers.push({ what, path, filters: [...filters, stereo, whole], start, end: start + frames })
  }
  for (const { clip, path, audio, mono } of clips)
    if (audio && audible(cut, 'dialogue')) add(clipNamed(clip), path, mono, clip.start, clip.frames, clipSound(clip, cut))
  for (const { sound, path, mono } of sounds) add(soundNamed(sound), path, mono, sound.start, sound.frames, trackSound(sound, cut))
  return layers.sort((a, b) => a.start - b.start)
}

/**
 * The filters that mix `layers`, which FFmpeg reads from its input `first` on, into `[mix]`, the film's sound from frame
 * `start`, silent after the last of them for as long as `whole` seconds.
 */
function mixOf(layers: Layer[], cut: PlayedCut, first = 0, start = 0, whole?: number): string {
  const graph = layers.map((layer, i) => {
    const delay = `aresample=48000,adelay=${Math.round(seconds(layer.start - start, cut.fps) * 48_000)}S:all=1`
    return `[${first + i}:a]${[...layer.filters, delay].join(',')}[a${i}]`
  })
  const inputs = layers.map((_, i) => `[a${i}]`).join('')
  // Timed by its samples: `adelay` may send its silence without a time, and `amix` passes on the times of its first input.
  graph.push(
    `${inputs}amix=inputs=${layers.length}:duration=longest:normalize=0${whole === undefined ? '' : `,apad=whole_dur=${number(whole)}`},asetpts=N/SR/TB[mix]`,
  )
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

async function readClips(options: RenderFilm, cut: PlayedCut, played: PlayedClip[]): Promise<ClipInput[]> {
  const clips: ClipInput[] = []
  for (const clip of played) {
    checkStop(options.signal)
    if (!clip.source || clip.source.kind === 'audio') throw new KernelError('invalid', `${clipNamed(clip)}没有画面`)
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
    const start = seconds(sourceStart(clip), cut.fps)
    if (start >= source.duration) throw new KernelError('invalid', `${clipNamed(clip)}的截取范围在素材之外`)
    const own = Math.floor(((source.pictureEnd - start) / clip.speed) * cut.fps)
    // One more, for a rounding. A file that gives less than it says it holds is damaged.
    const hold = Math.max(0, clip.frames - own) + 1
    const { audio, mono } = source
    clips.push({ clip, path, audio, mono, hold, hd: !source.tagged && source.height >= 720, alpha: false })
  }
  return clips
}

async function overlays(options: RenderFilm, cut: PlayedCut) {
  if (options.mark)
    await (
      await loadSharp()
    )(cornerMark(cut.width, cut.height, 'top'))
      .png()
      .toFile(join(options.dir, 'mark.png'))
  const srt = srtOf(cut)
  const captions = join(options.dir, 'captions.srt')
  const written = (lines: string) => withoutMarkup(lines, options.captions, options.format)
  const text = options.captions === 'srt' ? srt : written(srt)
  if (options.captions !== 'none' && srt) await writeFile(captions, text, 'utf8')
  const burnt = options.captions === 'burn' && srt !== ''
  const draw = (args: string[]) => run(options.runtime, args, { cwd: options.dir, signal: options.signal })
  const font = burnt ? await captionFont(text, options.dir, draw) : undefined
  const { burn, sure } = burnt
    ? await burntCaptions(cut, font, options.dir, written, (args) =>
        draw(args).catch((error: unknown) => {
          if (options.signal?.aborted || error instanceof KernelError) throw error
          return undefined
        }),
      )
    : { burn: [], sure: true }
  return { srt, captions, burnt, font, burn, sure }
}

/**
 * Samples the export's picture before encoding. Each dissolve holds the preceding composite, except across an
 * encoding boundary where the export reads just the preceding clip. Unrelated media need not be ready.
 */
export async function renderStills(options: RenderFilm, frames: number[]): Promise<string[]> {
  const cut = playedCut(options.cut)
  if (needsMultitrack(cut, options.captions)) throw new KernelError('invalid', MULTITRACK)
  const { burn } = await overlays(options, cut)
  const paths: string[] = []
  const parts = partsOf(cut.clips)
  const chainStart = (frame: number) => {
    const index = cut.clips.indexOf(clipAt(cut.clips, frame)!)
    const { from } = parts.find(({ to }) => to > index)!
    let first = index
    while (first > from && dissolveFrames(cut.clips[first]!)) first--
    return first
  }
  for (const [from, requested] of Map.groupBy(frames, chainStart)) {
    checkStop(options.signal)
    const last = clipAt(cut.clips, requested.at(-1)!)!
    const part = partOf(cut.clips, from, cut.clips.indexOf(last, from) + 1)
    const read = await readClips(options, cut, cut.clips.slice(firstRead(part, cut), part.to))
    const graph = pictureOf(read, part, cut, undefined, { burn, mark: !!options.mark })
    const select = requested.map((frame) => `eq(n,${frame - part.start})`).join('+')
    await run(
      options.runtime,
      [
        ...read.flatMap((input) => inputOf(input, cut)),
        '-filter_complex',
        `${graph};[picture]select='${select}'[stills]`,
        '-map',
        '[stills]',
        '-fps_mode',
        'passthrough',
        '-frames:v',
        String(requested.length),
        '-start_number',
        String(paths.length),
        'frame-%d.png',
      ],
      { cwd: options.dir, signal: options.signal },
    )
    for (let i = 0; i < requested.length; i++) paths.push(join(options.dir, `frame-${paths.length}.png`))
  }
  return paths
}

/** The part of an export its picture takes; adding the sound and checking the file share the rest. */
const PICTURE = 0.9

/**
 * Renders a validated cut below its private temporary directory. The output filename and every filter argument are
 * renderer-controlled; source paths only occupy FFmpeg's argv input positions.
 */
export async function renderCut(options: RenderFilm): Promise<RenderedFilm> {
  const cut = playedCut(cutSchema.parse(options.cut))
  const check = await preflightCut(options.cut, options.resolve, options)
  const choose = (failed?: VideoEncoder) => untilStopped(() => videoEncoder(options.runtime, options.format, cut, failed), options.signal)
  if (check.errors.length) throw new KernelError('invalid', check.errors.map((issue) => issue.message).join('；'))
  let encoder = await choose()
  if (!encoder) throw new KernelError('unavailable', '没有可用的视频编码器')
  await mkdir(options.dir, { recursive: true })
  const clips = await readClips(options, cut, cut.clips)
  const sounds: SoundInput[] = []
  const silent = check.warnings.flatMap(({ code, item }) => (code === 'sound-review' ? item : []))
  /** The clips' own sounds, which end with their files as the clips do. */
  const own = new Set(options.cut.sounds.flatMap(({ id, source }) => (source ? [] : id)))
  for (const sound of cut.sounds.filter(({ id, track }) => audible(cut, track) && !silent.includes(id))) {
    checkStop(options.signal)
    const path = await options.resolve(sound.source.asset)
    if (!path) throw new KernelError('not-found', `${soundNamed(sound)}找不到媒体`)
    const source = await probe(options.runtime, path, options.signal)
    if (!source) throw new KernelError('unavailable', `${soundNamed(sound)}无法读取`)
    if (!source.audio) throw new KernelError('invalid', `${soundNamed(sound)}没有音频`)
    if (!own.has(sound.id) && goesPast(sound, source, cut.fps)) throw new KernelError('invalid', `${soundNamed(sound)}超过源媒体时长`)
    sounds.push({ sound, path, mono: source.mono })
  }
  const duration = seconds(check.durationFrames, cut.fps)
  const { srt, captions, burnt, font, burn, sure } = await overlays(options, cut)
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
  const parts = partsOf(cut.clips)
  /** Encodes the film's picture with `by`; answers what to say when that failed although every clip can be read. */
  const encode = async (by: VideoEncoder): Promise<string | undefined> => {
    for (const [n, part] of parts.entries()) {
      checkStop(options.signal)
      const read = clips.slice(firstRead(part, cut), part.to)
      const graph = pictureOf(read, part, cut, by, { burn, mark: !!options.mark })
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
    checkStop(options.signal)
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
    ...(layers.length ? ['-filter_complex', mixOf(layers, cut, 1, 0, duration), '-map', '[mix]', '-c:a', audioEncoder!] : ['-an']),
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
  if (layers.length && inspection.soundEnd < duration - 1 / cut.fps) throw new KernelError('unavailable', '导出声音与时间线不一致')
  if (Math.abs(inspection.duration - duration) > 1 / cut.fps + 0.001) {
    inspection.warnings.push({ code: 'duration-drift', message: '导出时长与时间线不一致，请检查后再发布' })
  }
  for (const what of incomplete) inspection.warnings.push({ code: 'incomplete-media', message: `${what}的文件不完整，请检查后再发布` })
  if (burnt && !font) inspection.warnings.push({ code: 'caption-size', message: '读不出字幕字体的尺寸，烧录的字幕可能比预览小' })
  if (!sure) inspection.warnings.push({ code: 'caption-height', message: '部分字幕可能超出画面顶部，请核对' })
  // The check before the export may have promised H.264.
  if (options.format === 'mp4' && encoder.codec === 'AV1')
    inspection.warnings.push({ code: 'encoder', message: '视频使用 AV1 编码，旧设备可能无法播放' })
  return { output, ...(options.captions === 'srt' && srt ? { captions } : {}), inspection }
}
