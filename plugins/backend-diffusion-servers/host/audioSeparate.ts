import { randomInt } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { CancelSignal, Made } from '@picreation/plugin-api'
import { failure, probe, run, studioCommand } from './audioRun.ts'
import { checkSamRuntime, type SamRun, tooLong } from './audioSam.ts'
import type { AudioCheck, AudioRun, StudioAudio } from './audioTypes.ts'
import { wavDuration } from './wav.ts'

const rate = 48000
const recordingLimit = (e: AudioCheck) =>
  e.id === 'align' ? { seconds: 300, problem: '台词对齐每次最多处理 5 分钟，请按台词分段裁剪素材' } : { seconds: 60, problem: tooLong }
const ff = ['-v', 'error', '-nostdin', '-xerror']
const needAudio = '请选择带有可读取音轨的录音或视频'
const needVideo = '画面引导需要可读取的原视频和同尺寸的黑白蒙版'
const badMask = '逐帧蒙版的宽高、帧率和时长应与原视频一致'
const timing = '素材的实际时长与录入信息不同，请重新导入后再标记声音'
const invalidPair = 'SAM Audio 未返回完整、等长的目标声和剩余声，请检查模型和磁盘空间'

// Force a single local demuxer, including for stills. A disguised playlist must never fetch another file.
const formats: Record<string, string> = {
  '.wav': 'wav',
  '.mp3': 'mp3',
  '.mp4': 'mov',
  '.webm': 'matroska',
  '.png': 'png_pipe',
  '.jpg': 'jpeg_pipe',
  '.jpeg': 'jpeg_pipe',
  '.webp': 'webp_pipe',
}
function input(path: string) {
  const format = formats[extname(path).toLowerCase()]
  if (!format) throw failure('invalid_input', '不支持该素材格式')
  return ['-protocol_whitelist', 'file', '-f', format, '-i', path]
}

interface Stream {
  codec_type: string
  duration?: string
  start_time?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  nb_frames?: string
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number }[]
}

async function tracks(e: AudioCheck, ffprobe: string, path: string, reason: string, signal?: CancelSignal) {
  if (!(await stat(path).catch(() => undefined))?.isFile()) throw failure('invalid_input', '找不到素材文件，请重新导入')
  const entries =
    'stream=codec_type,start_time,duration,width,height,avg_frame_rate,nb_frames:stream_disposition=attached_pic:stream_side_data=rotation:format=duration'
  const data = await probe<{ streams: Stream[]; format?: { duration?: string } }>(
    e,
    ffprobe,
    ['-v', 'error', '-show_entries', entries, '-of', 'json', ...input(path)],
    reason,
    signal,
  )
  const audio = data.streams?.find((s) => s.codec_type === 'audio')
  const v = data.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!v) return { audio, duration: Number(audio?.duration ?? data.format?.duration) }
  const [num, den] = (v.avg_frame_rate ?? '').split('/').map(Number)
  const fps = num && den ? num / den : 0
  const rotated = v.side_data_list?.some((s) => Math.abs(s.rotation ?? 0) % 180 === 90)
  const width = rotated ? v.height : v.width
  const height = rotated ? v.width : v.height
  if (!width || !height || Math.max(width, height) > 4096) throw failure('invalid_input', '请将视频或蒙版的长边限制在 4096 像素以内')
  return {
    audio,
    duration: Number(v.duration ?? data.format?.duration),
    video: { width, height, fps, count: Number(v.nb_frames), start: Number(v.start_time ?? 0) },
  }
}

export async function inspectRecording(e: AudioCheck, signal?: CancelSignal) {
  const limit = recordingLimit(e)
  const command = await e.ctx.components.need('ffmpeg').catch(() => {
    throw failure('missing_runtime', '读取音轨需要 FFmpeg 和 ffprobe，请在「运行组件」中安装或修复 FFmpeg')
  })
  const ffprobe = join(dirname(command), `ffprobe${extname(command)}`)
  const [source, mask] = e.request.media!
  const { audio, video, duration } = await tracks(e, ffprobe, source!, needAudio, signal)
  if (!audio) throw failure('invalid_input', needAudio)
  if (video) {
    if (!(video.fps > 0 && video.fps <= 60) || !Number.isFinite(video.start))
      throw failure('invalid_input', '请选择帧率明确且不超过 60 帧/秒的视频')
    if (duration > limit.seconds) throw failure('invalid_input', limit.problem)
    if (!(duration > 0) || Math.abs(duration - e.request.duration!) > 0.5 / video.fps + 0.001) throw failure('invalid_input', timing)
    const from = Number(audio.start_time ?? video.start) - video.start
    if (from >= duration || from + Number(audio.duration) <= 0) throw failure('invalid_input', '音轨与视频画面没有重叠，请检查素材时间轴')
  } else if (mask || /\.(?:mp4|webm)$/i.test(source!)) throw failure('invalid_input', needVideo)
  // MP3 frame tables may include encoder delay. The decoded sample count below is authoritative.
  else if (duration > limit.seconds + 0.1) throw failure('invalid_input', limit.problem)
  if (mask && video) {
    const ref = await tracks(e, ffprobe, mask, needVideo, signal)
    const v = ref.video
    if (!v || v.width !== video.width || v.height !== video.height) throw failure('invalid_input', needVideo)
    if (
      /\.(?:mp4|webm)$/i.test(mask) &&
      (!(ref.duration > 0) ||
        Math.abs(ref.duration - duration) > 0.5 / video.fps + 0.001 ||
        Math.abs(v.fps - video.fps) > 0.01 ||
        (v.count && video.count && v.count !== video.count))
    )
      throw failure('invalid_input', badMask)
  }
  return { command, source: source!, mask, video }
}

type Recording = Awaited<ReturnType<typeof inspectRecording>>

/** Preserve late audio (and trim preroll) before WAV discards timestamps. Each visual starts at its first frame. */
export async function extractRecording(e: AudioRun<StudioAudio>, work: string, { command, source, video }: Recording) {
  const limit = recordingLimit(e)
  e.job.progress({ phase: '对齐原始音轨' })
  const audio = join(work, 'input.wav')
  const samples = Math.round(e.request.duration! * rate)
  const filters = video
    ? `asetpts=PTS-(${video.start})/TB,aresample=${rate}:async=1:first_pts=0,apad=whole_len=${samples},atrim=end_sample=${samples}`
    : `aresample=${rate},atrim=end_sample=${limit.seconds * rate + 1}`
  await run(
    e,
    [...ff, '-copyts', ...input(source), '-map', '0:a:0', '-af', filters, '-ac', '1', '-ar', String(rate), '-c:a', 'pcm_s16le', audio],
    { command, problem: needAudio },
  )
  const duration = await wavDuration(audio)
  if (duration > limit.seconds) throw failure('invalid_input', limit.problem)
  if (Math.abs(duration - e.request.duration!) > 0.001) throw failure('invalid_input', timing)
  return { audio, duration, rate }
}

export async function prepareRecording(e: SamRun, work: string, recording: Recording) {
  const spec = e.request.creation!.studio!
  if (spec.kind !== 'separate') throw failure('invalid_input', needAudio)
  const { command, source, mask } = recording
  const { audio, duration } = await extractRecording(e, work, recording)
  if (spec.anchors.some(({ end }) => end > duration + 1 / rate)) throw failure('invalid_input', timing)
  const args = ['--audio', audio]
  if (spec.anchors.length) {
    const spans = spec.anchors.map(({ positive, start, end }) => [positive ? '+' : '-', start, end])
    args.push('--request-option', `anchors=${JSON.stringify(spans)}`)
  }
  if (mask) {
    const still = spec.visual === 'image'
    e.job.progress({ phase: still ? '提取首帧声音来源' : '逐帧标出声音来源' })
    const reference = join(work, still ? 'masked.png' : 'masked.mkv')
    // Multiply *RGB* by the mask's luminance, not YUV (zeroing chroma would turn black green).
    // The PE encoder uses 336×336. Downsize here since audio.cpp keeps the decoded video in host RAM.
    const graph =
      '[0:V:0]settb=AVTB,setpts=PTS-STARTPTS,format=gbrp[rgb];' +
      '[1:V:0]settb=AVTB,setpts=PTS-STARTPTS,format=gray,format=gbrp[mask];' +
      '[rgb][mask]blend=all_mode=multiply:shortest=1,scale=336:336:flags=bicubic,setsar=1[ref]'
    const encode = still
      ? ['-frames:v', '1', '-pix_fmt', 'rgb24', '-update', '1']
      : ['-t', String(duration), '-fps_mode', 'passthrough', '-c:v', 'ffv1', '-pix_fmt', 'bgr0']
    await run(
      e,
      [
        ...ff,
        ...input(source),
        ...input(mask),
        '-filter_complex_threads',
        '1',
        '-filter_complex',
        graph,
        '-map',
        '[ref]',
        '-an',
        '-map_metadata',
        '-1',
        ...encode,
        reference,
      ],
      { command, problem: still ? needVideo : badMask },
    )
    args.push('--request-option', `reference_${spec.visual}_file=${reference}`)
  }
  return { args, duration }
}

/** The codec may round up by one partial 40 ms frame. Never pad a missing or truncated stem to look complete. */
export async function finishPair(e: SamRun, command: string, work: string, folder: string, duration: number): Promise<Made['outputs']> {
  const names = ['target.wav', 'residual.wav']
  const samples = Math.round(duration * rate)
  const [target, residual] = await Promise.all(names.map(async (name) => Math.round((await wavDuration(join(work, name))) * rate)))
  if (target !== residual || (target !== samples && target !== Math.ceil(samples / 1920) * 1920))
    throw failure('invalid_output', invalidPair)
  const args = [...ff, ...names.flatMap((name) => input(join(work, name)))]
  const outputs = names.map((name, index) => {
    const file = join(folder, name)
    args.push('-map', `${index}:a:0`, '-af', `atrim=end_sample=${samples}`, '-ac', '1', '-ar', String(rate), '-c:a', 'pcm_s16le', file)
    return { kind: 'audio' as const, file, mime: 'audio/wav', duration }
  })
  await run(e, args, { command, problem: invalidPair })
  for (const output of outputs) {
    if ((await wavDuration(output.file)) !== duration) throw failure('invalid_output', invalidPair)
  }
  return outputs
}

export async function separateAudio(e: SamRun): Promise<Made> {
  const { job, request } = e
  job.progress({ phase: '检查 SAM Audio 和素材' })
  const model = await checkSamRuntime(e, job.signal)
  const recording = await inspectRecording(e, job.signal)
  const folder = await mkdtemp(join(request.dir, 'stems-'))
  const work = join(folder, 'work')
  try {
    await mkdir(work)
    const { args, duration } = await prepareRecording(e, work, recording)
    const seed = request.seed ?? randomInt(2 ** 32)
    const text = request.prompt.trim()
    job.progress({ phase: '分离目标声与剩余声' })
    await run(e, [
      ...studioCommand({ ...e, model }),
      '--model-spec-override',
      'embedded',
      '--text',
      text.startsWith('--') ? ` ${text}` : text,
      '--seed',
      String(seed),
      ...args,
      '--out-dir',
      work,
    ])
    job.progress({ phase: '校准两条音轨的时长' })
    const outputs = await finishPair(e, recording.command, work, folder, duration)
    await rm(work, { recursive: true, force: true })
    if (job.signal.aborted) throw job.signal.reason
    return { outputs, seed }
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    if (job.signal.aborted) throw job.signal.reason
    if (error instanceof Error && 'syscall' in error) throw failure('engine_error', '无法保存分离音轨，请检查磁盘空间和文件权限')
    throw error
  }
}
