/** Local, deterministic FFmpeg export. The route resolves every asset before this boundary. */
import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CancelSignal, ProcessService } from '@picreation/plugin-api'
import { cutSchema, audible, fadeFrames, pictureLength, type Cut, type FilmClip, type FilmSource, type SoundClip } from '../shared/timeline'
import type { CaptionExport, ExportFormat, FilmCodec, FilmIssue, FilmPreflight } from '../shared/filmExport'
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
  signal?: CancelSignal
  progress?: (value: number) => void
}

interface BlackInterval {
  start: number
  end: number
}
interface ExportWarning {
  code: 'black' | 'silence' | 'duration-drift'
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
  width: number
  height: number
  frames: number
  fps: number
  audio: boolean
}
interface SourceInput {
  clip?: FilmClip
  sound?: SoundClip
  source: FilmSource
  path: string
  index: number
  probe: Probe
}

const number = (value: number): string => {
  if (!Number.isFinite(value)) throw new Error('无效的时间线数值')
  return String(Math.round(value * 1_000_000) / 1_000_000)
}
const seconds = (frames: number, fps: number): number => frames / fps
const clipSourceFrames = (clip: FilmClip): number => clip.inFrame + Math.ceil(clip.frames * clip.speed)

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

/** Whether `encoder` works on this computer for a film like `cut`: that FFmpeg lists it says nothing of the card, its driver or its sizes. */
async function works(runtime: FilmRuntime, encoder: VideoEncoder, { width, height, fps }: Cut): Promise<boolean> {
  const picture = `color=s=${width}x${height}:r=${fps},${encoder.upload?.filter ?? 'format=yuv420p'}`
  const ended = await runtime.process.run({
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
  return ended.code === 0
}

/** What each kind of film came down to, by the list of encoders tried: that list is made anew when the FFmpeg in use changes. */
const chosen = new WeakMap<readonly string[], Map<string, Promise<VideoEncoder | undefined>>>()
const kindOf = (format: ExportFormat, cut: Cut) => [format, cut.width, cut.height, cut.fps].join(' ')

/** The encoder to use for a film like `cut`: the first of `format`'s that works here. */
function videoEncoder(runtime: FilmRuntime, format: ExportFormat, cut: Cut): Promise<VideoEncoder | undefined> {
  const answers = chosen.get(runtime.encoders) ?? new Map<string, Promise<VideoEncoder | undefined>>()
  chosen.set(runtime.encoders, answers)
  const kind = kindOf(format, cut)
  let answer = answers.get(kind)
  if (!answer) {
    answer = (async () => {
      for (const encoder of VIDEO_ENCODERS[format])
        if (runtime.encoders.includes(encoder.name) && (await works(runtime, encoder, cut))) return encoder
    })()
    answers.set(kind, answer)
    // An FFmpeg that could not be started says nothing about its encoders.
    answer.catch(() => answers.delete(kind))
  }
  return answer
}

function audioEncoderFor(format: ExportFormat, encoders: readonly string[]): string | undefined {
  const preferred = format === 'mp4' ? ['aac'] : ['libopus']
  return preferred.find((encoder) => encoders.includes(encoder))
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
  if (options?.runtime && !encoder) errors.push({ code: 'encoder', message: '本机没有可用的视频编码器' })
  if (format === 'mp4' && encoder?.codec === 'AV1')
    warnings.push({ code: 'encoder', message: '本机没有 H.264 编码器，将使用 AV1，旧设备可能无法播放' })
  if (options?.runtime && sounds.length && !audioEncoderFor(format, options.runtime.encoders)) {
    errors.push({ code: 'encoder', message: '本机没有可用的音频编码器' })
  }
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

async function run(
  runtime: FilmRuntime,
  command: string,
  args: string[],
  options: { cwd?: string; signal?: CancelSignal; onLine?: (stream: 'stdout' | 'stderr', line: string) => void } = {},
): Promise<string[]> {
  const lines: string[] = []
  const ended = await runtime.process.run({
    name: command === runtime.ffprobe ? 'ffprobe' : 'FFmpeg',
    command,
    args,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    onLine(stream, line) {
      lines.push(line)
      options.onLine?.(stream, line)
    },
  })
  if (ended.code !== 0)
    throw new Error(`FFmpeg 导出失败：${ended.tail.at(-1) ?? (ended.code === null ? '已取消' : `退出代码 ${ended.code}`)}`)
  return lines
}

async function probe(runtime: FilmRuntime, path: string, signal?: CancelSignal): Promise<Probe> {
  const lines = await run(
    runtime,
    runtime.ffprobe,
    ['-v', 'error', '-count_frames', '-show_format', '-show_streams', '-of', 'json', path],
    { signal },
  )
  const value = JSON.parse(lines.join('\n')) as {
    format?: { duration?: string }
    streams?: {
      codec_type?: string
      width?: number
      height?: number
      nb_read_frames?: string
      nb_frames?: string
      duration?: string
      avg_frame_rate?: string
    }[]
  }
  const video = value.streams?.find((stream) => stream.codec_type === 'video')
  const duration = Number(value.format?.duration ?? video?.duration)
  if (!(duration > 0)) throw new Error('读不出导出文件的时长')
  const frames = Number(video?.nb_read_frames ?? video?.nb_frames)
  const [rateNumerator, rateDenominator] = (video?.avg_frame_rate ?? '').split('/').map(Number)
  return {
    duration,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    frames: Number.isFinite(frames) ? frames : 0,
    fps: rateNumerator && rateDenominator ? rateNumerator / rateDenominator : 0,
    audio: value.streams?.some((stream) => stream.codec_type === 'audio') ?? false,
  }
}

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
  filters.push(`atempo=${number(remaining)}`)
  return filters
}

function clipVideo(input: SourceInput, cut: Cut): string {
  const clip = input.clip!
  const duration = seconds(clip.frames, cut.fps)
  const filters =
    input.source.kind === 'image'
      ? [`trim=duration=${number(duration)}`, 'setpts=PTS-STARTPTS']
      : [
          `trim=start=${number(seconds(clip.inFrame, cut.fps))}:duration=${number(seconds(clip.frames * clip.speed, cut.fps))}`,
          `setpts=(PTS-STARTPTS)/${number(clip.speed)}`,
        ]
  if (clip.fit === 'contain')
    filters.push(
      `scale=${cut.width}:${cut.height}:force_original_aspect_ratio=decrease`,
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
      `scale=${cut.width}:${cut.height}:force_original_aspect_ratio=increase`,
      `crop=${cut.width}:${cut.height}:(iw-ow)*${x}:(ih-oh)*${y}`,
    )
  }
  filters.push(`fps=${cut.fps}`, 'setsar=1', 'format=yuv420p')
  return `[${input.index}:v]${filters.join(',')}[v${input.index}]`
}

function soundFilter(input: SourceInput, sound: SoundClip, cut: Cut): string {
  const filters = [
    `atrim=start=${number(seconds(sound.inFrame, cut.fps))}:duration=${number(seconds(sound.frames, cut.fps))}`,
    'asetpts=PTS-STARTPTS',
    `volume=${number(sound.volume)}`,
  ]
  if (sound.fadeIn) filters.push(`afade=t=in:st=0:d=${number(seconds(Math.min(sound.fadeIn, sound.frames), cut.fps))}`)
  if (sound.fadeOut)
    filters.push(
      `afade=t=out:st=${number(seconds(Math.max(0, sound.frames - sound.fadeOut), cut.fps))}:d=${number(seconds(Math.min(sound.fadeOut, sound.frames), cut.fps))}`,
    )
  filters.push(`adelay=${Math.round(seconds(sound.start, cut.fps) * 1_000)}:all=1`)
  return `[${input.index}:a]${filters.join(',')}[a${input.index}]`
}

function sourceAudio(input: SourceInput, cut: Cut, offset: number): string | undefined {
  const clip = input.clip
  if (!clip || !input.probe.audio || !audible(cut, 'dialogue')) return
  const filters = [
    `atrim=start=${number(seconds(clip.inFrame, cut.fps))}:duration=${number(seconds(clip.frames * clip.speed, cut.fps))}`,
    'asetpts=PTS-STARTPTS',
    ...atempo(clip.speed),
    `volume=${number(clip.volume)}`,
    `adelay=${Math.round(offset * 1_000)}:all=1`,
  ]
  return `[${input.index}:a]${filters.join(',')}[ca${input.index}]`
}

function captionStyle(cut: Cut): string {
  // FFmpeg converts SRT to ASS at PlayResY 288. Pixel values here would scale twice on HD exports.
  const height = 288
  const size = number(((cut.captionSize ?? 4.4) * height) / 100)
  const margin = Math.round(height * 0.08)
  return `Fontsize=${size},MarginV=${margin},Alignment=2,Bold=1,Outline=1,Shadow=0.5`
}

function filterGraph(
  inputs: SourceInput[],
  cut: Cut,
  captions: CaptionExport,
  duration: number,
  encoder: VideoEncoder,
): { graph: string; video: string; audio?: string } {
  const visual = inputs.filter((input) => input.clip)
  const graph = visual.map((input) => clipVideo(input, cut))
  const labels = visual.map((input, index) => {
    const clip = input.clip!
    const fadeIn = fadeFrames(clip, visual[index - 1]?.clip)
    const fadeOut = fadeFrames(visual[index + 1]?.clip, clip)
    if (!fadeIn && !fadeOut) return `v${input.index}`
    const duration = seconds(clip.frames, cut.fps)
    const filters = [
      ...(fadeIn ? [`fade=t=in:st=0:d=${number(seconds(fadeIn, cut.fps))}`] : []),
      ...(fadeOut ? [`fade=t=out:st=${number(duration - seconds(fadeOut, cut.fps))}:d=${number(seconds(fadeOut, cut.fps))}`] : []),
    ]
    const label = `fade${input.index}`
    graph.push(`[v${input.index}]${filters.join(',')}[${label}]`)
    return label
  })
  let label = labels[0]!
  let elapsed = seconds(visual[0]!.clip!.frames, cut.fps)
  for (let index = 1; index < visual.length; index++) {
    const input = visual[index]!
    const clip = input.clip!
    const dissolve = clip.transition === 'dissolve' ? Math.min(clip.transitionFrames, clip.frames) : 0
    const next = `join${index}`
    if (dissolve) {
      const fade = seconds(dissolve, cut.fps)
      // concat switches to microseconds. Restore the cut's time base before xfade, which requires identical inputs.
      graph.push(`[${label}]settb=1/${cut.fps},tpad=stop_mode=clone:stop=${dissolve}[hold${index}]`)
      graph.push(`[hold${index}][${labels[index]!}]xfade=transition=fade:duration=${number(fade)}:offset=${number(elapsed)}[${next}]`)
    } else {
      graph.push(`[${label}][${labels[index]!}]concat=n=2:v=1:a=0[${next}]`)
    }
    elapsed += seconds(clip.frames, cut.fps)
    label = next
  }
  if (captions === 'burn') {
    graph.push(`[${label}]subtitles=filename=captions.srt:force_style='${captionStyle(cut)}'[burned]`)
    label = 'burned'
  }
  if (encoder.upload) {
    graph.push(`[${label}]${encoder.upload.filter}[uploaded]`)
    label = 'uploaded'
  }
  const audio: string[] = []
  let audioOffset = 0
  for (const input of visual) {
    const source = sourceAudio(input, cut, audioOffset)
    if (source) {
      graph.push(source)
      audio.push(`[ca${input.index}]`)
    }
    audioOffset += seconds(input.clip!.frames, cut.fps)
  }
  for (const input of inputs) {
    if (!input.sound || !audible(cut, input.sound.track)) continue
    graph.push(soundFilter(input, input.sound, cut))
    audio.push(`[a${input.index}]`)
  }
  if (audio.length) {
    const labels = audio.join('')
    graph.push(`${labels}amix=inputs=${audio.length}:duration=longest:normalize=0,atrim=duration=${number(duration)}[mix]`)
  }
  return { graph: graph.join(';'), video: label, ...(audio.length ? { audio: 'mix' } : {}) }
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
  const probed = await probe(runtime, output, signal)
  if (!probed.width || !probed.height || !probed.frames) throw new Error('导出文件无法解码画面')
  // A container can outlast its last picture by an audio frame. Select decoded video frames by index.
  const requested = [0, Math.floor(probed.frames / 2), probed.frames - 1]
  const unique = [...new Set(requested)]
  const select = unique.map((n) => 'eq(n,' + n + ')').join('+')
  const inspection = await run(
    runtime,
    runtime.ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-y',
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
    black,
    warnings: [
      ...black.map((interval) => ({ code: 'black' as const, message: '检测到黑场，请确认是否为创作意图', ...interval })),
      ...quiet.map((interval) => ({ code: 'silence' as const, message: '检测到长静音，请确认是否为创作意图', ...interval })),
    ],
    framesAt: { first, middle, last },
  }
}

/**
 * Renders a validated cut below its private temporary directory. The output filename and every filter argument are
 * renderer-controlled; source paths only occupy FFmpeg's argv input positions.
 */
export async function renderCut(options: RenderFilm): Promise<RenderedFilm> {
  const cut = cutSchema.parse(options.cut)
  const check = await preflightCut(cut, options.resolve, {
    format: options.format,
    captions: options.captions,
    runtime: options.runtime,
  })
  if (check.errors.length) throw new Error(check.errors.map((issue) => issue.message).join('；'))
  const encoder = await videoEncoder(options.runtime, options.format, cut)
  if (!encoder) throw new Error('本机没有可用的视频编码器')
  await mkdir(options.dir, { recursive: true })
  const inputs: SourceInput[] = []
  for (const clip of cut.clips.filter((value) => !value.excluded)) {
    if (!clip.source) continue
    const path = await options.resolve(clip.source.asset)
    if (!path) throw new Error('找不到镜头媒体')
    const sourceProbe =
      clip.source.kind === 'image'
        ? {
            duration: seconds(clip.frames, cut.fps),
            width: clip.source.width ?? 0,
            height: clip.source.height ?? 0,
            frames: clip.frames,
            fps: cut.fps,
            audio: false,
          }
        : await probe(options.runtime, path, options.signal)
    if (clip.source.kind !== 'image' && (!sourceProbe.width || !sourceProbe.height)) throw new Error('镜头媒体没有画面')
    if (clip.source.kind !== 'image' && seconds(clipSourceFrames(clip), cut.fps) > sourceProbe.duration + 1 / cut.fps)
      throw new Error('镜头超过源媒体时长')
    inputs.push({ clip, source: clip.source, path, index: inputs.length, probe: sourceProbe })
  }
  for (const sound of cut.sounds.filter((sound) => audible(cut, sound.track))) {
    const path = await options.resolve(sound.source.asset)
    if (!path) throw new Error('找不到声音媒体')
    const sourceProbe = await probe(options.runtime, path, options.signal)
    if (!sourceProbe.audio) throw new Error('声音媒体没有音频')
    if (seconds(sound.inFrame + sound.frames, cut.fps) > sourceProbe.duration + 1 / cut.fps) throw new Error('声音超过源媒体时长')
    inputs.push({ sound, source: sound.source, path, index: inputs.length, probe: sourceProbe })
  }
  const duration = seconds(check.durationFrames, cut.fps)
  const srt = srtOf(cut)
  const captions = join(options.dir, 'captions.srt')
  if (options.captions !== 'none' && srt) await writeFile(captions, srt, 'utf8')
  const args = ['-hide_banner', '-loglevel', 'error', '-y', ...(encoder.upload?.device ?? [])]
  for (const input of inputs) {
    if (input.source.kind === 'image')
      args.push('-loop', '1', '-framerate', String(cut.fps), '-t', number(seconds(input.clip!.frames, cut.fps)))
    args.push('-i', input.path)
  }
  if (options.captions === 'embedded' && srt) args.push('-i', captions)
  const graph = filterGraph(inputs, cut, options.captions === 'burn' && srt ? 'burn' : 'none', duration, encoder)
  args.push('-filter_complex', graph.graph, '-map', `[${graph.video}]`)
  if (graph.audio) args.push('-map', `[${graph.audio}]`)
  else args.push('-an')
  if (options.captions === 'embedded' && srt)
    args.push('-map', `${inputs.length}:0`, '-c:s', options.format === 'mp4' ? 'mov_text' : 'webvtt')
  const audioEncoder = graph.audio ? audioEncoderFor(options.format, options.runtime.encoders) : undefined
  if (graph.audio && !audioEncoder) throw new Error('本机没有可用的音频编码器')
  args.push(
    '-c:v',
    encoder.name,
    ...encoder.args,
    ...(graph.audio ? ['-c:a', audioEncoder!] : []),
    ...(options.format === 'mp4' ? ['-movflags', '+faststart'] : []),
    '-t',
    number(duration),
    join(options.dir, `film.${options.format}`),
  )
  await run(options.runtime, options.runtime.ffmpeg, [...args.slice(0, 3), '-progress', 'pipe:1', ...args.slice(3)], {
    cwd: options.dir,
    signal: options.signal,
    onLine(stream, line) {
      if (stream !== 'stdout') return
      const match = /^out_time_us=(\d+)$/.exec(line)
      if (match) options.progress?.(Math.min(0.99, Number(match[1]) / 1_000_000 / duration))
      if (line === 'progress=end') options.progress?.(1)
    },
  }).catch((error: unknown) => {
    // A card may have stopped working since it was tried, as when a model fills its memory: the next export tries again.
    if (!options.signal?.aborted) chosen.get(options.runtime.encoders)?.delete(kindOf(options.format, cut))
    throw error
  })
  const output = join(options.dir, `film.${options.format}`)
  const inspection = await inspect(options.runtime, output, options.dir, options.signal)
  if (inspection.width !== cut.width || inspection.height !== cut.height) throw new Error('导出分辨率与剪辑设置不一致')
  if (Math.abs(inspection.fps - cut.fps) > 0.001) throw new Error('导出帧率与剪辑设置不一致')
  if (Math.abs(inspection.frames - check.durationFrames) > 1) throw new Error('导出帧数与时间线不一致')
  if (Math.abs(inspection.duration - duration) > 1 / cut.fps + 0.001) {
    inspection.warnings.push({ code: 'duration-drift', message: '导出时长与时间线不一致，请检查后再发布' })
  }
  return { output, ...(options.captions === 'srt' && srt ? { captions } : {}), inspection }
}
