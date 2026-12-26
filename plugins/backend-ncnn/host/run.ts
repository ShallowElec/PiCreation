import { basename, dirname, extname, join } from 'node:path'
import type { Output } from '@picreation/plugin-api'
import type { Execution } from './types.ts'

/** With no job H3 can only run its native planner, never sampling. */
export type Estimate = Pick<Execution, 'ctx' | 'command' | 'root' | 'request'> & { job?: never; cpu?: never; seed?: never }

/** Some NCNN programs echo the entire prompt, including any embedded newlines, on stderr. */
export async function run(e: Execution | Estimate, args: string[], cwd = e.root, env?: Record<string, string>): Promise<void> {
  const { job, command } = e
  const name = basename(command, extname(command))
  const studio = e.request.creation?.studio
  const segments = studio?.kind === 'direct' ? studio.segments.length : 1
  let segment = 1
  let memory = false
  let driver = false
  let storage = false
  let mismatch = false
  let mediaIssue: string | undefined
  let budget: string | undefined
  let minimum: string | undefined
  let shortfall = false
  let step = 0
  job?.progress({ phase: '加载模型' })
  const { code } = await e.ctx.process.run({
    name,
    command,
    args: !job ? ['--estimate-memory', ...args] : e.cpu ? [...args, '-g', '-1'] : args,
    cwd,
    env,
    signal: job?.signal,
    timeoutMs: job ? undefined : 120_000,
    log: { skip: true },
    onLine(_, line) {
      memory ||=
        /out of (?:device |host |gpu )?memory|vkAllocateMemory failed|insufficient (?:v?ram|memory)|std::bad_alloc|exceeds (?:the RAM budget|available memory)|needs at least \d+ MiB RAM|cannot fit \(available RAM|cannot allocate/i.test(
          line,
        )
      storage ||= /no space left|disk (?:is )?full|temporary disk space for paged weights/i.test(line)
      mismatch ||= /^control image size must match (?:image-size|final canvas)/i.test(line)
      driver ||=
        /(?:no|cannot find|failed to (?:create|find)) (?:a |suitable )?vulkan (?:device|gpu|instance)|vk_error_incompatible_driver|invalid gpu device/i.test(
          line,
        )
      driver ||= /failed to initialize Vulkan|requested Vulkan device is unavailable|Vulkan BF16 buffers are required/i.test(line)
      if (line.includes('conditioning sequence must contain')) mediaIssue = 'H3 提示词和参考素材超出 32768 个标记，请缩短文字或减少素材'
      if (line.includes('aspect ratio must be within')) mediaIssue = 'H3 参考图和视频的长边不能超过短边的 4 倍'
      if (line.includes('reference video needs at least 13 frames')) mediaIssue = 'H3 参考视频至少需要 13 帧（按 24 帧/秒）'
      if (/cannot (?:open|decode) reference|no decoded audio|unsupported PCM|invalid WAV/i.test(line))
        mediaIssue = '无法读取 H3 参考素材，请检查文件和格式'
      if (!job) {
        const plan = /^(Memory budget|Estimated minimum with disk paging) RAM (\d+) MiB, VRAM (\d+) MiB$/.exec(line)
        if (plan) {
          const size = `内存 ${plan[2]} MiB、显存 ${plan[3]} MiB`
          if (plan[1] === 'Memory budget') budget = size
          else minimum = size
        }
        // Auto budgets can exit successfully while reporting an infeasible plan on stderr.
        if (minimum && line.startsWith('Selected plan exceeds currently available memory.')) shortfall = true
        return
      }
      const clip = /^FL2VA segment (\d+)\/(\d+)$/.exec(line)
      if (clip && Number(clip[2]) === segments && Number(clip[1]) === segment + 1) {
        segment++
        step = 0
      }
      const m = /\b(DiT|step)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/i.exec(line)
      if (m && Number(m[2]) > step && Number(m[2]) <= Number(m[3])) {
        step = Number(m[2])
        const fraction = step / Number(m[3])
        if (m[1] === 'DiT') {
          job.progress({
            phase: segments > 1 ? `生成镜头 ${segment}/${segments}` : '生成视频',
            fraction: (0.95 * (segment - 1 + fraction)) / segments,
          })
          if (segment === segments && fraction === 1) job.progress({ phase: '解码画面与声音', fraction: 0.95 })
        } else job.progress({ phase: '生成中', fraction })
      }
    },
  })
  if (job?.signal.aborted) throw job.signal.reason
  if (code === 0 && !shortfall) {
    if (!job && (!minimum || !budget)) throw new Error('H3 没有返回内存估算，请更新 NCNN 引擎并检查显卡驱动')
    return
  }
  if (mismatch) throw new Error('构图与生成尺寸不同，请使用等大的控制图，或选择 Tile 放大')
  if (storage) throw new Error('NCNN 磁盘空间不足，请为输出和临时权重腾出空间后重试')
  if (memory || shortfall) {
    const detail = minimum && budget ? `（至少需要${minimum}；可用预算${budget}）` : ''
    throw Object.assign(new Error(`NCNN 内存或显存不足${detail}，请减小尺寸或减少参考素材后重试`), { code: 'out_of_memory' })
  }
  if (mediaIssue) throw new Error(mediaIssue)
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
