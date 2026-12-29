/** Local, deterministic FFmpeg export. The route resolves every asset before this boundary. */
import { access, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CancelSignal, ProcessService } from '@picreation/plugin-api'
import { cornerMark } from '../label/mark'
import { loadSharp } from '../loadSharp'
import { within } from '../processes'
import type { ExportWarning } from '../shared/film'
import {
  audible,
  captionLines,
  cutSchema,
  CAPTION_HEIGHT,
  captionFoot,
  endOf,
  filmLength,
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
import {
  exportMedia,
  type CaptionExport,
  type ExportFormat,
  type FilmIssue,
  type FilmPreflight,
  type OutputOptions,
} from '../shared/filmExport'
import { outputOptions } from '../shared/calls/film'
import { voiceEQ, type Master } from '../shared/finish'
import { rateAt, sliceRetime, sourceStart, travel } from '../shared/retime'
import type { Spatial } from '../shared/productionFields'
import { spatialGain } from '../shared/soundSync'
import { NO_ROOM } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { lengthText } from '../shared/shotLength'
import { srtBlock } from '../shared/srt'
import type { HandoffOptions } from '../shared/workprint'
import { captionFont, lettersLacking, type CaptionFont } from './captionFont'
import {
  channel,
  clipPictures,
  decimal as number,
  gainFilter,
  inputOf,
  intersects,
  partsOf,
  pictureOf,
  picturesOf,
  type Burnt,
  type ClipInput,
  type Interval,
} from './composite'
import { styledCaptions } from './styledCaptions'
import { VIDEO_ENCODERS, type VideoEncoder } from './encoders'
import { ENDS_MS, untilStopped } from './jobs'
import { borderScan, readBorders } from './blackBorders'
import { focusCheck, type FocusClip } from './focusCheck'
export type { ExportFormat, FilmPreflight } from '../shared/filmExport'
export type ResolveFilmAsset = (asset: string) => string | undefined | Promise<string | undefined>

export interface FilmRuntime {
  ffmpeg: string
  ffprobe: string
  encoders: readonly string[]
  process: Pick<ProcessService, 'run'>
}

export interface RenderFilm extends OutputOptions {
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
  /** Intermediate renders without a review surface can skip visual analysis. */
  review?: boolean
}

interface BlackInterval {
  start: number
  end: number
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
  /** Display rotation in degrees. The coded width and height above are before FFmpeg autorotates the picture. */
  rotation?: number
  frames: number
  fps: number
  audio: boolean
  /** Whether its sound has one channel. */
  mono: boolean
  /** Where its sound ends, in seconds; 0 without one, or when the file does not say. */
  soundEnd: number
  /** Whether it says by which matrix its colours are coded. */
  tagged: boolean
  /** VP9's separate alpha stream requires the libvpx decoder. */
  alpha: boolean
  pixelFormat?: string
}
interface SoundInput {
  sound: PlayedSound
  path: string
  mono: boolean
}

type AudioRender = Pick<RenderFilm, 'cut' | 'runtime' | 'resolve' | 'dir' | 'signal' | 'room'>
type ClipAudio = Pick<ClipInput, 'clip' | 'path' | 'audio' | 'mono'>
type StemTracks = NonNullable<HandoffOptions['stems']>

const seconds = (frames: number, fps: number): number => frames / fps
const clipNamed = (clip: PlayedClip): string => `镜头「${clip.name}」`
const soundNamed = (sound: PlayedSound): string => `声音「${sound.source.name}」`

/** No transition shortens the sequential picture, and a track can continue beyond it. */
export function renderedFrames(cut: Cut): number {
  return filmLength(playedCut(cut))
}

type Quality = OutputOptions['quality']

/** Use the same settings for the capability trial and the film. Higher quantizers mean lower quality. */
function qualityArgs(encoder: VideoEncoder, cut: PlayedCut, quality: Quality): string[] {
  if (!quality || quality === 'standard') return encoder.args
  const draft = quality === 'draft'
  if (encoder.args.includes('-allow_sw')) {
    // The software VideoToolbox fallback has no constant-quality mode.
    const rate = Math.round(cut.width * cut.height * cut.fps * (draft ? 0.06 : 0.2))
    return [...encoder.args, '-b:v', String(Math.max(64_000, rate))]
  }
  return encoder.args.map((value, i, args) => {
    const flag = args[i - 1]
    if (!flag || !Number.isFinite(Number(value))) return value
    if (flag === '-quality' || flag === '-q:v') return String(Number(value) + (draft ? -20 : 10))
    if (['-cq', '-global_quality', '-qp', '-qp_i', '-qp_p', '-qp_b', '-crf'].includes(flag)) return String(Number(value) + (draft ? 8 : -4))
    return value
  })
}

/** Long enough for a card that is waking up; a driver that hangs answers never. */
const TRIAL_MS = 20_000

/**
 * The encoders whose trial hung in the driver, by the list they are in, which is made anew when the FFmpeg in use changes.
 * None is tried again: each trial would leave one more FFmpeg there, which not even a kill ends.
 */
const hung = new WeakMap<readonly string[], Set<VideoEncoder>>()

/** Whether `encoder` works on this computer for a film like `cut`: that FFmpeg lists it says nothing of the card, its driver or its sizes. */
async function works(runtime: FilmRuntime, encoder: VideoEncoder, cut: PlayedCut, quality: Quality): Promise<boolean> {
  const { width, height, fps } = cut
  if (hung.get(runtime.encoders)?.has(encoder)) return false
  const picture = `color=s=${width}x${height}:r=${fps},${encoder.upload?.filter ?? 'format=yuv420p'}`
  const trial = runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    args: [
      // A computer without the card is no error to log.
      ...['-hide_banner', '-loglevel', 'quiet', ...(encoder.upload?.device ?? []), '-filter_complex', picture],
      // As MP4 asks for it; an encoder that cannot give its header apart only fails there.
      ...['-frames:v', '4', '-c:v', encoder.name, ...qualityArgs(encoder, cut, quality), '-flags', '+global_header', '-f', 'null', '-'],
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
  quality: Quality,
  failed?: VideoEncoder,
): Promise<VideoEncoder | undefined> {
  const known = choices.get(runtime.encoders) ?? new Map<string, Choice>()
  choices.set(runtime.encoders, known)
  const kind = [format, cut.width, cut.height, cut.fps, quality ?? 'standard'].join(' ')
  const before = known.get(kind)
  if (before && !failed && Date.now() < before.until) return before.encoder
  const listed = VIDEO_ENCODERS[format].filter(({ name }) => runtime.encoders.includes(name))
  const choice: Choice = {
    encoder: (async () => {
      for (const encoder of listed.slice(failed ? listed.indexOf(failed) + 1 : 0))
        if (await works(runtime, encoder, cut, quality)) return encoder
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
async function silentSounds(
  cut: Cut,
  resolve: ResolveFilmAsset,
  runtime: FilmRuntime,
  range: Interval,
  signal?: CancelSignal,
): Promise<string[]> {
  const own = ownSounds(cut).filter((sound) => audible(cut, sound.track) && intersects(sound, range))
  const silent = new Set<string | undefined>([undefined])
  for (const asset of new Set(own.flatMap(({ source }) => source?.asset ?? []))) {
    checkStop(signal)
    const path = await resolve(asset)
    if (path && (await probe(runtime, path, signal))?.audio === false) silent.add(asset)
  }
  return own.flatMap(({ id, source }) => (silent.has(source?.asset) ? id : []))
}

interface CheckOptions extends OutputOptions {
  format?: ExportFormat
  captions?: CaptionExport
  runtime?: FilmRuntime
  signal?: CancelSignal | undefined
}

/** Keep media at project time so speed, transitions and motion are unchanged. Subtitle files start at delivery time. */
function delivery(input: Cut, { size, range: selected, captions, signal }: CheckOptions) {
  checkStop(signal)
  const cut = playedCut(cutSchema.parse(input))
  if (size) Object.assign(cut, outputOptions.shape.size.parse(size))
  const total = filmLength(cut)
  const range = selected ?? { start: 0, end: total }
  const media = exportMedia(cut, selected)
  const pictures = picturesOf(cut, media.pictures, range)
  const visible = media.captions.filter((cue) => (cue.lane ? !cut.muted.includes('captions') : captions !== 'none'))
  cut.captions = visible.map((cue) => {
    const start = Math.max(cue.start, range.start)
    return { ...cue, start: start - range.start, frames: Math.min(endOf(cue), range.end) - start }
  })
  // ASS animations run on the original cues, not on trimmed or joined subtitle-file entries.
  const titles = visible.filter((cue) => cue.lane && cue.text.trim())
  const subtitles = captions === 'burn' ? visible.filter((cue) => !cue.lane && cue.frames && cue.text.trim()) : []
  return { cut, total, range, pictures, sounds: media.sounds, titles, subtitles }
}

type Delivery = ReturnType<typeof delivery>

export const hasGain = (clip: PlayedClip | PlayedSound): boolean =>
  !clip.retime?.freeze &&
  clip.master?.gain !== 0 &&
  (clip.keyframes?.some((key) => key.volume !== undefined) ? clip.keyframes.some((key) => !!key.volume) : clip.volume > 0)

/** Checks timeline geometry and only resolves opaque asset ids; paths never enter the timeline. */
export async function preflightCut(cut: Cut, resolve: ResolveFilmAsset, options: CheckOptions = {}): Promise<FilmPreflight> {
  return checkDelivery(delivery(cut, options), cut, resolve, options)
}

async function checkDelivery(
  { cut, total, range, pictures, sounds, titles, subtitles }: Delivery,
  cutInput: Cut,
  resolve: ResolveFilmAsset,
  options: CheckOptions & { pictureOnly?: boolean },
): Promise<FilmPreflight> {
  const { signal, runtime } = options
  const errors: FilmIssue[] = []
  const warnings: FilmIssue[] = []
  const durationFrames = range.end - range.start
  if (!total) return { durationFrames: 0, errors: [{ code: 'empty-picture', message: '没有可导出的片段' }], warnings }
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end > total || durationFrames <= 0)
    return { durationFrames: 0, errors: [{ code: 'source-range', message: '导出范围超出剪辑时长' }], warnings }
  const pictureEnd = pictureLength(cut)
  const format = options.format ?? 'mp4'
  const encodingRuntime = options.pictureOnly ? undefined : runtime
  // Only the encoder trial is shared with other callers; every other process belongs to this check.
  const encoder = encodingRuntime && (await untilStopped(() => videoEncoder(encodingRuntime, format, cut, options.quality), signal))
  if (encodingRuntime && !encoder) errors.push({ code: 'encoder', message: '没有可用的视频编码器' })
  if (format === 'mp4' && encoder?.codec === 'AV1')
    warnings.push({ code: 'encoder', message: '没有可用的 H.264 编码器，将使用 AV1，旧设备可能无法播放' })
  const needsAudio = encodingRuntime && !audioEncoderFor(format, encodingRuntime.encoders)
  let hasAudio = !!sounds.length
  if (runtime && (subtitles.length || titles.length)) {
    if (await drawsCaptions(runtime, signal)) {
      const { lacking, most } = await lackingIn([...subtitles, ...titles].map(({ text }) => text).join('\n'), runtime, signal)
      if (most)
        errors.push({
          code: 'caption-font',
          message: titles.length ? '没有能显示画面文字的字体，请安装后重试' : '没有能显示这些字幕的字体，请安装后重试，或改用「内嵌字幕」',
        })
      else if (lacking.length) warnings.push({ code: 'caption-font', message: `没有字体能显示「${lacking.slice(0, 6).join('')}」` })
    } else
      errors.push({
        code: 'caption-burn',
        message: titles.length
          ? '当前 FFmpeg 不支持烧录画面文字，请安装支持字幕的 FFmpeg'
          : '当前 FFmpeg 不支持烧录字幕，请改用「内嵌字幕」或「单独 SRT」',
      })
  }
  for (const { clip, fadeIn, geometry } of pictures) {
    checkStop(signal)
    if (geometry?.oversized) errors.push({ code: 'encoder', message: '变换后的画面过大，请降低导出分辨率或减小缩放和位移', item: clip.id })
    if (!clip.source) {
      errors.push({ code: 'empty-clip', message: '镜头没有媒体', item: clip.id })
      continue
    }
    if (clip.source.kind === 'audio') {
      errors.push({ code: 'empty-clip', message: '镜头媒体没有画面', item: clip.id })
      continue
    }
    const path = await resolve(clip.source.asset)
    if (!path) errors.push({ code: 'missing-media', message: '找不到镜头媒体', item: clip.id })
    else if (
      runtime &&
      needsAudio &&
      !hasAudio &&
      clip.source.kind === 'video' &&
      audible(cut, 'dialogue') &&
      hasGain(clip) &&
      intersects(clip, range)
    )
      hasAudio = !!(await probe(runtime, path, signal))?.audio
    const short = shortBy(clip, cut.fps)
    if (short === clip.frames) errors.push({ code: 'source-range', message: '截取范围在素材之外', item: clip.id })
    else if (short) {
      const hold = clip.retime?.reverse ? '倒放开头会停在素材尾帧' : '最后一帧会停住'
      const message = `素材比镜头短 ${lengthText(short / cut.fps)}，${hold}`
      warnings.push({ code: 'source-range', message, item: clip.id })
    }
    const maximumTransition = clip.transition === 'fade' ? fadeIn : clip.frames
    if (clip.transition !== 'cut' && clip.transitionFrames > maximumTransition) {
      warnings.push({ code: 'transition-clamped', message: '转场长度超过镜头，已按可用长度处理', item: clip.id })
    }
  }
  checkStop(signal)
  if (needsAudio && hasAudio) errors.push({ code: 'encoder', message: '没有可用的音频编码器' })
  for (const caption of cut.captions) {
    if (!caption.text.trim()) {
      warnings.push({ code: 'empty-caption', message: '空字幕不会导出', item: caption.id })
      continue
    }
    if (range.start + endOf(caption) > pictureEnd)
      warnings.push({ code: 'caption-overflow', message: '文字超出主画面，没有其他画面时将显示黑底', item: caption.id })
    if (options.captions && caption.review) warnings.push({ code: 'caption-review', message: '字幕待复核', item: caption.id })
  }
  if (options.pictureOnly) return { durationFrames, errors, warnings }
  for (const sound of sounds) {
    checkStop(signal)
    if (sound.source.kind === 'image') {
      errors.push({ code: 'missing-media', message: '声音媒体没有音频', item: sound.id })
      continue
    }
    if (!(await resolve(sound.source.asset))) errors.push({ code: 'missing-media', message: '找不到声音媒体', item: sound.id })
    if (Math.min(endOf(sound), range.end) > pictureEnd) {
      warnings.push({ code: 'audio-overflow', message: '声音超出主画面，没有其他画面时将显示黑底', item: sound.id })
    }
  }
  // Another take was chosen for the picture, which is no reason not to export.
  for (const item of runtime ? await silentSounds(cutInput, resolve, runtime, range, signal) : [])
    warnings.push({ code: 'sound-review', message: '声音待复核：画面没有原声', item })
  checkStop(signal)
  if (!sounds.length && cut.sounds.some((sound) => intersects(sound, range))) {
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
  return lines
    .map(({ start, frames, text }, i) => {
      const cue = text.replace(/\r\n?/g, '\n').replace(/\n(?:[^\S\n]*\n)+/g, '\n')
      return srtBlock(i, seconds(start, fps), seconds(start + frames, fps), cue)
    })
    .join('\n')
}

/**
 * `srt` for FFmpeg to draw or to embed. FFmpeg reads it as markup, and leaves out what it takes for a tag, which `<` opens, or
 * for a code, as `\` and `{` do; a character of no width after each of them keeps it text.
 */
function withoutMarkup(srt: string, captions: CaptionExport, format?: ExportFormat): string {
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
  runtime: Pick<FilmRuntime, 'ffmpeg' | 'process'>,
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
      codec_name?: string
      pix_fmt?: string
      width?: number
      height?: number
      nb_read_frames?: string
      duration?: string
      avg_frame_rate?: string
      channels?: number
      color_space?: string
      side_data_list?: { rotation?: number }[]
      tags?: { DURATION?: string; rotate?: string; alpha_mode?: string; ALPHA_MODE?: string }
    }[]
  }
  const video = value.streams?.find((stream) => stream.codec_type === 'video')
  const audio = value.streams?.find((stream) => stream.codec_type === 'audio')
  const duration = Number(value.format?.duration ?? video?.duration)
  if (!(duration > 0)) return
  const frames = Number(video?.nb_read_frames)
  const rotation = video?.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? Number(video?.tags?.rotate)
  const [rateNumerator, rateDenominator] = (video?.avg_frame_rate ?? '').split('/').map(Number)
  return {
    duration,
    pictureEnd: Number(video?.duration ?? 0),
    quarterTurn: Math.abs(rotation % 180) === 90,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    ...(Number.isFinite(rotation) && { rotation }),
    frames: Number.isFinite(frames) ? frames : 0,
    fps: rateNumerator && rateDenominator ? rateNumerator / rateDenominator : 0,
    audio: audio !== undefined,
    mono: audio?.channels === 1,
    soundEnd: secondsOf(audio?.duration ?? audio?.tags?.DURATION ?? '0'),
    tagged: (video?.color_space ?? 'unknown') !== 'unknown',
    alpha: video?.codec_name === 'vp9' && (video.tags?.alpha_mode ?? video.tags?.ALPHA_MODE) === '1',
    ...(video?.pix_fmt && { pixelFormat: video.pix_fmt }),
  }
}

/** A file may supply both the picture and several sounds. Probe it once, checking each edit's own window. */
function mediaReader({ cut, resolve, runtime, signal }: AudioRender) {
  const files = new Map<string, { path: string; source: Probe }>()
  const read = async (asset: string, what: string) => {
    checkStop(signal)
    const known = files.get(asset)
    if (known) return known
    const path = await resolve(asset)
    if (!path) throw new KernelError('not-found', `${what}找不到媒体`)
    const source = await probe(runtime, path, signal)
    if (!source) throw new KernelError('unavailable', `${what}无法读取`)
    const file = { path, source }
    files.set(asset, file)
    return file
  }
  const video = async (clip: PlayedClip, asset: string) => {
    const { path, source } = await read(asset, clipNamed(clip))
    if (!source.width || !source.height) throw new KernelError('invalid', `${clipNamed(clip)}没有画面`)
    if (seconds(sourceStart(clip), cut.fps) >= source.duration) throw new KernelError('invalid', `${clipNamed(clip)}的截取范围在素材之外`)
    const { audio, mono, pictureEnd, width, height } = source
    const turned = source.quarterTurn
    return {
      clip,
      path,
      audio,
      mono,
      pictureEnd,
      hd: !source.tagged && height >= 720,
      alpha: source.alpha,
      width: turned ? height : width,
      height: turned ? width : height,
    }
  }
  const sounds = async (selected: PlayedSound[]) => {
    const inputs: SoundInput[] = []
    // A detached sound ends with the picture's file, which may be a new take without any audio.
    const own = new Set(cut.sounds.flatMap(({ id, source }) => (source ? [] : id)))
    for (const sound of selected) {
      const { path, source } = await read(sound.source.asset, soundNamed(sound))
      if (!source.audio && own.has(sound.id)) continue
      if (!source.audio) throw new KernelError('invalid', `${soundNamed(sound)}没有音频`)
      if (!own.has(sound.id) && goesPast(sound, source, cut.fps)) throw new KernelError('invalid', `${soundNamed(sound)}超过源媒体时长`)
      inputs.push({ sound, path, mono: source.mono })
    }
    return inputs
  }
  return { video, sounds }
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

/**
 * The filters that take `length` seconds of a file's sound from `start` on, silent for as long as it has none there: a
 * recording's microphone may start after its picture.
 */
const soundFrom = (start: number, length: number): string[] => [
  `atrim=start=${number(start)}:duration=${number(length)}`,
  `asetpts=PTS-${number(start)}/TB`,
  'aresample=async=1:first_pts=0',
]

type AudioItem = PlayedClip | PlayedSound

/** Change the sample clock instead of the tempo when the user wants pitch to follow speed. */
function speedFilters(speed: number, pitch: boolean): string[] {
  if (pitch) return atempo(speed)
  return speed === 1 ? [] : ['aresample=48000', `asetrate=${Math.round(48_000 * speed)}`, 'aresample=48000', 'asetpts=N/SR/TB']
}

/** Split each linear ramp into short intervals, pegged to the integral at both ends so timing errors cannot accumulate. */
function rampAudio(item: AudioItem, fps: number): string[] {
  const curve = item.retime!.curve!
  const pitch = item.retime!.preservePitch !== false
  const pieces: { source: number; end: number; samples: number; speed: number }[] = []
  let from = 0
  for (let i = 1; from < item.frames; i++) {
    const to = Math.min(item.frames, curve[i]?.frame ?? item.frames)
    const left = Math.abs(rateAt(item, from))
    const right = Math.abs(rateAt(item, to))
    const change = Math.abs(right - left)
    const seconds = (to - from) / fps
    const resolution = pitch ? 8 : 40
    // The maximum distance between an integrated ramp and its chord is change × duration / 8.
    const timing = Math.sqrt((change * seconds) / (8 * Math.min(left, right) * 0.015))
    const count = Math.max(1, Math.ceil(Math.min(seconds * resolution, Math.max(change * resolution, timing))))
    for (let j = 0; j < count; j++) {
      const start = from + ((to - from) * j) / count
      const stop = from + ((to - from) * (j + 1)) / count
      const source = sampleAt(travel(item, start), fps)
      const end = sampleAt(travel(item, stop), fps)
      const samples = sampleAt(stop, fps) - sampleAt(start, fps)
      pieces.push({ source, end, samples, speed: Math.abs(rateAt(item, (start + stop) / 2)) })
    }
    from = to
  }
  if (pieces.length === 1) return speedFilters(pieces[0]!.speed, pitch)
  // Repeated atempo commands drift badly through silence. Pin each interval to its sample clock instead,
  // feeding the stretcher lookahead and overlapping neighbouring windows to avoid cutting their waveforms.
  const overlap = pitch ? Math.min(480, ...pieces.map(({ samples }) => Math.floor(samples / 2))) : 0
  const graph = [`asplit=${pieces.length}${pieces.map((_, i) => `[s${i}]`).join('')}`]
  for (const [i, { source, end, samples, speed }] of pieces.entries()) {
    const start = i ? Math.max(0, source - Math.round(overlap * speed)) : 0
    const length = samples + (i ? overlap : 0)
    const filters = [
      `[s${i}]atrim=start_sample=${start}:end_sample=${end + (pitch ? 4800 : 0)}`,
      'asetpts=N/SR/TB',
      ...speedFilters(speed, pitch),
      `apad=whole_len=${length}`,
      `atrim=end_sample=${length}[p${i}]`,
    ]
    graph.push(filters.join(','))
  }
  if (overlap) {
    let previous = 'p0'
    for (let i = 1; i < pieces.length; i++) {
      graph.push(`[${previous}][p${i}]acrossfade=ns=${overlap}${i + 1 < pieces.length ? `[x${i}]` : ''}`)
      previous = `x${i}`
    }
  } else graph.push(`${pieces.map((_, i) => `[p${i}]`).join('')}concat=n=${pieces.length}:v=0:a=1`)
  return [graph.join(';'), 'asetpts=N/SR/TB']
}

/** Measure the same source window, speed and speech processing as the export, before either gain stage. */
export function soundWindow(item: AudioItem, fps: number, fx?: Pick<Master, 'denoise' | 'enhance'>): string[] {
  const { reverse, freeze, curve, preservePitch } = item.retime ?? {}
  if (freeze) return ['atrim=end_sample=1', 'volume=0', `apad=whole_len=${sampleAt(item.frames, fps)}`]
  const distance = travel(item, item.frames)
  const filters = soundFrom(seconds(sourceStart(item), fps), seconds(distance, fps))
  if (reverse || curve) {
    const samples = sampleAt(distance, fps)
    filters.push('aresample=48000', `apad=whole_len=${samples}`, `atrim=end_sample=${samples}`)
    if (reverse) filters.push('areverse', 'asetpts=N/SR/TB')
  }
  filters.push(...(curve ? rampAudio(item, fps) : speedFilters(item.speed, preservePitch !== false)))
  // Even a narrow-band recording needs the EQ points below Nyquist; floats keep peaks until gain is applied.
  if (fx?.denoise || fx?.enhance) filters.push('aresample=48000:osf=fltp')
  if (fx?.denoise)
    filters.push(
      `highpass=f=${voiceEQ.low}`,
      `lowpass=f=${voiceEQ.high}`,
      'agate=threshold=0.004:range=0.15:attack=5:release=100:ratio=2:link=maximum',
    )
  if (fx?.enhance) filters.push(`equalizer=f=${voiceEQ.presence}:g=${voiceEQ.boost}`)
  return filters
}

/** A reverse filter buffers its entire input. Keep long reversals and variable-rate graphs in small private PCM runs. */
export async function prepareSound<T extends AudioItem>(options: AudioRender, item: T, path: string, mono: boolean, fps: number) {
  const { reverse, curve, preservePitch } = item.retime ?? {}
  const distance = travel(item, item.frames)
  if (!curve && (!reverse || distance <= 8 * fps)) return { item, path, mono }
  await options.room?.(2 * wavBytes(sampleAt(item.frames, fps)))
  const dir = await mkdtemp(join(options.dir, 'retime-'))
  const { ffmpeg, incomplete } = encoding({ ...options, dir })
  const parts: string[] = []
  const what = 'track' in item ? soundNamed(item) : clipNamed(item)
  const pace = Math.max(...(curve?.map((key) => key.speed) ?? [item.speed]))
  const step = Math.max(1, Math.floor(fps * Math.min(preservePitch === false ? 4 : 12, reverse ? 12 / pace : Infinity)))
  for (let from = 0; from < item.frames; from += step) {
    const frames = Math.min(step, item.frames - from)
    const slice = { ...item, ...sliceRetime(item, from, frames), frames }
    const seek = Math.floor(slice.inFrame / fps)
    const length = sampleAt(item.start + from + frames, fps) - sampleAt(item.start + from, fps)
    const filters = soundWindow({ ...slice, inFrame: slice.inFrame - seek * fps }, fps)
    filters.push('aresample=48000', `apad=whole_len=${length}`, `atrim=end_sample=${length}`, 'asetpts=N/SR/TB')
    const file = `part-${parts.length}.wav`
    await ffmpeg(
      [
        '-threads',
        '1',
        '-ss',
        String(seek),
        '-i',
        path,
        '-filter_complex_threads',
        '1',
        '-filter_complex',
        `[0:a:0]${filters.join(',')}[paced]`,
        '-map',
        '[paced]',
        '-ac',
        mono ? '1' : '2',
        ...wav,
        file,
      ],
      [what],
    )
    if (incomplete.size) throw new KernelError('unavailable', `${what}的素材不完整`)
    parts.push(file)
  }
  const output = parts.length === 1 ? parts[0]! : 'paced.wav'
  if (parts.length > 1) {
    await writeFile(join(dir, 'parts.txt'), parts.map((part) => `file ${part}\n`).join(''))
    await ffmpeg(['-f', 'concat', '-safe', '1', '-i', 'parts.txt', '-c:a', 'copy', '-rf64', 'auto', output], [what])
    for (const part of parts) await rm(join(dir, part))
  }
  const prepared = { ...item, inFrame: 0, speed: 1 }
  delete prepared.retime
  return { item: prepared, path: join(dir, output), mono }
}

function clipSound(item: PlayedClip | PlayedSound, cut: PlayedCut): string[] {
  const { master } = item
  const filters = soundWindow(item, cut.fps, master)
  if (master) {
    filters.push(`volume=${number(master.gain)}`)
    if (master.duck?.length) filters.push(gainFilter({ volume: 1, keyframes: master.duck }, cut.fps))
  }
  filters.push(gainFilter(item, cut.fps))
  return filters
}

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

/** How many sounds one FFmpeg mixes: Windows allows 32,767 characters in all. */
const OPEN_SOUNDS = 32

/** An audio source, its processing and its window in 48 kHz samples relative to the export. */
interface Layer {
  what: string
  path: string
  filters: string[]
  start: number
  end: number
}

/** Round absolute boundaries, not lengths, so adjacent clips meet even at e.g. 29 fps. */
const sampleAt = (frame: number, fps: number) => Math.round((frame * 48_000) / fps)

/** Match the monitor’s StereoPannerNode with a stereo input, including the channel folded across at a hard pan. */
function placement(spatial: Spatial, fps: number): string {
  const { pan, keys } = spatial
  if (!keys?.length) {
    const gain = spatialGain(spatial)
    if (!pan) return `volume=${number(gain)}`
    const angle = (Math.abs(pan) * Math.PI) / 2
    const near = `${number(gain)}*c${pan < 0 ? 0 : 1}+${number(gain * Math.sin(angle))}*c${pan < 0 ? 1 : 0}`
    const far = `${number(gain * Math.cos(angle))}*c${pan < 0 ? 1 : 0}`
    return `pan=stereo|c0=${pan < 0 ? near : far}|c1=${pan < 0 ? far : near}`
  }
  const expression = (name: 'pan' | 'distance') => {
    const keyframes = keys.map((key) => ({ frame: key.frame, volume: key[name] }))
    if (keyframes[0]!.frame) keyframes.unshift({ frame: 0, volume: spatial[name] })
    return channel({ volume: spatial[name], keyframes }, 'volume', `n*${fps}/s`)
  }
  // aeval's registers are per expression, not shared between channels. n starts before the delivery range is trimmed.
  const level = `st(0,(${expression('pan')})*PI/2);st(1,sin(ld(0)));pow(10,-0.9*(${expression('distance')}))/(1+abs(ld(1)))`
  const left = 'if(gt(ld(0),0),val(0)*cos(ld(0)),val(0)-val(1)*ld(1))'
  const right = 'if(lt(ld(0),0),val(1)*cos(ld(0)),val(1)+val(0)*ld(1))'
  // Explicit c=stereo can lose the channel names a downstream AAC encoder needs. The input is already stereo.
  return `aeval=exprs='${level}*${left}|${level}*${right}':c=same`
}

/** All the film sounds of, in the order it starts. */
async function layersOf(options: AudioRender, clips: ClipAudio[], sounds: SoundInput[], cut: PlayedCut, range: Interval): Promise<Layer[]> {
  const layers: Layer[] = []
  const offset = sampleAt(range.start, cut.fps)
  const add = (item: PlayedClip | PlayedSound, path: string, mono: boolean) => {
    const { start, frames } = item
    const what = 'track' in item ? soundNamed(item) : clipNamed(item)
    const filters = 'track' in item ? trackSound(item, cut) : clipSound(item, cut)
    // A film is in stereo, whichever sound starts it. FFmpeg would share one channel out between two, a player plays it in both.
    const stereo = mono ? 'pan=stereo|c0=c0|c1=c0' : 'aformat=channel_layouts=stereo'
    // Silent where its file ends early, so that a film whose sound ends before it should has lost some.
    const from = Math.max(0, range.start - start)
    const to = Math.min(frames, range.end - start)
    // Trim after the speed, gain and fades so a range does not restart them or shift a delayed microphone.
    const first = sampleAt(start, cut.fps)
    const begin = sampleAt(start + from, cut.fps)
    const end = sampleAt(start + to, cut.fps)
    filters.push(stereo, 'aresample=48000')
    if (item.spatial) filters.push(placement(item.spatial, cut.fps))
    filters.push(`apad=whole_len=${end - first}`, `atrim=start_sample=${begin - first}:end_sample=${end - first}`, 'asetpts=N/SR/TB')
    layers.push({ what, path, filters, start: begin - offset, end: end - offset })
  }
  for (const group of [clips, sounds]) {
    for (const input of group) {
      const item = 'clip' in input ? input.clip : input.sound
      if ('clip' in input && (!input.audio || !audible(cut, 'dialogue') || !hasGain(item) || !intersects(item, range))) continue
      if (item.retime?.reverse || item.retime?.curve) {
        const prepared = await prepareSound(options, item, input.path, input.mono, cut.fps)
        add(prepared.item, prepared.path, prepared.mono)
      } else add(item, input.path, input.mono)
    }
  }
  return layers.sort((a, b) => a.start - b.start)
}

/**
 * Mix FFmpeg inputs from `first` on, starting at sample `start`. A final mix spans exactly `samples`, including silence.
 */
function mixOf(layers: Layer[], first: number, start: number, samples?: number): string {
  const graph = layers.map((layer, i) => {
    const delay = `adelay=${layer.start - start}S:all=1`
    return `[${first + i}:a]${[...layer.filters, delay].join(',')}[a${i}]`
  })
  const inputs = layers.map((_, i) => `[a${i}]`).join('')
  const mix = layers.length ? `${inputs}amix=inputs=${layers.length}:duration=longest:normalize=0` : 'anullsrc=r=48000:cl=stereo'
  const length = samples === undefined ? '' : `,apad=whole_len=${samples},atrim=end_sample=${samples}`
  // Timed by its samples: `adelay` may send its silence without a time, and `amix` passes on the times of its first input.
  graph.push(`${mix}${length},asetpts=N/SR/TB[mix]`)
  return graph.join(';')
}

const files = (group: Layer[]) => group.flatMap(({ path }) => ['-i', path])
// Floats keep peaks above full scale until the final mix. RF64 lets a long stem pass 4 GiB.
const wav = ['-c:a', 'pcm_f32le', '-rf64', 'auto', '-map_metadata', '-1', '-map_chapters', '-1']
const wavBytes = (samples: number) => samples * 8 + 256

/** Long masks and automation can exceed even a single-frame command line. Reuse one script per serial render job. */
export function filterScripts(runtime: Pick<FilmRuntime, 'ffmpeg' | 'process'>, dir: string, signal?: CancelSignal) {
  let scriptOption: string | undefined
  return async (args: string[]) => {
    const graph = args.indexOf('-filter_complex')
    if (graph < 0 || args.reduce((n, arg) => n + arg.length + 3, 0) <= 28_000) return args
    // The dedicated script option is gone in newer FFmpeg.
    if (!scriptOption) {
      let legacy = false
      await run(runtime, ['-h', 'full'], {
        signal,
        onLine: (_, line) => {
          if (/^-filter_complex_script\b/.test(line)) legacy = true
        },
      })
      scriptOption = legacy ? '-filter_complex_script' : '-/filter_complex'
    }
    await writeFile(join(dir, 'filters.ffgraph'), args[graph + 1]!, 'utf8')
    args.splice(graph, 2, scriptOption, 'filters.ffgraph')
    return args
  }
}

function encoding(options: AudioRender) {
  /** The clips and sounds whose file breaks off, as a WebM does whose recorder crashed: FFmpeg takes that for its end, and only says so. */
  const incomplete = new Set<string>()
  const prepare = filterScripts(options.runtime, options.dir, options.signal)
  /** Runs FFmpeg in the export's folder on what `inputs` names in turn, and answers how many frames it wrote. */
  const ffmpeg = async (args: string[], inputs: string[], progress?: (frames: number) => void): Promise<number> => {
    let frames = 0
    const report = await run(options.runtime, ['-loglevel', 'error', '-progress', 'pipe:1', ...(await prepare(args))], {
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
  /** Runs `args`, whose inputs from `first` on are the files of `group`. */
  const mix = (group: Layer[], first: number, args: string[]) =>
    ffmpeg(args, [...Array<string>(first).fill(''), ...group.map(({ what }) => what)]).catch(async (error: unknown) => {
      if (options.signal?.aborted || error instanceof KernelError) throw error
      throw (await unreadable(group.map(({ what, path }) => ({ what, args: ['-i', path, '-map', '0:a:0'] })))) ?? error
    })
  const premix = async (layers: Layer[]) => {
    for (let n = 0; layers.length > OPEN_SOUNDS; n++) {
      checkStop(options.signal)
      const group = layers.splice(0, OPEN_SOUNDS)
      // Not the first one's: a mix made before starts where its own earliest does.
      const start = Math.min(...group.map((layer) => layer.start))
      const end = Math.max(...group.map((layer) => layer.end))
      const path = `sound-${n}.wav`
      await options.room?.(wavBytes(end - start))
      await mix(group, 0, [...files(group), '-filter_complex', mixOf(group, 0, start), '-map', '[mix]', ...wav, path])
      layers.push({ what: '声音', path, filters: [], start, end })
    }
  }
  return { ffmpeg, unreadable, incomplete, mix, premix }
}

/** Handoff writes full WAVs. Local analysis takes just the selected stereo float PCM, on the same post-fader clock. */
export async function renderStems(
  options: AudioRender & { pcm?: { range: Interval; soundId?: string } },
  tracks: StemTracks,
): Promise<{ track: StemTracks[number]; path: string }[]> {
  if (!tracks.length) return []
  const cut = playedCut(cutSchema.parse(options.cut))
  const { pcm } = options
  const total = filmLength(cut)
  const range = pcm?.range ?? { start: 0, end: total }
  if (!total) throw new KernelError('invalid', '没有可导出的片段')
  if (range.start < 0 || range.end > total || range.start >= range.end) throw new KernelError('invalid', '声音范围超出剪辑')
  const samples = sampleAt(range.end, cut.fps) - sampleAt(range.start, cut.fps)
  const media = exportMedia(cut, pcm?.range)
  // Isolate after placement: dropping an attached sound from the edit would bring back the camera's own audio.
  const selected = (item: AudioItem) => !pcm || ((!pcm.soundId || item.id === pcm.soundId) && intersects(item, range))
  const reader = mediaReader(options)
  const clips: ClipAudio[] = []
  if (tracks.includes('dialogue') && audible(cut, 'dialogue')) {
    for (const clip of media.pictures)
      if (clip.source?.kind === 'video' && selected(clip) && hasGain(clip)) clips.push(await reader.video(clip, clip.source.asset))
  }
  const sounds = await reader.sounds(
    media.sounds.filter((sound) => tracks.includes(sound.track) && selected(sound) && (!pcm || hasGain(sound))),
  )
  const groups = Map.groupBy(sounds, ({ sound }) => sound.track)
  const { premix, mix, incomplete } = encoding(options)
  await mkdir(options.dir, { recursive: true })
  const stems = []
  for (const [index, track] of tracks.entries()) {
    const layers = await layersOf(options, track === 'dialogue' ? clips : [], groups.get(track) ?? [], cut, range)
    await premix(layers)
    await options.room?.(wavBytes(samples))
    const file = `stem-${index}.${pcm ? 'pcm' : 'wav'}`
    const output = pcm ? ['-c:a', 'pcm_f32le', '-f', 'f32le'] : wav
    await mix(layers, 0, [...files(layers), '-filter_complex', mixOf(layers, 0, 0, samples), '-map', '[mix]', ...output, file])
    if (incomplete.size) throw new KernelError('unavailable', `${[...incomplete].join('、')}的文件不完整`)
    stems.push({ track, path: join(options.dir, file) })
  }
  return stems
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

async function inspect(
  options: RenderFilm,
  output: string,
  { cut, range }: Delivery,
  clips: readonly FocusClip[],
): Promise<ExportInspection> {
  const { runtime, dir, signal } = options
  const probed = await probe(runtime, output, signal, true)
  if (!probed?.width || !probed.height || !probed.frames) throw new KernelError('unavailable', '导出文件无法解码画面')
  // A container can outlast its last picture by an audio frame. Select decoded video frames by index.
  const requested = [0, Math.floor(probed.frames / 2), probed.frames - 1]
  const unique = [...new Set(requested)]
  const select = unique.map((n) => 'eq(n,' + n + ')').join('+')
  const decode = (extra: string[]) =>
    run(
      runtime,
      [
        '-loglevel',
        'info',
        '-i',
        output,
        '-map',
        '0:v:0',
        '-vf',
        // Close black at EOF, then snap the padded WebM timestamps back to the cut's frame clock.
        `tpad=stop=1:color=white,settb=1/${cut.fps},blackdetect=d=0:pix_th=0.10,select='${select}'`,
        '-fps_mode',
        'passthrough',
        '-start_number',
        '0',
        join(dir, 'frame-%d.png'),
        ...(probed.audio ? ['-map', '0:a:0', '-af', 'silencedetect=n=-50dB:d=1', '-f', 'null', '-'] : []),
        ...extra,
      ],
      { signal },
    )
  let inspection: string[] | undefined
  const warnings: ExportWarning[] = []
  if (options.review !== false && probed.frames >= Math.max(2, cut.fps / 2)) {
    const scan = borderScan(dir, probed.frames)
    try {
      await options.room?.(scan.bytes)
      inspection = await decode(scan.args)
      warnings.push(...(await readBorders(scan, cut, range.start, clips, signal)))
    } catch {
      if (signal?.aborted) throw signal.reason
      warnings.push({ code: 'visual-unchecked', message: '未能完整检查成片黑边，请检查 FFmpeg 和磁盘空间，或逐段复核画面。' })
    } finally {
      await rm(scan.path, { force: true })
    }
  }
  // A build without the optional raw output still has to pass the original decode and still-frame checks.
  inspection ??= await decode([])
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
      ...warnings,
    ],
    framesAt: { first, middle, last },
  }
}

/** The same originals, cue clock and visible AI mark feed both opaque movies and transparent plates. */
async function preparePictures(
  options: AudioRender & Pick<RenderFilm, 'captions' | 'mark'> & { format?: ExportFormat },
  plan: Delivery,
  reader: ReturnType<typeof mediaReader>,
) {
  const { cut, range, pictures, titles, subtitles } = plan
  await mkdir(options.dir, { recursive: true })
  const clips: (ClipInput & FocusClip)[] = []
  for (const item of pictures) {
    checkStop(options.signal)
    const { clip } = item
    if (!clip.source || clip.source.kind === 'audio') throw new KernelError('invalid', `${clipNamed(clip)}没有画面`)
    if (item.geometry?.oversized) throw new KernelError('invalid', '变换后的画面过大，请降低导出分辨率或减小缩放和位移')
    if (clip.source.kind === 'image') {
      const path = await options.resolve(clip.source.asset)
      if (!path) throw new KernelError('not-found', `${clipNamed(clip)}找不到媒体`)
      const sharp = await loadSharp()
      const picture = await sharp(path)
        .metadata()
        .catch(() => undefined)
      if (!picture) throw new KernelError('unavailable', `${clipNamed(clip)}无法读取`)
      clips.push({ ...item, path, audio: false, mono: false, pictureEnd: 0, hd: false, alpha: picture.hasAlpha, ...picture.autoOrient })
      continue
    }
    clips.push({ ...item, ...(await reader.video(clip, clip.source.asset)) })
  }
  const srt = srtOf(cut)
  const captions = join(options.dir, 'captions.srt')
  const written = (lines: string) => withoutMarkup(lines, options.captions, options.format)
  const text = options.captions === 'srt' ? srt : written(srt)
  if (options.captions !== 'none' && srt) await writeFile(captions, text, 'utf8')
  const burnt = !!(subtitles.length || titles.length)
  const draw = (args: string[]) => run(options.runtime, args, { cwd: options.dir, signal: options.signal })
  const font = burnt ? await captionFont([...subtitles, ...titles].map((cue) => cue.text).join('\n'), options.dir, draw) : undefined
  const styled = cut.captionStyle || subtitles.some((line) => line.style || line.animation || line.positions?.length)
  const { burn, sure }: { burn: Burnt[]; sure: boolean } =
    subtitles.length && !styled
      ? await burntCaptions(cut, font, options.dir, written, (args) =>
          draw(args).catch((error: unknown) => {
            if (options.signal?.aborted || error instanceof KernelError) throw error
            return undefined
          }),
        )
      : { burn: [], sure: true }
  if (titles.length || (styled && subtitles.length)) {
    const lines = styled ? [...subtitles, ...titles] : titles
    await writeFile(join(options.dir, 'text.ass'), styledCaptions(cut, lines, font, range), 'utf8')
    burn.push({ file: 'text.ass' })
  }
  if (options.mark)
    await (
      await loadSharp()
    )(cornerMark(cut.width, cut.height, 'top'))
      .png()
      .toFile(join(options.dir, 'mark.png'))
  return { clips, burn, srt, captions, sure, font, burnt }
}

/** No audio or delivery encoder is needed to render a sequence of RGBA pictures. */
export async function prepareFrames(options: AudioRender & { range: Interval; mark: boolean }) {
  const output = { ...options, captions: 'burn', pictureOnly: true } as const
  const plan = delivery(options.cut, output)
  const check = await checkDelivery(plan, options.cut, options.resolve, output)
  if (check.errors.length) throw new KernelError('invalid', check.errors.map((issue) => issue.message).join('；'))
  const { clips, burn } = await preparePictures(output, plan, mediaReader(options))
  const { ffmpeg, incomplete } = encoding(options)
  return { cut: plan.cut, clips, burn, ffmpeg, incomplete }
}

/** Sample the same layered picture the export encodes, without opening unrelated files or requiring a delivery encoder. */
export async function renderStills(options: RenderFilm, frames: number[]): Promise<string[]> {
  const plan = delivery(options.cut, options)
  const { cut } = plan
  const samples = frames.map((start) => {
    const range = { start, end: start + 1 }
    return { range, pictures: new Set(exportMedia(cut, range).pictures) }
  })
  plan.pictures = plan.pictures.filter(({ clip }) => samples.some(({ pictures }) => pictures.has(clip)))
  const { clips, burn } = await preparePictures(options, plan, mediaReader(options))
  const { ffmpeg } = encoding(options)
  const paths: string[] = []
  for (const { range, pictures } of samples) {
    checkStop(options.signal)
    const part = partsOf(
      clips.filter(({ clip }) => pictures.has(clip)),
      range,
    )[0]!
    // The text and mark are timed from the beginning of the delivery, not from the requested frame.
    part.offset = range.start - plan.range.start
    const graph = pictureOf(part, cut, {}, burn, !!options.mark)
    const file = `frame-${paths.length}.png`
    await ffmpeg(
      [
        ...part.read.flatMap((input) => inputOf(input, cut)),
        ...['-filter_complex_threads', '1', '-filter_complex', graph, '-map', '[picture]'],
        ...['-frames:v', '1', '-threads:v', '2', '-update', '1', file],
      ],
      part.read.map(({ clip }) => clipNamed(clip)),
    )
    paths.push(join(options.dir, file))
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
  const plan = delivery(options.cut, options)
  const { cut, range } = plan
  const check = await checkDelivery(plan, options.cut, options.resolve, options)
  const choose = (failed?: VideoEncoder) =>
    untilStopped(() => videoEncoder(options.runtime, options.format, cut, options.quality, failed), options.signal)
  if (check.errors.length) throw new KernelError('invalid', check.errors.map((issue) => issue.message).join('；'))
  let encoder = await choose()
  if (!encoder) throw new KernelError('unavailable', '没有可用的视频编码器')
  const reader = mediaReader(options)
  const { clips, burn, srt, captions, sure, font, burnt } = await preparePictures(options, plan, reader)
  const silent = check.warnings.flatMap(({ code, item }) => (code === 'sound-review' ? item : []))
  const sounds = await reader.sounds(plan.sounds.filter(({ id }) => !silent.includes(id)))
  const duration = seconds(check.durationFrames, cut.fps)
  const layers = await layersOf(options, clips, sounds, cut, range)
  const audioEncoder = audioEncoderFor(options.format, options.runtime.encoders)
  if (layers.length && !audioEncoder) throw new KernelError('unavailable', '没有可用的音频编码器')
  const { ffmpeg, unreadable, incomplete, mix, premix } = encoding(options)
  const parts = partsOf(clips, range)
  /** Encodes the film's picture with `by`; answers what to say when that failed although every clip can be read. */
  const encode = async (by: VideoEncoder): Promise<string | undefined> => {
    for (const [n, part] of parts.entries()) {
      checkStop(options.signal)
      const { read } = part
      const graph = pictureOf(part, cut, by, burn, !!options.mark)
      const frames = await ffmpeg(
        [
          ...(by.upload?.device ?? []),
          ...read.flatMap((input) => inputOf(input, cut)),
          ...[
            '-filter_complex',
            graph,
            '-map',
            '[picture]',
            '-frames:v',
            String(part.frames),
            '-c:v',
            by.name,
            ...qualityArgs(by, cut, options.quality),
            `part-${n}.mp4`,
          ],
        ],
        read.map(({ clip }) => clipNamed(clip)),
        (done) => options.progress?.(PICTURE * Math.min(1, (part.offset + done) / check.durationFrames)),
      ).catch((error: unknown) => {
        if (options.signal?.aborted || error instanceof KernelError) throw error
      })
      if (frames === part.frames) continue
      const broken = await unreadable(
        read.map((input) => ({
          what: clipNamed(input.clip),
          args: [...inputOf(input, cut), '-vf', clipPictures(input, cut).join(',')],
          frames: input.frames,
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
  await premix(layers)
  // The film is written beside its parts, and is as large as they are.
  const sizes = await Promise.all(parts.map((_, n) => stat(join(options.dir, `part-${n}.mp4`))))
  await options.room?.(sizes.reduce((sum, { size }) => sum + size, 0))
  const embedded = options.captions === 'embedded' && srt !== ''
  await mix(layers, 1, [
    ...['-f', 'concat', '-i', 'parts.txt', ...files(layers)],
    ...(embedded ? ['-i', captions] : []),
    ...['-map', '0:v', '-c:v', 'copy'],
    ...(layers.length
      ? ['-filter_complex', mixOf(layers, 1, 0, sampleAt(check.durationFrames, cut.fps)), '-map', '[mix]', '-c:a', audioEncoder!]
      : ['-an']),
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
  const inspection = await inspect(options, output, plan, clips)
  if (inspection.width !== cut.width || inspection.height !== cut.height) throw new KernelError('unavailable', '导出分辨率与剪辑设置不一致')
  if (Math.abs(inspection.fps - cut.fps) > 0.001) throw new KernelError('unavailable', '导出帧率与剪辑设置不一致')
  if (inspection.frames !== check.durationFrames) throw new KernelError('unavailable', '导出帧数与时间线不一致')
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
  if (options.review !== false) {
    // Only text drawn into the picture can cover a subject. Its animations use the original project clock.
    const visible = plan.titles.length ? plan.titles.concat(plan.subtitles) : plan.subtitles
    try {
      inspection.warnings.push(...(await focusCheck(options, { ...cut, captions: visible }, range, clips)))
    } catch (error) {
      if (options.signal?.aborted) throw error
      inspection.warnings.push({ code: 'visual-unchecked', message: '未能完整检查取景和文字遮挡，请逐镜复核画面。' })
    }
    if (options.signal?.aborted) throw options.signal.reason
  }
  return { output, ...(options.captions === 'srt' && srt ? { captions } : {}), inspection }
}
