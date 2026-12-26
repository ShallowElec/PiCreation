import { randomInt } from 'node:crypto'
import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { CancelSignal, GenerateRequest, Made, StudioData } from '@picreation/plugin-api'
import { failure, run, studioCommand, studioDevice } from './audioRun.ts'
import { extractRecording, inspectRecording } from './audioSeparate.ts'
import type { AudioRun, SpeechKind } from './audioTypes.ts'
import { AUDIO_VERSION } from './release.ts'
import { wavDuration } from './wav.ts'

const terms = `从 https://huggingface.co/audio-cpp/audio.cpp-gguf 下载 Qwen 模型；如有需要，同时安装并启用 https://github.com/0xShug0/audio.cpp/releases/tag/${AUDIO_VERSION} 的本机引擎。模型和引擎采用 Apache-2.0，允许商用；再分发须附许可、保留版权和适用的声明，修改须标明，不授予商标权。请确认你有权使用输入素材。`

export const speechModels = [
  {
    id: 'qwen3-forced-aligner',
    kind: 'align',
    task: 'studio-audio',
    name: 'Qwen3-ForcedAligner 0.6B · Q8',
    note: '台词对齐',
    tip: '将逐字稿对齐到不超过 5 分钟的录音或视频；需 FFmpeg，支持普通话、粤语等 11 种语言。',
    path: 'Qwen3-ForcedAligner-0.6B-GGUF/qwen3-forced-aligner-0.6b-q8_0.gguf',
    size: 1142622368,
    sha256: 'd37d7be5f34ee71a495fe7f391267f1cab88e91b7b7b257df07061eecdea936e',
    licence: {
      name: 'Apache-2.0 + MIT',
      commercial: true,
      url: 'https://huggingface.co/Qwen/Qwen3-ForcedAligner-0.6B',
      terms:
        terms +
        `日语分词使用 Nagisa（MIT），再分发还须保留版权及许可全文：https://github.com/0xShug0/audio.cpp/blob/${AUDIO_VERSION}/tests/qwen3_forced_aligner/LICENSE.nagisa 。韩语词典来自 Qwen ASR（Apache-2.0）。`,
    },
  },
  {
    id: 'qwen3-voice-design',
    kind: 'voice',
    task: 'studio-audio',
    name: 'Qwen3-TTS 1.7B VoiceDesign · Q8',
    note: '声音设计',
    tip: '仅用声线描述和台词合成对白，不使用参考录音，不复刻真人声音。',
    path: 'Qwen3-TTS-12Hz-1.7B-VoiceDesign-GGUF/qwen3-tts-12hz-1.7b-voicedesign-q8_0.gguf',
    size: 2817000064,
    sha256: 'b86e03d1d2077bbaed157ab7a7fc646c3e309e69afa52c5e1c86b622b4715057',
    licence: {
      name: 'Apache-2.0',
      commercial: true,
      url: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign',
      terms: terms + '声音设计不需要参考录音。请尊重他人的声音和人格权益，不得冒充他人或用于欺诈，发布时遵守合成内容标识要求。',
    },
  },
] as const

const languages = new Set(['zh', 'en', 'fr', 'de', 'it', 'ja', 'ko', 'pt', 'ru', 'es'])
const clean = (s: string, max: number) => typeof s === 'string' && s.trim().length > 0 && s.length <= max && !s.includes('\0')

export function speechProblem(id: SpeechKind, r: GenerateRequest, planning: boolean) {
  const spec = r.creation?.studio
  if (r.kind !== 'audio' || r.task || r.params || spec?.kind !== id) return '请选择与本机模型对应的台词对齐或声音设计工具'
  if (!languages.has(spec.language) && !(spec.kind === 'align' && spec.language === 'yue')) return '请选择模型支持的台词语言'
  if (spec.kind === 'voice') {
    if (r.media?.length || r.duration !== undefined) return '声音设计不接收参考素材或指定时长，仅使用台词和声线描述'
    if (!clean(spec.description, 1000) || !clean(r.prompt, 1500))
      return '请填写声线描述（最多 1000 字）和台词（最多 1500 字），不能含空字符'
    if (r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32)) return '请将种子设为 0 到 4294967295 之间的整数'
    return
  }
  if (!clean(spec.transcript, 12000) || !/[\p{L}\p{N}]/u.test(spec.transcript))
    return '请填写与录音一致的逐字稿（最多 12000 字），不能只有标点或含空字符'
  if (!r.duration || !Number.isFinite(r.duration) || r.duration <= 0 || r.duration > 300) return '请选择不超过 5 分钟的录音或有声视频'
  const path = r.media?.[0]
  if (
    r.media?.length !== 1 ||
    !path?.trim() ||
    path.includes('\0') ||
    (!planning && (!isAbsolute(path) || !/\.(?:mp3|wav|mp4|webm)$/i.test(path)))
  )
    return '请选择一份本机 WAV、MP3 录音或带声音的 MP4、WebM 视频'
}

type SpeechRun = AudioRun<SpeechKind>

export async function checkSpeech(e: Omit<SpeechRun, 'job'>, signal?: CancelSignal) {
  const spec = speechModels.find((m) => m.kind === e.id)!
  const entry = e.ctx.models.list().find((m) => m.path === e.model && m.format === 'gguf' && m.sha256 === spec.sha256)
  const info = entry && isAbsolute(entry.path) && (await stat(entry.path).catch(() => undefined))
  if (!info || !info.isFile() || info.size !== spec.size || info.mtimeMs !== entry?.modified)
    throw failure('model', '模型文件已变动或未通过 SHA-256 校验，请重新扫描模型文件夹或重新下载')
  const device = await studioDevice(e, signal)
  const bytes = device.memory?.free_bytes ?? device.memory?.total_bytes
  if (bytes !== undefined && bytes < spec.size) throw failure('out_of_memory', '可用内存或显存不足以载入模型，请关闭其他程序或更换运行设备')
  if (e.id === 'align') return inspectRecording(e, signal)
}

const invalidWords = () => failure('invalid_output', '未得到与逐字稿匹配的完整时码，请核对台词、语言和音轨，必要时分段重试')

/** Qwen emits words without most punctuation. Keep the source spelling and reject a partial or different transcript. */
export function alignedWords(rows: unknown, transcript: string, duration: number, rate: number): NonNullable<StudioData['words']> {
  const samples = Math.round(duration * rate)
  if (!Array.isArray(rows) || !rows.length || rows.length > 12000 || samples < rows.length) throw invalidWords()
  const letters = /[\p{L}\p{N}']/gu
  const trailing = /[^\p{L}\p{N}'\s“‘«「『（(【]*/uy
  const words: NonNullable<StudioData['words']> = []
  const minimum = Math.min(Math.round(rate * 0.02), Math.floor(samples / rows.length))
  let offset = 0
  let previous = 0
  for (const [i, row] of rows.entries()) {
    const { word, start_sample: from, end_sample: to } = row ?? {}
    if (typeof word !== 'string' || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)) throw invalidWords()
    const chars = word.match(/[\p{L}\p{N}']/gu)
    if (!chars) throw invalidWords()
    for (const c of chars) {
      const source = letters.exec(transcript)?.[0]
      if (source !== c && source?.normalize('NFKC') !== c.normalize('NFKC')) throw invalidWords()
    }
    trailing.lastIndex = letters.lastIndex
    trailing.exec(transcript)
    const next = i + 1 === rows.length ? transcript.length : trailing.lastIndex
    const text = transcript
      .slice(offset, next)
      .replace(/[\p{Cc}\s]+/gu, ' ')
      .trim()
    offset = next
    // Reserve space for later tokens even when a prediction overshoots the recording. The native
    // aligner itself replaces zero spans by one 80 ms tick and reports confidence=0 for every word.
    const latest = samples - (rows.length - i - 1) * minimum
    const start = Math.max(previous, Math.min(from, latest - minimum))
    const end = Math.max(start + minimum, Math.min(to, latest))
    const uncertain = start !== from || end !== to || end - start <= rate * 0.08 || end - start > rate * 5
    if (from < previous && words.length) words.at(-1)!.uncertain = true
    if (text.length <= 256) words.push({ text, start: start / rate, end: end / rate, ...(uncertain && { uncertain }) })
    else {
      // Do not discard a long unbroken passage. Its subdivisions have no individual model predictions.
      const parts = text.match(/.{1,128}/gu)!
      if (end - start < parts.length) throw invalidWords()
      const boundary = (n: number) => (start + Math.floor(((end - start) * n) / parts.length)) / rate
      for (const [j, part] of parts.entries()) words.push({ text: part.trim(), start: boundary(j), end: boundary(j + 1), uncertain: true })
    }
    previous = end
  }
  if (letters.test(transcript)) throw invalidWords()
  return words
}

async function readWords(path: string) {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile() || info.size > 2 * 1024 * 1024) throw invalidWords()
  const json = await readFile(path, 'utf8')
  try {
    return JSON.parse(json) as unknown
  } catch {
    throw invalidWords()
  }
}

export async function generateSpeech(e: SpeechRun): Promise<Made> {
  const { job, request: r } = e
  const spec = r.creation!.studio!
  if (spec.kind !== e.id) throw failure('invalid_input', '台词工具与模型不匹配')
  job.progress({ phase: '检查本机音频模型和设备' })
  const recording = await checkSpeech(e, job.signal)
  let work: string | undefined
  try {
    work = await mkdtemp(join(r.dir, 'speech-'))
    const track = recording && (await extractRecording(e, work, recording))
    const seed = spec.kind === 'voice' ? (r.seed ?? randomInt(2 ** 32)) : undefined
    // A one-request sequence keeps scripts off the process list and out of the CLI's flag parser.
    const input =
      spec.kind === 'voice'
        ? { text: r.prompt.trim(), instruct: spec.description.trim(), seed, text_chunk_size: 240 }
        : { text: spec.transcript.trim(), audio: basename(track!.audio), audio_chunk_mode: 'none' }
    const path = join(work, 'request.json')
    await writeFile(path, JSON.stringify([{ id: 'take', language: spec.language, ...input }]), { mode: 0o600 })
    const args = [...studioCommand(e), '--request-sequence', path, '--out-dir', work]
    if (track) args.push('--words-out', join(work, 'words.json'))
    job.progress({ phase: track ? '按逐字稿对齐台词' : '按声线描述合成台词' })
    await run(e, args)
    const output = track?.audio ?? join(work, 'take.wav')
    const duration = track?.duration ?? (await wavDuration(output))
    const file = join(r.dir, 'audio.wav')
    const result: Made = { outputs: [{ kind: 'audio', file, mime: 'audio/wav', duration }], ...(seed !== undefined && { seed }) }
    if (spec.kind === 'align') {
      const rows = await readWords(join(work, 'words_take.json'))
      const words = alignedWords(rows, spec.transcript, duration, track!.rate)
      result.studioData = { words }
      const count = words.reduce((n, w) => n + Number(!!w.uncertain), 0)
      if (count) result.note = `${count} 处时码过短、过长或已修正，请试听核对后再剪辑`
    }
    if (job.signal.aborted) throw job.signal.reason
    await rename(output, file)
    return result
  } catch (error) {
    if (job.signal.aborted) throw job.signal.reason
    if (error instanceof Error && 'syscall' in error) throw failure('engine_error', '无法读写台词任务文件，请检查磁盘空间和文件权限')
    throw error
  } finally {
    if (work)
      await rm(work, { recursive: true, force: true }).catch(() => {
        throw failure('engine_error', '无法清理台词临时文件，请检查文件权限')
      })
  }
}
