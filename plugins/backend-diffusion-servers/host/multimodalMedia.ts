import { extname } from 'node:path'
import type { Capability, GenerateRequest, JobContext, Limits, Made, ModelChoice, ModelSetting } from '@picreation/plugin-api'
import { events } from './events.ts'
import { imageFile, saveClip, saveImage } from './media.ts'
import { object, type Json, type Server } from './server.ts'

const available = (field: unknown): field is Json => object(field) && field.status !== 'planned' && field.status !== 'future'
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const maxBody = 25 * 1024 ** 2

function range(field: unknown, min: number, max: number) {
  if (available(field)) {
    if (typeof field.min === 'number') min = Math.max(min, field.min)
    if (typeof field.max === 'number') max = Math.min(max, field.max)
  }
  return { min, max, step: available(field) && positive(field.step) ? field.step : 1 }
}

function fits(value: number, { min, max, step }: ReturnType<typeof range>) {
  return Number.isInteger(value) && value >= min && value <= max && (value - min) % step === 0
}

// The direct routes have common bounds. Individual manifests narrow them and may fix or omit a sampler control.
function settings(manifest: Json) {
  const p = object(manifest.params) ? manifest.params : {}
  const guidance = p.guidance_scale ?? p.guidance
  const cfg = available(guidance) && range(guidance, manifest.kind === 'image' ? 0 : 0.01, 100)
  const steps = available(p.steps) && range(p.steps, 1, 250)
  return {
    width: range(p.width ?? p.size, 32, 4096),
    height: range(p.height ?? p.size, 32, 4096),
    steps: steps && steps.min < steps.max && steps,
    cfg: cfg && cfg.min < cfg.max && cfg,
    negative: available(p.negative_prompt ?? p.negative),
    frames: range(p.frames ?? p.num_frames, 1, 625),
    fps: range(p.fps, 1, 120),
    area: available(p.min_generation_area),
  }
}

function accepts(input: Json, task: string) {
  return !Array.isArray(input.tasks) || !input.tasks.length || input.tasks.includes(task)
}

export function modelOf(manifest: Json, id: string, name: string): ModelChoice | undefined {
  const { kind, tasks, outputs } = manifest
  const video = kind === 'video'
  if ((!video && kind !== 'image') || !Array.isArray(tasks) || !object(outputs)) return undefined
  if (!Array.isArray(outputs.formats) || !outputs.formats.includes(video ? 'mp4' : 'png')) return undefined
  const inputs = object(manifest.inputs) ? manifest.inputs : {}
  const supports = (task: string, ...roles: string[]) => {
    if (!tasks.includes(task)) return false
    for (const role of roles) {
      const field = inputs[role]
      if (!available(field) || !accepts(field, task)) return false
      if (Array.isArray(field.types) && !field.types.some((t) => t === 'png' || t === 'jpg' || t === 'jpeg')) return false
    }
    // A required input can be scoped to another task (e.g. audio is required for a2v only).
    for (const [role, field] of Object.entries(inputs)) {
      if (!object(field) || role === 'prompt' || roles.includes(role)) continue
      if (field.required && accepts(field, task)) return false
      if (Array.isArray(field.required_on) && field.required_on.includes(task)) return false
    }
    return true
  }
  const capabilities: Capability[] = []
  let imageInputs: ModelChoice['imageInputs']
  if (video) {
    if (supports('t2v')) capabilities.push('text-to-video')
    if (supports('i2v', 'image')) {
      capabilities.push('image-to-video')
      if (supports('flf2v', 'image', 'end_image')) capabilities.push('last-frame')
    }
  } else {
    if (supports('t2i')) capabilities.push('text-to-image')
    if (supports('i2i', 'image') && object(inputs.image)) {
      capabilities.push('image-to-image', 'references', 'instruct-edit')
      const maxImages = positive(inputs.image.max_items) ? Math.min(10, inputs.image.max_items) : inputs.image.multiple ? 10 : 1
      imageInputs = { mode: maxImages === 1 ? 'source' : 'references', maxImages, strength: false }
    }
  }
  if (!capabilities.length) return undefined

  const { width, height, steps, cfg, negative, fps } = settings(manifest)
  const takes: ModelSetting[] = ['prompt', 'seed', 'size']
  const grid = width.step === height.step && !(width.min % width.step || height.min % height.step) ? width.step : 1
  const limits: Limits = { side: Math.max(width.max, height.max), grid }
  if (steps) {
    takes.push('steps')
    limits.steps = { min: steps.min, max: steps.max }
  }
  if (cfg) takes.push('cfg')
  if (negative) takes.push('negative')
  if (video) {
    takes.push('duration')
    if (fps.min > 1 || fps.max < 60 || fps.step > 1) {
      limits.fps = []
      for (let rate = 1; rate <= 60; rate++) if (fits(rate, fps)) limits.fps.push(rate)
      if (!limits.fps.length) return undefined
    }
  }
  return { id, name, tiers: [], capabilities, takes, limits, ...(imageInputs && { imageInputs }) }
}

function pictures(r: GenerateRequest) {
  if (r.kind === 'video') return [r.firstFrame, r.lastFrame].filter((p) => p !== undefined)
  return r.init ? [r.init.path, ...(r.references ?? [])] : (r.references ?? [])
}

function clip(r: GenerateRequest, { min, step }: ReturnType<typeof range>) {
  const fps = r.fps ?? 24
  const wanted = (r.duration ?? 4) * fps
  // The first frame stands on its own: Wan takes 4k+1 frames and LTX takes 8k+1.
  return { fps, frames: min + step * Math.round((wanted - min) / step) }
}

export function problem(manifest: Json, r: GenerateRequest): string | undefined {
  const p = settings(manifest)
  if (!r.prompt.trim()) return '请填写提示词'
  const invalid = (text: string) => text.includes('\0') || Buffer.byteLength(text) > 40_000
  if (invalid(r.prompt) || (p.negative && invalid(r.negative))) return '提示词不能含空字符，每段最多 40000 字节'
  if (!fits(r.width, p.width) || !fits(r.height, p.height)) return '请按当前模型的尺寸范围和步长设置宽高'
  if (p.steps && !fits(r.steps, p.steps)) return '请按当前模型的范围和间隔设置采样步数'
  if (p.cfg && !(r.cfg >= p.cfg.min && r.cfg <= p.cfg.max)) return `请将 CFG 设在 ${p.cfg.min} 到 ${p.cfg.max} 之间`
  if (r.kind === 'video') {
    const { frames, fps } = clip(r, p.frames)
    if (!fits(fps, p.fps)) return '当前模型不支持所选帧率'
    if (!((r.duration ?? 4) > 0) || !fits(frames, p.frames) || (r.lastFrame && frames === 1))
      return `请调整视频时长，当前模型支持 ${p.frames.min} 到 ${p.frames.max} 帧`
    if (r.width * r.height * frames > 160_000_000) return '视频总像素超过 1.6 亿，请缩短时长或减小尺寸'
  }
  const inputs = object(manifest.inputs) ? manifest.inputs : {}
  for (const [index, path] of pictures(r).entries()) {
    const input = r.kind === 'video' && index === 1 ? inputs.end_image : inputs.image
    const types = object(input) && Array.isArray(input.types) ? input.types : ['png', 'jpg']
    const ext = extname(path).toLowerCase()
    if (ext === '.png' && types.includes('png')) continue
    if ((ext === '.jpg' || ext === '.jpeg') && (types.includes('jpg') || types.includes('jpeg'))) continue
    return '请使用当前模型支持的 PNG 或 JPEG 图片'
  }
}

// Check the server's decoded pixel limit before sending a compressed picture. A JPEG's size is in its SOF segment.
function pixels(bytes: Buffer, type: string) {
  if (type === 'image/png' && bytes.length >= 24 && bytes.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n')
    return bytes.readUInt32BE(16) * bytes.readUInt32BE(20)
  if (type === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff;) {
      const marker = bytes[i + 1]!
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return bytes.readUInt16BE(i + 5) * bytes.readUInt16BE(i + 7)
      i += marker === 0xff ? 1 : 2 + bytes.readUInt16BE(i + 2)
    }
  }
  return 0
}

// Send only the picture bytes, never file names, data URLs or paths on the host.
async function encode(r: GenerateRequest, signal: AbortSignal) {
  const encoded: string[] = []
  let remaining = maxBody
  for (const path of pictures(r)) {
    signal.throwIfAborted()
    const image = await imageFile(path)
    remaining -= 4 * Math.ceil(image.size / 3)
    if (remaining < 0) throw new Error('图片编码后超过 25 MiB，请压缩图片或减少张数')
    const bytes = Buffer.from(await image.arrayBuffer())
    const area = pixels(bytes, image.type)
    if (!area) throw new Error('请使用有效的 PNG 或 JPEG 图片')
    if (area > 64_000_000) throw new Error('单张图片不能超过 6400 万像素')
    encoded.push(bytes.toString('base64'))
  }
  return encoded
}

async function result(server: Server, r: GenerateRequest, job: JobContext, path: string, fields: Json): Promise<Json> {
  const signal = job.signal as AbortSignal
  signal.throwIfAborted()
  const body = JSON.stringify(fields)
  if (Buffer.byteLength(body) > maxBody) throw new Error('请求超过 25 MiB，请压缩图片或减少张数')
  const response = await server.call(path, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body }, r)
  let answer: unknown
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const type = path === '/videos' ? 'video_generation' : path === '/images/edits' ? 'image_edit' : 'image_generation'
    for await (const event of events(response)) {
      signal.throwIfAborted()
      if (event.error || event.type === 'error' || event.type === `${type}.completed`) {
        answer = event
        break
      }
      const { step, steps } = event
      if (event.type === `${type}.progress` && positive(steps) && typeof step === 'number' && step >= 0 && step <= steps) {
        job.progress({ phase: '生成中', fraction: step / steps })
        signal.throwIfAborted()
      }
    }
  } else answer = await response.json().catch(() => undefined)
  signal.throwIfAborted()
  if (!object(answer)) throw new Error('Multimodal.cpp 没有返回完整结果，请检查服务日志')
  if (answer.error || answer.type === 'error') throw server.failure(answer, r)
  return answer
}

export async function generate(server: Server, manifest: Json, r: GenerateRequest, job: JobContext, seed: number): Promise<Made> {
  const signal = job.signal as AbortSignal
  const p = settings(manifest)
  // outputs.stream describes live media, not progress. All three media routes support progress events.
  const fields: Json = { model: r.model, prompt: r.prompt, seed, size: `${r.width}x${r.height}`, response_format: 'b64_json', stream: true }
  if (typeof manifest.device === 'string') fields.device = manifest.device
  if (p.steps) fields.steps = r.steps
  if (p.cfg) fields.guidance_scale = r.cfg
  if (p.negative) fields.negative_prompt = r.negative
  const images = await encode(r, signal)
  const video = r.kind === 'video' ? clip(r, p.frames) : undefined
  const path = video ? '/videos' : images.length ? '/images/edits' : '/images/generations'
  if (video) {
    fields.task = r.lastFrame ? 'flf2v' : r.firstFrame ? 'i2v' : 't2v'
    fields.num_frames = video.frames
    fields.fps = video.fps
    if (r.firstFrame) fields.image = images[0]
    if (r.lastFrame) fields.end_image = images[1]
  } else {
    fields.embed_settings = false
    if (images.length) fields.image = images.length === 1 ? images[0] : images
    // A higher server default would render a small canvas at several times its requested area.
    if (p.area) fields.min_generation_area = r.width * r.height
  }
  const answer = await result(server, r, job, path, fields)
  const effective = object(answer.effective) ? answer.effective : {}
  const used = effective.seed ?? answer.seed
  if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0) seed = used
  const note = r.negative && !p.negative ? '当前模型不支持反向提示词，本次未使用' : undefined
  if (!video) return { outputs: [await saveImage(r.dir, answer)], seed, note }
  const encoded = answer.b64_json ?? answer.video_b64
  if (typeof encoded !== 'string') throw new Error('Multimodal.cpp 没有返回视频，请检查服务日志')
  const { width, height } = effective
  const size = positive(width) && positive(height) && (width !== r.width || height !== r.height) ? { ...r, width, height } : r
  const count = effective.frames ?? effective.num_frames
  const frames = positive(count) ? count : video.frames
  const fps = positive(effective.fps) ? effective.fps : video.fps
  return { outputs: [await saveClip(size, encoded, frames, fps, signal)], seed, note }
}
