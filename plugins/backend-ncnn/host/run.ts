import { basename, dirname, extname, join } from 'node:path'
import type { Output } from '@picreation/plugin-api'
import type { Execution } from './types.ts'

/** Some NCNN programs echo the entire prompt, including any embedded newlines, on stderr. */
export async function run(e: Execution, args: string[], cwd = e.root): Promise<void> {
  const { job, command } = e
  const name = basename(command, extname(command))
  let memory = false
  let driver = false
  let storage = false
  let mismatch = false
  let step = 0
  job.progress({ phase: '加载模型' })
  const { code } = await e.ctx.process.run({
    name,
    command,
    args: e.cpu ? [...args, '-g', '-1'] : args,
    cwd,
    signal: job.signal,
    log: { skip: true },
    onLine(_, line) {
      memory ||= /out of (?:device |host |gpu )?memory|vkAllocateMemory failed|insufficient (?:v?ram|memory)|std::bad_alloc/i.test(line)
      storage ||= /no space left|disk (?:is )?full/i.test(line)
      mismatch ||= /^control image size must match (?:image-size|final canvas)/i.test(line)
      driver ||=
        /(?:no|cannot find|failed to (?:create|find)) (?:a |suitable )?vulkan (?:device|gpu|instance)|vk_error_incompatible_driver|invalid gpu device/i.test(
          line,
        )
      const m = /\bstep\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/i.exec(line)
      if (m && Number(m[1]) > step && Number(m[1]) <= Number(m[2])) {
        step = Number(m[1])
        job.progress({ phase: '生成中', fraction: step / Number(m[2]) })
      }
    },
  })
  if (job.signal.aborted) throw job.signal.reason
  if (code === 0) return
  if (mismatch) throw new Error('构图与生成尺寸不同，请使用等大的控制图，或选择 Tile 放大')
  if (storage) throw new Error('NCNN 磁盘空间不足，请腾出空间后重试')
  if (memory) throw Object.assign(new Error('NCNN 内存或显存不足，请减小尺寸或减少参考图后重试'), { code: 'out_of_memory' })
  if (driver) throw new Error('NCNN 无法使用 Vulkan，请检查显卡驱动，或改用支持 CPU 的模型')
  throw new Error(`${name} ${code === null ? '被系统终止' : `退出（代码 ${code}）`}，请检查模型文件和显卡驱动`)
}

/** Preflight can inspect real inputs before a job exists. */
export type MediaContext = Pick<Execution, 'ctx' | 'request'> & { job?: Pick<Execution['job'], 'signal'> }

/** FFprobe ships beside the app's FFmpeg, including on Windows. */
export async function ffmpeg(e: MediaContext, args: string[], probe = false): Promise<string> {
  const ff = await e.ctx.components.need('ffmpeg')
  const command = probe ? join(dirname(ff), `ffprobe${extname(ff)}`) : ff
  const name = probe ? 'ffprobe' : 'FFmpeg'
  const lines: string[] = []
  const { code } = await e.ctx.process.run({
    name,
    command,
    args,
    signal: e.job?.signal,
    log: { skip: true },
    onLine(stream, line) {
      if (stream === 'stdout') lines.push(line)
    },
  })
  if (e.job?.signal.aborted) throw e.job.signal.reason
  if (code !== 0) {
    const media = e.request.kind === 'image' ? '图片' : '视频'
    throw new Error(`${name} 无法${probe ? '读取' : '处理'}${media}，请检查文件格式和磁盘空间`)
  }
  return lines.join('\n')
}

function rate(value?: string) {
  const [n, d] = (value ?? '').split('/').map(Number)
  return n && d ? n / d : 0
}

/** A model can round the requested length. Use the actual video stream, not the requested number of frames. */
export async function videoOutput(e: Execution, file: string): Promise<Extract<Output, { kind: 'video' }>> {
  const json = await ffmpeg(e, ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-show_format', '-of', 'json', file], true)
  const { streams, format } = JSON.parse(json) as {
    streams: { width: number; height: number; avg_frame_rate?: string; r_frame_rate?: string; duration?: string }[]
    format?: { duration?: string }
  }
  const v = streams[0]
  const duration = Number(v?.duration ?? format?.duration)
  const fps = rate(v?.avg_frame_rate) || rate(v?.r_frame_rate)
  if (!v?.width || !v.height || !(duration > 0) || !(fps > 0)) throw new Error('NCNN 返回的视频缺少画面、时长或帧率')
  const poster = join(e.request.dir, 'poster.png')
  await ffmpeg(e, ['-v', 'error', '-y', '-i', file, '-frames:v', '1', poster])
  const mime = file.endsWith('.webm') ? 'video/webm' : 'video/mp4'
  return { kind: 'video', file, mime, width: v.width, height: v.height, duration, fps, poster }
}
