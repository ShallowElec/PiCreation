import type { Capability, GenerateRequest, Limits, ModelChoice, ModelSetting } from '@picreation/plugin-api'
import { dataUrl } from './media.ts'
import { object, type Json } from './server.ts'

type Card = Json & { id: string }

export function model(card: Card): ModelChoice | undefined {
  const { id, family, capabilities: flags, default_fps: fps } = card
  // Tela also lists upscalers and an unprobed active checkpoint with an empty family and image=true.
  if (card.upscaler || (family !== 'h3' && family !== 'ideogram4') || !object(flags)) return undefined
  if (id.includes('..') || /[\\/:]/.test(id)) return undefined
  const image = flags.image === true
  const video = family === 'h3' && flags.video === true
  if (!image && !video) return undefined

  // Let Tela choose the checkpoint's step schedule and guidance. Ideogram is CFG-free.
  const takes: ModelSetting[] = ['prompt', 'seed', 'size']
  const capabilities: Capability[] = ['references']
  const limits: Limits = family === 'ideogram4' ? { grid: 16, side: 8192, pixels: { native: 1024 ** 2, max: 4096 ** 2 } } : { grid: 32 }
  if (image) capabilities.push('text-to-image', 'image-to-image', 'inpaint')
  if (family === 'ideogram4') capabilities.push('instruct-edit')
  if (video) {
    capabilities.push('text-to-video', 'image-to-video', 'last-frame')
    takes.push('duration')
    limits.fps = [typeof fps === 'number' && fps > 0 ? fps : 24]
  }
  return {
    id,
    name: id,
    fileName: id,
    family,
    tiers: [],
    capabilities,
    takes,
    limits,
    ...(image ? { imageInputs: { strength: true } } : {}),
  }
}

export function problem(card: Card, r: GenerateRequest): string | undefined {
  if (r.init && !(r.init.strength > 0 && r.init.strength <= 1)) return 'Tela 的重绘幅度须大于 0 且不超过 1'
  if (r.kind === 'video' && r.duration !== undefined && !(r.duration > 0 && r.duration <= 120))
    return 'Tela 的视频时长须大于 0 且不超过 120 秒'
  if (card.family === 'ideogram4') {
    const short = Math.min(r.width, r.height)
    if (short < 256 || Math.max(r.width, r.height) > short * 6) return 'Ideogram 的短边至少为 256 像素，长边不能超过短边的 6 倍'
  }
  if (/^\s*@(?:[\\/.~]|\s*$)/.test(r.prompt)) return 'Tela 不读取提示词文件，请直接填写提示词内容'
  if (Buffer.byteLength(r.prompt) > 1024 ** 2) return 'Tela 的提示词不能超过 1 MiB，请缩短提示词'
}

export async function body(card: Card, r: GenerateRequest, seed: number): Promise<Json> {
  const fields: Json = { model: card.id, prompt: r.prompt, size: `${r.width}x${r.height}`, seed }
  if (r.references?.length) {
    fields.refs = await Promise.all(r.references.map(dataUrl))
    // Multi-reference compositions should not lock the first picture's background.
    if (card.family === 'ideogram4' && r.references.length > 1) fields.snapback = 'off'
  }
  if (r.kind === 'video') {
    fields.seconds = r.duration ?? 4
    if (r.firstFrame) fields.first_frame = await dataUrl(r.firstFrame)
    if (r.lastFrame) fields.last_frame = await dataUrl(r.lastFrame)
  } else {
    fields.response_format = 'b64_json'
    fields.output_format = 'png'
    // An explicit canvas keeps the mask off the first reference and enables partial redraw without a mask.
    if (r.init) {
      fields.canvas = await dataUrl(r.init.path)
      fields.denoise = r.init.strength
    }
    if (r.mask) fields.mask = await dataUrl(r.mask)
  }
  return fields
}
