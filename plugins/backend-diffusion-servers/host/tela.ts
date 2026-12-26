import type { Capability, CreativeInput, CreativeTools, GenerateRequest, Limits, ModelChoice, ModelSetting } from '@picreation/plugin-api'
import { checkReferenceSize, dataUrl } from './media.ts'
import { object, type Json } from './server.ts'

type Card = Json & { id: string }
const colors = { global: 16, region: 5 }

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
  let creative: CreativeTools | undefined
  if (family === 'ideogram4') {
    capabilities.push('instruct-edit')
    creative = { layout: { modes: ['generate'], style: true, palette: colors }, background: { matchFirst: true } }
  }
  if (video) {
    capabilities.push('text-to-video', 'image-to-video', 'last-frame')
    creative = { motion: { mode: 'prompt' } }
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
    ...(creative ? { creative } : {}),
    ...(image ? { imageInputs: { strength: true } } : {}),
  }
}

function palette(value: unknown, limit: number, name: string) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > limit) throw new Error(`${name}的色板最多可用 ${limit} 种颜色`)
  if (!value.length) return
  return value.map((color: unknown) => {
    if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new Error(`${name}的颜色请用 #RRGGBB 格式`)
    return color.toUpperCase()
  })
}

const unit = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1

function boundingBox(value: unknown, n: number) {
  const [x1, y1, x2, y2] = Array.isArray(value) && value.length === 4 ? value : []
  if (!unit(x1) || !unit(y1) || !unit(x2) || !unit(y2) || x1 >= x2 || y1 >= y2)
    throw new Error(`区域 ${n} 的框必须在画面内，且宽高都要大于零`)
  // Ideogram reads the vertical axis first. Keep even a tiny box at the far edge one unit wide.
  const top = Math.min(999, Math.round(y1 * 1000))
  const left = Math.min(999, Math.round(x1 * 1000))
  return [top, left, Math.max(top + 1, Math.round(y2 * 1000)), Math.max(left + 1, Math.round(x2 * 1000))]
}

// Ideogram 4.6's CaptionVerifier checks key order, including the different orders for photo and art.
function layoutPrompt(prompt: string, { regions = [], style = {} }: CreativeInput) {
  if (!Array.isArray(regions) || !object(style)) throw new Error('Ideogram 的画面布局或样式格式不正确')
  const elements = []
  for (const [i, region] of regions.entries()) {
    const n = i + 1
    if (!object(region)) throw new Error(`区域 ${n} 的格式不正确`)
    const { label, text, caption } = region
    if (label !== 'object' && label !== 'character' && label !== 'text') throw new Error(`区域 ${n} 的类型应为物体、人物或文字`)
    if (typeof caption !== 'string' || !caption.trim()) throw new Error(`请填写区域 ${n} 的描述`)
    if (label === 'text' && (typeof text !== 'string' || !text.trim())) throw new Error(`请填写文字区域 ${n} 要显示的文字`)
    const bbox = boundingBox(region.bbox, n)
    const desc = caption.trim()
    const color_palette = palette(region.palette, colors.region, `区域 ${n}`)
    elements.push(label === 'text' ? { type: 'text', bbox, text, desc, color_palette } : { type: 'obj', bbox, desc, color_palette })
  }
  const field = (key: keyof typeof style) => {
    const value = style[key]
    if (value === undefined) return ''
    if (typeof value !== 'string') throw new Error('Ideogram 的样式描述应为文字')
    return value.trim()
  }
  const background = field('background')
  const aesthetics = field('aesthetics')
  const lighting = field('lighting')
  const photo = field('photo')
  const medium = field('medium') || (photo ? 'photograph' : '')
  const color_palette = palette(style.palette, colors.global, '全局')
  let style_description
  if (aesthetics || lighting || medium || color_palette) {
    style_description =
      medium === 'photograph'
        ? { aesthetics, lighting, photo, medium, color_palette }
        : { aesthetics, lighting, medium, art_style: photo, color_palette }
  }
  if (!elements.length && !background && !style_description) return prompt
  return JSON.stringify({
    high_level_description: prompt,
    style_description,
    compositional_deconstruction: { background, elements },
  })
}

// Tela only applies snapback in the reference-only branch, not when it composites a canvas or mask.
function snapback(card: Card, r: GenerateRequest) {
  if (card.family !== 'ideogram4' || !r.references?.length || r.init || r.mask) return
  const choice = r.creation?.snapback
  if (choice !== undefined && choice !== 'on' && choice !== 'off') throw new Error('请选择是否保留第一张参考图的背景')
  // Multi-reference compositions should not lock the first picture's background by default.
  return choice ?? (r.references.length > 1 ? 'off' : undefined)
}

export async function checkReference(card: Card, r: GenerateRequest): Promise<void> {
  if (snapback(card, r) === 'on' && r.planning !== true) await checkReferenceSize(r.references![0]!, r)
}

export function prepare(card: Card, r: GenerateRequest): GenerateRequest {
  if (r.init && !(r.init.strength > 0 && r.init.strength <= 1)) throw new Error('Tela 的重绘幅度须大于 0 且不超过 1')
  if (r.kind === 'video' && r.duration !== undefined && !(r.duration > 0 && r.duration <= 120))
    throw new Error('Tela 的视频时长须大于 0 且不超过 120 秒')
  if (/^\s*@(?:[\\/.~]|\s*$)/.test(r.prompt)) throw new Error('Tela 不读取提示词文件，请直接填写提示词内容')
  let prompt = r.prompt
  if (card.family === 'ideogram4') {
    const short = Math.min(r.width, r.height)
    if (short < 256 || Math.max(r.width, r.height) > short * 6) throw new Error('Ideogram 的短边至少为 256 像素，长边不能超过短边的 6 倍')
    if (!r.references?.length && !r.init && !r.mask && r.creation) prompt = layoutPrompt(prompt, r.creation)
  }
  if (Buffer.byteLength(prompt) > 1024 ** 2) throw new Error('Tela 的提示词不能超过 1 MiB，请缩短提示词')
  return prompt === r.prompt ? r : { ...r, prompt }
}

export async function body(card: Card, r: GenerateRequest, seed: number): Promise<Json> {
  const fields: Json = { model: card.id, prompt: r.prompt, size: `${r.width}x${r.height}`, seed }
  if (r.references?.length) {
    const lock = snapback(card, r)
    fields.refs = await Promise.all(r.references.map((path, i) => dataUrl(path, i === 0 && lock === 'on' ? r : undefined)))
    if (lock) fields.snapback = lock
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
