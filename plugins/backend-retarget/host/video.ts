import { stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { CancelSignal, PluginContext } from '@picreation/plugin-api'

export const FPS = 16
const INVALID = '无法读取动作视频，请重新选择 1 至 60 秒、每秒不超过 60 帧的 MP4 或 WebM 视频'
const CONTAINER = (path: string) => [
  '-protocol_whitelist',
  'file',
  '-f',
  extname(path).toLowerCase() === '.webm' ? 'matroska' : 'mov',
  '-i',
  path,
]
interface Stream {
  codec_type: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  nb_frames?: string
}
function rate(value?: string) {
  const [a, b] = (value ?? '').split('/').map(Number)
  return a && b ? a / b : 0
}

/** Keep FFmpeg under the same supervisor as inference. No user filenames from its diagnostics go to logs. */
export async function video(context: PluginContext, input: string, frames: number, signal?: CancelSignal) {
  const ffmpeg = await context.components.need('ffmpeg')
  const ffprobe = join(dirname(ffmpeg), `ffprobe${extname(ffmpeg)}`)
  async function run(command: string, args: string[], failure: string) {
    const lines: string[] = []
    const { code } = await context.process.run({
      command,
      args,
      signal,
      name: command === ffmpeg ? 'FFmpeg' : 'ffprobe',
      log: { skip: true },
      timeoutMs: command === ffprobe ? 15000 : 600000,
      onLine(stream, line) {
        if (stream === 'stdout') lines.push(line)
      },
      env: { SVT_LOG: '1' },
    })
    if (signal?.aborted) throw signal.reason
    if (code !== 0) throw new Error(failure)
    return lines.join('\n')
  }
  async function probe(path: string) {
    const info = await run(
      ffprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration,nb_frames:format=duration',
        '-of',
        'json',
        ...CONTAINER(path),
      ],
      INVALID,
    )
    const data = JSON.parse(info) as { streams?: Stream[]; format?: { duration?: string } }
    const stream = data.streams?.find((s) => s.codec_type === 'video')
    if (!stream?.width || !stream.height || stream.width * stream.height > 4096 ** 2 || Math.max(stream.width, stream.height) > 8192)
      throw new Error(INVALID)
    const duration = Number(data.format?.duration ?? stream.duration)
    const fps = rate(stream.avg_frame_rate) || rate(stream.r_frame_rate)
    return { stream, duration, fps, audio: !!data.streams?.some((s) => s.codec_type === 'audio') }
  }
  const donor = await probe(input)
  if (!(donor.duration >= 1 && donor.duration <= 60 && donor.fps > 0 && donor.fps <= 60)) throw new Error(INVALID)
  const duration = frames / FPS
  if (
    Math.round(donor.duration * FPS) !== frames ||
    Math.abs(Number(donor.stream.duration) - donor.duration) > Math.max(1 / donor.fps, 0.1)
  )
    throw new Error('动作画面时长与素材不一致，请先裁齐画面和声音并重新导入')
  const encoders = await run(ffmpeg, ['-hide_banner', '-encoders'], '请在设置中修复 FFmpeg 组件')
  const codec = /\blibx264\b/.test(encoders)
    ? ['libx264', '-crf', '18']
    : /\blibsvtav1\b/.test(encoders)
      ? ['libsvtav1', '-crf', '24', '-preset', '8']
      : /\blibvpx-vp9\b/.test(encoders)
        ? ['libvpx-vp9', '-b:v', '0', '-crf', '24', '-cpu-used', '4']
        : null
  if (!codec) throw new Error('FFmpeg 没有 H.264、SVT-AV1 或 VP9 编码器，请在设置中修复 FFmpeg')
  const common = ['-nostdin', '-hide_banner', '-v', 'error', '-xerror']
  return {
    async decode(path: string, width: number, height: number) {
      // Sample by presentation time, not every nth frame. A single hold at EOF accounts for container rounding.
      const fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
      await run(
        ffmpeg,
        [
          ...common,
          ...CONTAINER(input),
          '-map',
          '0:v:0',
          '-vf',
          `fps=${FPS}:start_time=0,${fit},tpad=stop_mode=clone:stop=1`,
          '-frames:v',
          String(frames),
          '-pix_fmt',
          'bgr24',
          '-f',
          'rawvideo',
          path,
        ],
        INVALID,
      )
      if ((await stat(path)).size !== frames * width * height * 3) throw new Error('未能读全动作视频的画面，请检查原片是否完整')
    },
    async encode(raw: string, file: string, width: number, height: number) {
      const audio = donor.audio
        ? [
            ...CONTAINER(input),
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-af',
            `aresample=48000:async=1:first_pts=0,apad,atrim=end=${duration}`,
            '-c:a',
            'aac',
            '-b:a',
            '192k',
          ]
        : ['-an']
      // A 1 kHz movie clock rounds odd frame counts at 16 fps. Use 3000 ticks per frame, with or without sound.
      await run(
        ffmpeg,
        [
          ...common,
          '-f',
          'rawvideo',
          '-pixel_format',
          'rgb24',
          '-video_size',
          `${width}x${height}`,
          '-framerate',
          String(FPS),
          '-i',
          raw,
          ...audio,
          '-c:v',
          ...codec,
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          '-movie_timescale',
          '48000',
          '-video_track_timescale',
          '48000',
          file,
        ],
        '动作视频合成失败，请检查临时空间和 FFmpeg 编码器',
      )
      const result = await probe(file)
      if (
        result.stream.width !== width ||
        result.stream.height !== height ||
        result.fps !== FPS ||
        Number(result.stream.nb_frames) !== frames ||
        Number(result.stream.duration) !== duration ||
        Math.abs(result.duration - duration) > 0.002 ||
        result.audio !== donor.audio
      )
        throw new Error('合成后的视频尺寸、时长或原声不完整，请检查 FFmpeg 组件')
    },
  }
}
