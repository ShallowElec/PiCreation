import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { GenerateRequest, Made } from '@picreation/plugin-api'
import type { AudioRun } from './audioTypes.ts'

const oneClip = '自动字幕需要一个带有语音的视频'
const noSpeech = '没有识别到带时间戳的语音，请检查视频声音和识别语言'
const invalid = 'audio.cpp 返回的字幕时间戳无效，请检查语音识别模型'
const rate = 16000

export function captionProblem(r: GenerateRequest): string | undefined {
  if (r.kind !== 'video' || r.task !== 'video-caption') return 'Cohere Transcribe 只支持给视频添加自动字幕'
  if (!r.media && !r.params) return
  if (r.media?.length !== 1 || !r.media[0]) return oneClip
  const language = r.params?.['language']
  if (language !== 'auto' && language !== 'zh' && language !== 'en') return '字幕语言请选择自动识别、中文或英文'
}

function time(sample: number): string {
  const ms = Math.round((sample * 1000) / rate)
  const pad = (n: number, size = 2) => String(Math.floor(n)).padStart(size, '0')
  return `${pad(ms / 3600000)}:${pad((ms / 60000) % 60)}:${pad((ms / 1000) % 60)},${pad(ms % 1000, 3)}`
}

/** Cohere timestamps Chinese tokenizer pieces, but English words. The CLI omits the file entirely for silence. */
async function subrip(path: string, portrait: boolean): Promise<string> {
  const json = await readFile(path, 'utf8').catch((cause: NodeJS.ErrnoException) => {
    throw new Error(cause.code === 'ENOENT' ? noSpeech : '无法读取识别结果，请检查磁盘空间和文件权限', { cause })
  })
  let words: unknown
  try {
    words = JSON.parse(json)
  } catch {
    // JSON parser diagnostics can contain the transcript.
    throw new Error(invalid)
  }
  if (!Array.isArray(words)) throw new Error(invalid)
  let text = ''
  let start = 0
  let end = 0
  let srt = ''
  let index = 0
  function flush() {
    // Keep the cue on one line and prevent SubRip and libass from interpreting tags, overrides or a second time range.
    const literal = text.replace(/[\\{<&]/g, (mark) => (mark === '{' ? '\\{' : mark) + '\u2060').replaceAll('-->', '-\u2060->')
    srt += `${++index}\n${time(start)} --> ${time(end)}\n${literal}\n\n`
    text = ''
  }
  for (const item of words) {
    const { word, start_sample: from, end_sample: to } = item ?? {}
    if (typeof word !== 'string' || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < end || to <= from)
      throw new Error(invalid)
    const piece = word.replaceAll('\0', '').replace(/\s+/g, ' ').trim()
    if (!piece) continue
    const space = /[\p{Script=Han}，。！？、]$/u.test(text) || /^[\p{Script=Han}，。！？、,.!?]/u.test(piece) ? '' : ' '
    const limit = /\p{Script=Han}/u.test(text + piece) ? (portrait ? 10 : 20) : portrait ? 22 : 42
    if (text && (from - end >= rate * 0.75 || to - start > rate * 5 || text.length + space.length + piece.length > limit)) flush()
    if (!text) start = from
    text += text ? space + piece : piece
    end = to
  }
  if (text) flush()
  if (!srt) throw new Error(noSpeech)
  return srt
}

// The app's LGPL builds omit libx264. Use the same MP4 alternatives as the video steps.
const encoders = [
  ['libx264', '-crf', '18', '-preset', 'medium'],
  ['h264_videotoolbox', '-allow_sw', '1', '-qmax', '32'],
  ['libsvtav1', '-crf', '24', '-preset', '8'],
  ['libvpx-vp9', '-crf', '24', '-b:v', '0', '-row-mt', '1', '-cpu-used', '4'],
]

export async function captionVideo(e: AudioRun<'cohere-transcribe'>): Promise<Made> {
  const { request: r, ctx, job } = e
  const problem = captionProblem(r)
  const input = r.media?.[0]
  if (problem || !input) throw new Error(problem ?? oneClip)
  const language = r.params?.['language']
  const { signal } = job
  if (signal.aborted) throw signal.reason
  const ffmpeg = await ctx.components.need('ffmpeg')
  const tools = { FFmpeg: ffmpeg, ffprobe: join(dirname(ffmpeg), `ffprobe${extname(ffmpeg)}`), 'audio.cpp': e.command }
  const work = await mkdtemp(join(r.dir, 'captions-'))
  let appleRefused = false
  async function run(name: keyof typeof tools, args: string[], message: string) {
    if (signal.aborted) throw signal.reason
    const out: string[] = []
    let missingFont = false
    const { code } = await ctx.process.run({
      name,
      command: tools[name],
      args,
      cwd: name === 'audio.cpp' ? dirname(e.command) : work,
      signal,
      log: { skip: true },
      onLine(stream, line) {
        if (name === 'audio.cpp') return
        if (stream === 'stdout') out.push(line)
        else if (line.startsWith('[h264_videotoolbox @')) appleRefused = true
        else missingFont ||= /failed to find any fallback with glyph/i.test(line)
      },
    })
    if (signal.aborted) throw signal.reason
    if (code !== 0) throw new Error(message)
    if (missingFont) throw new Error('当前字体无法显示字幕，请安装支持字幕语言的字体后重试')
    return out.join('\n')
  }
  try {
    const unsupported = '当前 FFmpeg 无法烧录字幕，请安装带有 libass 的 FFmpeg'
    const filters = await run('FFmpeg', ['-hide_banner', '-filters'], unsupported)
    if (!/\bsubtitles\s+V->V\b/.test(filters)) throw new Error(unsupported)
    const available = await run('FFmpeg', ['-hide_banner', '-encoders'], '无法读取 FFmpeg 编码器列表')
    const [encoder, alternate] = encoders.filter(([name]) => available.includes(` ${name} `))
    if (!encoder) throw new Error('当前 FFmpeg 没有可用的 H.264、AV1 或 VP9 视频编码器')
    job.progress({ phase: '提取语音' })
    const track = ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', input]
    const codec = (await run('ffprobe', track, '无法读取视频音轨')).trim()
    if (!codec) throw new Error('视频没有音轨，请选择带有语音的视频')
    const sound = ['aac', 'mp3', 'opus', 'flac'].includes(codec) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']
    const audio = join(work, 'speech.wav')
    const words = join(work, 'words.json')
    // Pad a delayed audio track to the video clock before the WAV discards its timestamps.
    const extract = ['-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(rate), '-c:a', 'pcm_s16le']
    await run('FFmpeg', ['-v', 'error', '-nostdin', '-i', input, ...extract, audio], '无法提取语音，请确认视频有可读取的音轨')
    job.progress({ phase: '识别字幕' })
    const asr = ['--task', 'asr', '--family', 'cohere_asr2', '--model', e.model, '--backend', e.device]
    asr.push('--audio', audio, '--words-out', words)
    if (language !== 'auto') asr.push('--language', String(language))
    await run('audio.cpp', asr, 'audio.cpp 语音识别失败，请检查 Cohere Transcribe 模型和运行设备')
    await writeFile(join(work, 'captions.srt'), await subrip(words, r.width < r.height))
    job.progress({ phase: '烧录字幕' })
    const filter =
      "crop=trunc(iw/2)*2:trunc(ih/2)*2,subtitles=filename=captions.srt:force_style='Fontsize=14,MarginV=16,Outline=1,Shadow=0.5'"
    const clip = join(work, 'video.mp4')
    const burn = (options: string[]) => {
      // prettier-ignore
      const args = [
        '-v', 'warning', '-nostdin', '-y', '-i', input, '-map', '0:V:0', '-map', '0:a:0', '-vf', filter,
        '-c:v', ...options, '-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough', ...sound, '-movflags', '+faststart', clip,
      ]
      return run('FFmpeg', args, 'FFmpeg 无法烧录字幕，请检查视频格式、编码器和磁盘空间')
    }
    try {
      await burn(encoder)
    } catch (error) {
      if (!alternate || !appleRefused || signal.aborted) throw error
      await burn(alternate)
    }
    const entries = 'stream=width,height,avg_frame_rate,duration:format=duration'
    const probe = ['-v', 'error', '-select_streams', 'v:0', '-show_entries', entries, '-of', 'json', clip]
    const info = await run('ffprobe', probe, '无法读取字幕视频')
    const { streams, format } = JSON.parse(info) as {
      streams: { width: number; height: number; avg_frame_rate: string; duration?: string }[]
      format?: { duration?: string }
    }
    const video = streams[0]
    const [n, d] = (video?.avg_frame_rate ?? '').split('/').map(Number)
    const fps = n && d ? n / d : 0
    const duration = Number(video?.duration ?? format?.duration)
    if (!video?.width || !video.height || !(fps > 0) || !(duration > 0)) throw new Error('字幕视频缺少画面、帧率或时长')
    const still = join(work, 'poster.png')
    await run('FFmpeg', ['-v', 'error', '-nostdin', '-i', clip, '-frames:v', '1', still], '无法生成字幕视频封面')
    const file = join(r.dir, 'video.mp4')
    const poster = join(r.dir, 'poster.png')
    await rename(clip, file)
    await rename(still, poster)
    return { outputs: [{ kind: 'video', file, mime: 'video/mp4', width: video.width, height: video.height, fps, duration, poster }] }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
