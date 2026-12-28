import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GenerateRequest, JobContext, Made, ModelChoice } from '@picreation/plugin-api'
import { voiceField } from './audioRun.ts'
import { object, type Json, type Server } from './server.ts'
import { wavDuration } from './wav.ts'

export function isSpeech(card: Json): boolean {
  return card.kind === 'speech' && (card.id === 'kokoro' || card.id === 'qwen3-tts-custom')
}

const defaultVoice = (card: Json, chinese: boolean) => {
  if (card.id === 'kokoro') return chinese ? 'zf_xiaobei' : 'af_heart'
  return chinese ? 'vivian' : 'ryan'
}

function presets(card: Json): readonly unknown[] {
  const voice = object(card.params) && card.params.voice
  return object(voice) && voice.server === 'voice' && Array.isArray(voice.values) ? voice.values : []
}

export function speechModel(card: Json, id: string, name: string): ModelChoice | undefined {
  const text = object(card.inputs) && card.inputs.text
  const formats = object(card.outputs) && card.outputs.formats
  if (!Array.isArray(card.tasks) || !card.tasks.includes('tts') || !object(text) || text.server !== 'input') return
  if (!Array.isArray(text.types) || !text.types.includes('txt') || !Array.isArray(formats) || !formats.includes('wav')) return
  // The server receives lowercase preset ids, including any it adds beyond audio.cpp's built-in list.
  const voices = new Set(presets(card).filter((v): v is string => typeof v === 'string' && /^[a-z0-9_]+$/.test(v)))
  if (!voices.has(defaultVoice(card, false)) || !voices.has(defaultVoice(card, true))) return
  return { id, name, tiers: [], capabilities: ['text-to-speech'], takes: ['prompt'], fields: [voiceField(voices)] }
}

export function speechProblem(model: ModelChoice, r: GenerateRequest): string | undefined {
  if (r.task !== 'text-to-speech' || (r.kind !== 'video' && r.kind !== 'audio')) return '这个模型只支持文字配音'
  if (r.media?.length || r.init || r.mask || r.references?.length || r.firstFrame || r.lastFrame) return '配音只接收要朗读的文字'
  if (r.prompt.includes('\0')) return '配音文字不能含空字符'
  const voice = r.params?.voice
  if (voice === undefined) return
  const field = model.fields?.find((f) => f.id === 'voice')?.field
  const selected = typeof voice === 'string' && voice.toLowerCase()
  if (field?.type !== 'choice' || !field.options.some((o) => o.value === selected)) return '请选择模型支持的预设音色'
}

export async function speak(server: Server, card: Json & { id: string }, r: GenerateRequest, job: JobContext): Promise<Made> {
  if (!server.local) throw new Error('配音仅支持本机的 Multimodal.cpp 服务')
  const input = r.prompt.trim()
  if (!input) throw new Error('请填写要朗读的文字')
  const selected = r.params?.voice
  let voice = typeof selected === 'string' ? selected.toLowerCase() : 'auto'
  if (voice === 'auto') voice = defaultVoice(card, /\p{Script=Han}/u.test(input))
  const signal = job.signal as AbortSignal
  const body = JSON.stringify({ model: r.model, device: card.device, input, voice, response_format: 'wav' })
  if (Buffer.byteLength(body) > 9 * 1024 ** 2) throw new Error('配音请求超过 9 MiB，请分段朗读')
  const response = await server.call('/audio/speech', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body }, r)
  if (!response.body) throw new Error('Multimodal.cpp 没有返回配音，请检查服务日志')
  const file = join(r.dir, 'speech.wav')
  try {
    await writeFile(file, response.body, { signal })
    const duration = await wavDuration(file)
    signal.throwIfAborted()
    return { outputs: [{ kind: 'audio', file, mime: 'audio/wav', duration }] }
  } catch (error) {
    await rm(file, { force: true })
    signal.throwIfAborted()
    throw error
  }
}
