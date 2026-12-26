import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Made } from '@picreation/plugin-api'
import { ffmpeg, run, videoOutput, type MediaContext } from './run.ts'
import type { Execution } from './types.ts'

interface Stream {
  codec_type: string
  codec_name: string
  width: number
  height: number
  avg_frame_rate?: string
  r_frame_rate?: string
  disposition?: { attached_pic: number }
  tags?: { rotate?: string }
  side_data_list?: { rotation?: number }[]
}

export async function mediaSource(e: MediaContext, input: string) {
  const entries =
    'stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:stream_tags=rotate:stream_side_data=rotation'
  const text = await ffmpeg(e, ['-v', 'error', '-protocol_whitelist', 'file', '-show_entries', entries, '-of', 'json', input], true)
  const { streams } = JSON.parse(text) as { streams: Stream[] }
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video) throw new Error('NCNN 读不出输入文件的画面')
  const audio = streams.find((s) => s.codec_type === 'audio')
  const rate = [video.avg_frame_rate, video.r_frame_rate].find((r) => r && /^[1-9]\d*\/[1-9]\d*$/.test(r))
  // FFmpeg rotates portrait footage when decoding it to PNGs.
  const rotation = video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? Number(video.tags?.rotate ?? 0)
  const turned = Math.abs(rotation) % 180 === 90
  return {
    input,
    rate,
    audio,
    codec: video.codec_name,
    rotation,
    width: turned ? video.height : video.width,
    height: turned ? video.width : video.height,
  }
}

const pattern = (dir: string) => join(dir.replaceAll('%', '%%'), '%08d.png')

export async function renderFrames(
  e: Execution,
  { input, rate, audio }: Awaited<ReturnType<typeof mediaSource>>,
  { multiplier = 1, options, resize = [] }: { multiplier?: number; options(target: number): string[]; resize?: string[] },
): Promise<Made> {
  if (!rate) throw new Error('NCNN 读不出视频的帧率')
  const [n, d] = rate.split('/')
  const fps = `${Number(n) * multiplier}/${d}`
  const mux: string[] = []
  if (audio) {
    const copy = ['aac', 'mp3', 'opus', 'flac'].includes(audio.codec_name)
    mux.push('-i', input, '-map', '0:v:0', '-map', '1:a:0', '-c:a', copy ? 'copy' : 'aac')
    if (!copy) mux.push('-b:a', '192k')
  }
  const { dir } = e.request
  const file = join(dir, 'video.mp4')
  const work = await mkdtemp(join(dir, 'frames-'))
  const frames = join(work, 'in')
  const result = join(work, 'out')
  try {
    await mkdir(frames)
    await mkdir(result)
    e.job.progress({ phase: '拆分视频帧' })
    // Put variable-rate inputs on an even timeline before the PNG sequence loses the timestamps.
    // prettier-ignore
    await ffmpeg(e, [
      '-v', 'error', '-nostdin', '-xerror', '-i', input, '-map', '0:V:0',
      '-vf', `fps=${rate}`, '-pix_fmt', 'rgb24', pattern(frames),
    ])
    const count = (await readdir(frames)).length
    if (multiplier > 1 && count < 2) throw new Error('RIFE 补帧至少需要两帧画面')
    if (!count) throw new Error('NCNN 没有读取到视频帧')
    const target = count * multiplier
    await run(e, ['-i', frames, '-o', result, ...options(target)], dirname(e.command))
    // These CLIs can exit successfully after a frame failed to save; image2 would silently stop at the gap.
    if ((await readdir(result)).length !== target) throw new Error('NCNN 输出的视频帧不完整，请检查磁盘空间')
    e.job.progress({ phase: '合成视频' })
    // The app's LGPL FFmpeg includes VP9, not libx264. A short soundtrack must not cut the picture short.
    // prettier-ignore
    await ffmpeg(e, [
      '-v', 'error', '-nostdin', '-xerror', '-framerate', fps, '-i', pattern(result), ...mux, ...resize,
      '-c:v', 'libvpx-vp9', '-crf', '24', '-b:v', '0', '-row-mt', '1', '-cpu-used', '4', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', file,
    ])
    const output = await videoOutput(e, file)
    if (output.width !== e.request.width || output.height !== e.request.height) throw new Error('NCNN 输出的视频尺寸与目标尺寸不符')
    return { outputs: [output] }
  } catch (error) {
    await rm(file, { force: true })
    await rm(join(dir, 'poster.png'), { force: true })
    throw error
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
