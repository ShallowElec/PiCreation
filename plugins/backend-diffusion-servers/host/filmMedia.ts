import { rename } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join } from 'node:path'
import type { GenerateRequest, Output, PluginContext, ProcessService, RunSpec } from '@picreation/plugin-api'
import type { FilmSpec } from './filmModels.ts'
import { wavDuration } from './wav.ts'

const nativeRate = 24
const grid = (n: number) => Math.ceil(n / 32) * 32
const input = (path: string) => ['-protocol_whitelist', 'file', '-i', path]
const nativeIssue = '原片需要 24 帧/秒、宽高为 32 的倍数、总帧数为 17 的倍数加 5；可选择适配规格'
const align = '蒙版视频须与原片大小、帧率、帧数和时间轴一致'
const badFile = '无法读取视频或图片，请检查格式和素材是否完整'
const badOutput = 'Tela 返回的画面尺寸、帧数或时间轴与原片不符，未保存不完整的结果'

export function timeline(width: number, height: number, duration: number, conform?: boolean) {
  if (![width, height].every((n) => Number.isInteger(n) && n >= 64 && n <= 4096)) throw new Error('视频宽高应在 64 到 4096 像素之间')
  const count = conform ? Math.ceil(duration * nativeRate - 0.000024) : Math.round(duration * nativeRate)
  if (!(duration > 0 && duration <= 651 / nativeRate + 0.0005 && count >= 1 && count <= 651))
    throw new Error('请先裁到 27.125 秒以内，并保留至少一帧')
  const frames = 5 + 17 * Math.max(0, Math.ceil((count - 5) / 17))
  if (!conform && (width % 32 || height % 32 || frames !== count)) throw new Error(nativeIssue)
  return {
    width: grid(width),
    height: grid(height),
    frames,
    count,
    x: Math.floor((grid(width) - width) / 2),
    y: Math.floor((grid(height) - height) / 2),
  }
}

type Grid = ReturnType<typeof timeline>
interface Stream {
  index: number
  codec_type: string
  codec_name: string
  width: number
  height: number
  sample_aspect_ratio?: string
  avg_frame_rate: string
  r_frame_rate: string
  duration?: string
  start_time?: string
  channels?: number
  sample_rate?: string
  bits_per_raw_sample?: string
  nb_frames?: string
  side_data_list?: { rotation?: number }[]
}
interface Probe {
  streams: Stream[]
  packets: { stream_index: number; pts_time: string; duration_time?: string }[]
  format: { format_name: string }
}
interface Clip {
  path: string
  width: number
  height: number
  frames: number
  fps: number
  rate: string
  duration: number
  codec: string
  audio?: { codec: string; start: number; end: number; rate: number; channels: number; sampleFormat: 's16' | 's32' }
  rotated: boolean
  still: boolean
}
export interface Footage {
  source: Clip
  other: Clip[]
  grid: Grid
  adapt: boolean
  encoder: string[]
}

function readProbe(path: string, report: Probe): Clip {
  const { streams, packets, format } = report
  const video = streams.find((s) => s.codec_type === 'video')
  if (!video || !video.width || !video.height || !packets.length || packets.length >= 20_000) throw new Error(badFile)
  if (streams.filter((s) => s.codec_type === 'video').length !== 1) throw new Error('请导出只有一条画面轨的视频')
  const times = packets
    .filter((p) => p.stream_index === video.index)
    .map((p) => Number(p.pts_time))
    .sort((a, b) => a - b)
  const frames = times.length
  const still = ['png_pipe', 'jpeg_pipe', 'webp_pipe', 'image2'].includes(format.format_name)
  if (!frames || (still && frames !== 1) || (video.nb_frames && Number(video.nb_frames) !== frames)) throw new Error(badFile)
  const rotated = video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0
  if (rotated % 90 || (video.sample_aspect_ratio && video.sample_aspect_ratio !== '1:1' && video.sample_aspect_ratio !== '0:1'))
    throw new Error('请先导出正方形像素、水平或垂直方向的素材')
  const turn = Math.abs(rotated) % 180 === 90
  const rate = video.avg_frame_rate === '0/0' ? video.r_frame_rate : video.avg_frame_rate
  const [n, d] = rate.split('/').map(Number)
  const fps = n && d ? n / d : 0
  const duration = frames / fps
  // Packet presentation times catch variable-rate clips that advertise 24 fps on average. WebM has millisecond ticks.
  if (
    !still &&
    (!(fps > 0 && fps <= 60) ||
      times.some((t, i) => !Number.isFinite(t) || Math.abs(t - i / fps) > 0.0011) ||
      (video.duration && Math.abs(Number(video.duration) - duration) > 0.0011))
  )
    throw new Error('请先导出从零开始、每秒不超过 60 帧的恒定帧率视频')
  const track = streams.find((s) => s.codec_type === 'audio')
  let audio: Clip['audio']
  if (track) {
    const start = Number(track.start_time ?? 0)
    const last = packets.findLast((p) => p.stream_index === track.index)
    const end = track.duration ? start + Number(track.duration) : Number(last?.pts_time) + Number(last?.duration_time ?? 0)
    if (!last || !(Number(track.sample_rate) > 0) || !(end > start)) throw new Error('原片音轨不完整，请重新导出')
    audio = {
      codec: track.codec_name,
      start,
      end,
      rate: Number(track.sample_rate),
      channels: track.channels ?? 0,
      sampleFormat: Number(track.bits_per_raw_sample) > 16 ? 's32' : 's16',
    }
  }
  return {
    path,
    width: turn ? video.height : video.width,
    height: turn ? video.width : video.height,
    rotated: !!rotated,
    codec: video.codec_name,
    fps,
    rate,
    frames,
    duration,
    still,
    audio,
  }
}

function fits(actual: Clip, expected: { width: number; height: number; frames: number; fps: number }): boolean {
  return (
    !actual.still &&
    actual.width === expected.width &&
    actual.height === expected.height &&
    actual.frames === expected.frames &&
    Math.abs(actual.fps - expected.fps) < 1e-6
  )
}

/** Keep the exact original PCM sample interval, including a boundary that falls between Tela's millisecond conditioning ticks. */
function dubSound(source: Clip, lock?: [number, number]): string[] {
  if (!lock)
    return [
      '-map',
      '1:a:0',
      '-af',
      `apad,atrim=end_sample=${Math.round(source.duration * 32000)}`,
      '-ar',
      '32000',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
    ]
  const { rate, channels, sampleFormat } = source.audio!
  const total = Math.round(source.duration * rate)
  const start = Math.round(lock[0] * rate),
    end = Math.round(lock[1] * rate)
  const filters: string[] = []
  const parts: string[] = []
  const segment = (stream: number, from: number, to: number) => {
    if (to <= from) return
    const out = `[part${parts.length}]`
    const layout = channels === 1 ? 'mono' : 'stereo'
    filters.push(
      `[${stream}:a:0]aresample=${rate}:first_pts=0,aformat=sample_fmts=${sampleFormat}:channel_layouts=${layout},${stream === 1 ? 'apad,' : ''}atrim=start_sample=${from}:end_sample=${to},asetpts=N/SR/TB${out}`,
    )
    parts.push(out)
  }
  segment(1, 0, start)
  segment(0, start, end)
  segment(1, end, total)
  filters.push(`${parts.join('')}concat=n=${parts.length}:v=0:a=1[sound]`)
  return ['-filter_complex', filters.join(';'), '-map', '[sound]', '-c:a', 'flac', '-sample_fmt', sampleFormat, '-strict', 'experimental']
}

export class FilmMedia {
  readonly ffmpeg: string
  readonly ffprobe: string
  readonly #run: ProcessService['run']
  readonly #signal: AbortSignal

  constructor(ctx: Pick<PluginContext, 'process'>, ffmpeg: string, signal: AbortSignal) {
    this.ffmpeg = ffmpeg
    this.ffprobe = join(dirname(ffmpeg), `ffprobe${extname(ffmpeg)}`)
    this.#signal = signal
    this.#run = (options) => ctx.process.run(options)
  }

  async #exec(args: string[], problem: string, onLine?: RunSpec['onLine'], probe = false) {
    this.#signal.throwIfAborted()
    const { code } = await this.#run({
      name: probe ? 'ffprobe' : 'FFmpeg',
      command: probe ? this.ffprobe : this.ffmpeg,
      args: ['-v', 'error', ...(probe ? [] : ['-nostdin', '-xerror']), ...args],
      signal: this.#signal,
      timeoutMs: probe ? 30_000 : 600_000,
      log: { skip: true },
      onLine,
    }).catch(() => {
      this.#signal.throwIfAborted()
      throw new Error('请检查 FFmpeg 和 ffprobe 是否安装完整')
    })
    this.#signal.throwIfAborted()
    if (code !== 0) throw new Error(problem)
  }

  async #probe(path: string): Promise<Clip> {
    if (!isAbsolute(path) || !/\.(?:mp4|mov|webm|mkv|avi|png|jpe?g|webp)$/i.test(path))
      throw new Error('请使用本机视频或 PNG、JPEG、WebP 图片')
    const lines: string[] = []
    await this.#exec(
      [
        '-read_intervals',
        '%+#20000',
        '-show_entries',
        'format=format_name:stream=index,codec_type,codec_name,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,nb_frames,start_time,duration,sample_rate,channels,bits_per_raw_sample:stream_side_data=rotation:packet=stream_index,pts_time,duration_time',
        '-of',
        'json=compact=1',
        '-format_whitelist',
        'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,png_pipe,jpeg_pipe,webp_pipe,image2',
        ...input(path),
      ],
      badFile,
      (stream, line) => {
        if (stream === 'stdout') lines.push(line)
      },
      true,
    )
    let report: Probe
    try {
      report = JSON.parse(lines.join('\n')) as Probe
    } catch {
      throw new Error(badFile)
    }
    if (!report?.streams || !report.packets || !report.format) throw new Error(badFile)
    return readProbe(path, report)
  }

  async inspect(r: GenerateRequest, spec: FilmSpec): Promise<Footage> {
    const source = await this.#probe(r.media![0]!)
    if (
      source.still ||
      source.width !== r.width ||
      source.height !== r.height ||
      Math.abs(source.duration - r.duration!) > 0.5 / source.fps
    )
      throw new Error('原片的大小或时长已变化，请重新导入')
    const grid = timeline(source.width, source.height, source.duration, spec.conform)
    const adapt = !fits(source, { ...grid, fps: nativeRate }) || source.rotated
    if (adapt && !spec.conform) throw new Error(nativeIssue)
    if (spec.kind === 'remake' && spec.frames.some((n) => n >= grid.count)) throw new Error('关键帧超出原片的有效画面')
    if (spec.kind === 'videoEdit' && spec.mode === 'dub') {
      if (!['h264', 'hevc', 'av1', 'vp9', 'mpeg4'].includes(source.codec))
        throw new Error('当前编码无法无损复制到 MP4，请先导出 H.264 视频')
      if (spec.lock) {
        const [start, end] = spec.lock
        const a = source.audio
        if (!a || start < a.start - 0.5 / a.rate || end > Math.min(source.duration, a.end) + 0.5 / a.rate)
          throw new Error('锁定的对白需要原片音轨完整覆盖这段时间；无声视频请关闭锁定')
        if (![1, 2].includes(a.channels)) throw new Error('锁定对白请使用单声道或立体声音轨')
        const n = Math.round(end * a.rate) - Math.round(start * a.rate)
        if (n < 1 || n >= Math.round(source.duration * a.rate)) throw new Error('锁定区间须保留至少一个采样点，且不可覆盖整段')
      }
    }
    const other: Clip[] = []
    for (const path of r.media!.slice(1)) {
      const clip = await this.#probe(path)
      if (!clip.still && (spec.kind === 'remake' || !fits(clip, source)))
        throw new Error(spec.kind === 'remake' ? '每个关键帧都需要一张修改图' : align)
      if (clip.width !== source.width || clip.height !== source.height) throw new Error('修改图或蒙版必须和视频画面等大')
      if (clip.rotated && !spec.conform) throw new Error('带旋转信息的蒙版或修改图请先选择适配规格')
      other.push(clip)
    }
    let encoder: string[] = []
    if (spec.kind !== 'videoEdit' || spec.mode !== 'dub') {
      // The app's LGPL build may have NVENC but no x264. Tela's own `auto` probes the hardware when rendering.
      const encoders = new Set<string>()
      await this.#exec(['-hide_banner', '-encoders'], '无法查询 FFmpeg 编码器', (stream, line) => {
        const name = stream === 'stdout' && /^ V\S{5}\s+(\S+)/.exec(line)?.[1]
        if (name) encoders.add(name)
      })
      if (encoders.has('libx264')) encoder = ['-c:v', 'libx264', '-crf', '16']
      else if (encoders.has('h264_nvenc')) encoder = ['-c:v', 'h264_nvenc', '-cq', '16']
      else throw new Error('Tela 需要带有 libx264 或 H.264 NVENC 的 FFmpeg，请先安装')
    }
    return { source, other, grid, adapt, encoder }
  }

  async prepare(work: string, { source, other, grid, adapt }: Footage): Promise<string[]> {
    const paths: string[] = []
    for (const [i, clip] of [source, ...other].entries()) {
      const { x, y, width, height, frames } = grid
      const border = width !== clip.width || height !== clip.height
      if (!clip.rotated && (!adapt || (clip.still && !border))) {
        paths.push(clip.path)
        continue
      }
      const target = join(work, `input-${i}.${clip.still ? 'png' : 'mkv'}`)
      const filters: string[] = []
      if (!clip.still) filters.push('fps=24:round=near:eof_action=pass', `tpad=stop_mode=clone:stop=17`, `trim=end_frame=${frames}`)
      if (border)
        filters.push(
          'format=gbrp',
          `pad=${width}:${height}:${x}:${y}`,
          `fillborders=${x}:${width - clip.width - x}:${y}:${height - clip.height - y}:smear`,
        )
      const args = [...input(clip.path), '-map', '0:v:0', '-map_metadata', '-1']
      if (filters.length) args.push('-vf', filters.join(','))
      if (clip.still) args.push('-frames:v', '1', '-update', '1', '-pix_fmt', 'rgb24')
      else {
        args.push('-c:v', 'ffv1')
        if (i === 0 && source.audio)
          args.push(
            '-map',
            '0:a:0',
            '-af',
            `aresample=32000:first_pts=0,apad,atrim=end_sample=${Math.round((frames * 32000) / nativeRate)}`,
            '-ac',
            '2',
            '-c:a',
            'pcm_f32le',
          )
      }
      await this.#exec([...args, target], 'FFmpeg 无法适配画面，请检查素材编码和临时磁盘空间')
      if (!clip.still && !fits(await this.#probe(target), { ...grid, fps: nativeRate }))
        throw new Error('适配后未能保留完整时间轴，请检查源视频')
      paths.push(target)
    }
    return paths
  }

  async finish(dir: string, rendered: string, { source, grid, adapt, encoder }: Footage, spec: FilmSpec): Promise<Output> {
    const dub = spec.kind === 'videoEdit' && spec.mode === 'dub'
    const file = join(dir, 'video.mp4')
    const { width, height, fps, rate, frames, duration, audio } = source
    const common = ['-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', file]
    if (dub) {
      const generated = await wavDuration(rendered).catch(() => 0)
      if (generated + 0.025 < duration || generated > grid.frames / nativeRate + 0.1)
        throw new Error('生成的配音时长异常，请检查模型并重试')
      await this.#exec(
        [...input(source.path), ...input(rendered), '-map', '0:v:0', '-c:v', 'copy', ...dubSound(source, spec.lock), ...common],
        '无法将配音与原片无损合并，请检查视频编码和音轨格式',
      )
    } else {
      const raw = await this.#probe(rendered)
      if (!fits(raw, { ...grid, fps: nativeRate })) throw new Error(badOutput)
      if (!adapt && !audio && !raw.audio) await rename(rendered, file)
      else {
        const args = [...input(rendered), ...(audio ? input(source.path) : []), '-map', '0:v:0']
        if (adapt) {
          const restore = `format=yuv444p,crop=${width}:${height}:${grid.x}:${grid.y}:exact=1,fps=${rate}:round=near:eof_action=pass,trim=end_frame=${frames}`
          args.push('-vf', restore, '-pix_fmt', width % 2 || height % 2 ? 'yuv444p' : 'yuv420p', ...encoder)
        } else args.push('-c:v', 'copy')
        if (audio) {
          args.push('-map', '1:a:0')
          if (['aac', 'mp3', 'opus', 'ac3', 'eac3', 'alac'].includes(audio.codec)) args.push('-c:a', 'copy')
          else args.push('-c:a', 'flac', '-strict', 'experimental')
        }
        await this.#exec([...args, ...common], 'FFmpeg 无法还原画面或原声，请检查视频编码和磁盘空间')
      }
    }
    const out = await this.#probe(file)
    if (
      !fits(out, source) ||
      !!out.audio !== (dub || !!audio) ||
      (dub && (out.codec !== source.codec || Math.abs(out.audio!.end - duration) > 0.002))
    )
      throw new Error(badOutput)
    return { kind: 'video', file, mime: 'video/mp4', width, height, fps, duration }
  }
}
