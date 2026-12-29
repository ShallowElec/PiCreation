/** FFmpeg's optional Whisper filter runs on the chosen audio trim. Only the editor can accept the resulting captions. */
import { constants } from 'node:fs'
import { copyFile, lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { SourceWindow } from '../shared/timeline'
import { sourceStart, travel } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import type { FilmRuntime } from './render'

interface Transcription {
  source: string
  sound: SourceWindow
  fps: number
  language: 'auto' | 'zh' | 'en'
  models: string
  /** Where it makes a folder of its own, for as long as it runs. */
  temp: string
  signal: AbortSignal
  runtime(): Promise<FilmRuntime>
}

export async function transcribe({ source, sound, fps, language, models, temp, signal, runtime }: Transcription): Promise<string> {
  if (sound.retime?.freeze || sound.retime?.reverse) throw new KernelError('invalid', '请在倒放或定格前转写原声')
  const model = join(models, 'whisper', 'ggml-base.bin')
  const file = await lstat(model).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!file?.isFile()) throw new KernelError('unavailable', '模型库缺少 whisper/ggml-base.bin')
  signal.throwIfAborted()
  const tools = await runtime()
  const options: string[] = []
  const help = await tools.process.run({
    name: 'FFmpeg',
    command: tools.ffmpeg,
    args: ['-nostdin', '-hide_banner', '-h', 'filter=whisper'],
    signal,
    onLine: (_stream, line) => options.push(line),
  })
  if (
    help.code !== 0 ||
    !['model', 'language', 'destination', 'format', 'use_gpu', 'queue'].every((key) =>
      options.some((line) => line.trimStart().startsWith(key + ' ')),
    )
  )
    throw new KernelError('unavailable', '当前 FFmpeg 不支持 Whisper 转写')
  const dir = await mkdtemp(join(temp, 'picreation-speech-'))
  try {
    // Fixed relative names keep the user's paths out of filter syntax and keep subtitle text out of process logs.
    await copyFile(model, join(dir, 'model.bin'), constants.COPYFILE_FICLONE)
    signal.throwIfAborted()
    // Whisper hears the file at the file's own speed, at which it recognises speech best, and answers in the file's time.
    const duration = String(travel(sound, sound.frames) / fps)
    const filter = `atrim=duration=${duration},asetpts=PTS-STARTPTS,aresample=16000,whisper=model=model.bin:language=${language}:queue=20:use_gpu=false:destination=captions.srt:format=srt`
    const ended = await tools.process.run({
      name: 'FFmpeg',
      command: tools.ffmpeg,
      cwd: dir,
      signal,
      args: [
        '-nostdin',
        '-v',
        'error',
        '-ss',
        String(sourceStart(sound) / fps),
        '-t',
        duration,
        '-i',
        source,
        '-map',
        '0:a:0',
        '-af',
        filter,
        '-f',
        'null',
        '-',
      ],
      onLine: () => undefined,
    })
    signal.throwIfAborted()
    if (ended.code !== 0) throw new KernelError('unavailable', '转写失败，请检查音频和 Whisper 模型')
    const text = await readFile(join(dir, 'captions.srt'), 'utf8')
    if (!text.trim()) throw new KernelError('unavailable', '没有识别到对白')
    return text
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
