import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import type { ControlChoice, GenerateRequest, Made, ModelChoice, Output } from '@picreation/plugin-api'
import { run, type MediaContext } from './run.ts'
import type { Available, Execution, Pack } from './types.ts'
import { mediaSource } from './frames.ts'

const MAX_REFERENCES = 10
const basic = ['prompt', 'seed', 'size'] as const
const z = {
  tiers: ['standard'],
  family: 'z-image',
  capabilities: ['text-to-image', 'inpaint'],
  // The Z-Image sigma schedule divides by steps - 1.
  limits: { side: 2048, grid: 16, steps: { min: 2, max: 200 } },
}
const edit = {
  tiers: ['standard'],
  capabilities: ['text-to-image', 'references', 'instruct-edit'],
  imageInputs: { mode: 'references' as const, maxReferences: MAX_REFERENCES },
}
// The app plans instruction edits on this grid. Qwen text-to-image also accepts multiples of 16.
const qwen = {
  ...edit,
  family: 'qwen-image',
  plainInputs: false,
  limits: { side: 4096, grid: 32 },
  creative: { transparent: true as const },
}
const pictures: (ModelChoice & { id: Pack })[] = [
  {
    ...z,
    id: 'z-image-turbo',
    name: 'Z-Image Turbo',
    takes: [...basic, 'steps'],
    samplingDefaults: { steps: 9 },
    note: '建议 9 步，局部重绘幅度固定为 100%',
  },
  {
    ...z,
    id: 'z-image',
    name: 'Z-Image',
    takes: [...basic, 'steps', 'negative'],
    samplingDefaults: { steps: 50 },
    note: '建议 50 步，局部重绘幅度固定为 100%',
  },
  {
    ...qwen,
    id: 'qwenimage21',
    name: 'Qwen-Image 2.1',
    takes: [...basic, 'steps', 'negative', 'cfg'],
    limits: { ...qwen.limits, steps: { min: 1, max: 200 } },
    samplingDefaults: { steps: 40 },
    note: '可生成透明背景，反向提示词需配合大于 1 的 CFG',
  },
  { ...qwen, id: 'qwenimage21-turbo', name: 'Qwen-Image 2.1 Turbo', takes: [...basic], note: '固定 8 步，可生成透明背景' },
  {
    ...edit,
    id: 'h3image',
    name: 'MiniMax H3-Image',
    takes: [...basic],
    limits: { side: 4096, grid: 1 },
    note: '固定 6 步，按顺序用 <Picture 1> 等指代参考图',
  },
]

const kinds = ['depth', 'canny', 'pose', 'hed', 'mlsd', 'scribble', 'gray']
const drawingKinds = ['pose', 'scribble', 'lineart', 'canny', 'depth'] as const
const adapters: (ControlChoice & { id: Pack })[] = [
  {
    id: 'z-image-control',
    family: 'z-image',
    name: 'Z-Image Turbo ControlNet',
    kinds,
    fullRange: true,
    matchSize: true,
    note: '控制图与输出尺寸须相同',
  },
  // The app sends kind "tile" automatically during tiled redraws. Native Tile upscale cannot run with a mask.
  { id: 'z-image-control-tile', family: 'z-image', name: 'Z-Image Turbo · Tile 放大', kinds: ['tile-upscale'], fullRange: true },
  { id: 'qwen-control', family: 'qwen-image', name: 'Qwen-Image 2.1 ControlNet', kinds: [...kinds, 'lineart'], fullRange: true },
]

const isQwen = (model: string) => model === 'qwenimage21' || model === 'qwenimage21-turbo'
const accepts = (model: string, adapter: string) => (adapter === 'qwen-control' ? isQwen(model) : model === 'z-image-turbo')

export function imageChoices(available: Available, annotation: boolean): { models: ModelChoice[]; controls: ControlChoice[] } {
  const installed = pictures.filter((m) => available.has(m.id))
  const controls = adapters.filter((a) => available.has(a.id) && installed.some((m) => accepts(m.id, a.id)))
  const models = installed.map((m) => {
    const compatible = controls.filter((a) => accepts(m.id, a.id))
    const annotate = annotation && isQwen(m.id)
    if (!compatible.length && !annotate) return m
    const drawable = drawingKinds.filter((kind) => compatible.some((a) => a.kinds.includes(kind)))
    return {
      ...m,
      ...(compatible.length ? { capabilities: [...(m.capabilities ?? []), 'control'] } : {}),
      ...(drawable.length || annotate
        ? {
            creative: {
              ...m.creative,
              ...(annotate ? { studio: { kind: 'annotate' as const, maxInputs: MAX_REFERENCES } } : {}),
              ...(drawable.length ? { drawing: { kinds: drawable, fullRange: true as const } } : {}),
            },
          }
        : {}),
    }
  })
  return { models, controls }
}

export function imageProblem(r: GenerateRequest, available: Available): string | undefined {
  const model = pictures.find((m) => m.id === r.model)
  if (!model || !available.has(model.id)) return '请先下载所选 NCNN 图片模型'
  const { task, init, mask, control, width, height } = r
  if (r.kind !== 'image' || (task && task !== 'control' && !model.capabilities?.includes(task))) return '当前图片模型不支持这项操作'
  const studio = r.creation?.studio
  if (r.firstFrame || r.lastFrame || (!studio && r.media?.length) || r.fps !== undefined || r.duration !== undefined)
    return '生成图片不能使用视频或音频输入'
  const references = studio ? r.media : r.references
  const refs = references?.length ?? 0
  if (studio) {
    if (studio.kind !== 'annotate' || !isQwen(model.id)) return '批注改图请选择 Qwen-Image 2.1'
    if (task || init || mask || control || r.references?.length) return '批注改图不能混用其他图片输入或构图'
    if (!refs || !studio.marks.length || studio.marks.length > 12) return '批注改图需要原图和 1–12 条批注'
    if (studio.marks.some((m) => m.reference !== undefined && (!Number.isInteger(m.reference) || m.reference < 1 || m.reference >= refs)))
      return '批注引用的参考图不存在'
    if (studio.mode === 'strict' && studio.marks.some((m) => m.shape === 'arrow')) return '严格保留区域外像素时不能使用箭头'
    if (!r.prompt.trim() && !r.planning) return '请填写批注说明'
  }
  if (refs && !model.imageInputs) return 'Z-Image 不支持参考图，请选择 Qwen-Image 2.1 或 H3-Image'
  if (refs > MAX_REFERENCES) return `最多使用 ${MAX_REFERENCES} 张参考图`
  if (!refs && (task === 'instruct-edit' || task === 'references')) return '请添加参考图'
  if (init || mask || task === 'inpaint') {
    if (model.family !== 'z-image') return '当前模型请用参考图编辑，蒙版重绘请选择 Z-Image'
    if (!init || !mask) return 'Z-Image 局部重绘需要底图和蒙版'
    if (init.strength !== 1) return 'Z-Image 局部重绘仅支持 100% 的重绘幅度'
  }
  if (task === 'control' && !control) return '请添加构图'
  if (control) {
    const adapter = adapters.find((a) => a.id === control.adapter)
    if (!adapter || !available.has(adapter.id)) return '请先下载所选 ControlNet'
    if (!accepts(r.model, adapter.id)) return '当前模型与 ControlNet 不匹配，请更换控制模型'
    if (!adapter.kinds.includes(control.kind)) return '请为当前 ControlNet 选择支持的控制类型'
    if (mask && adapter.id === 'z-image-control-tile') return 'Tile 放大不能与蒙版重绘同时使用'
    if (adapter.fullRange && (control.start !== 0 || control.end !== 1))
      return 'NCNN 的构图控制仅支持全程生效，请将介入和终止时机设为 0 和 1'
    if (!(control.strength >= 0 && control.strength <= 10)) return '构图权重需在 0 到 10 之间'
  }
  const { grid = 1, side = 4096, steps } = model.limits ?? {}
  const multiple = model.family === 'qwen-image' && !refs ? 16 : grid
  const min = r.model === 'h3image' ? 32 : multiple
  if ([width, height].some((n) => n < min || n > side || n % multiple !== 0))
    return `宽高需在 ${min} 到 ${side} 像素之间${multiple === 1 ? '' : `，且为 ${multiple} 的倍数`}`
  if (model.family === 'z-image' && width * height < 32 * 16 * 16) return 'Z-Image 至少需要 8192 个像素，请增大尺寸'
  if (steps && (!Number.isInteger(r.steps) || r.steps < steps.min || r.steps > steps.max))
    return `请将步数设为 ${steps.min} 到 ${steps.max}`
  if (r.model === 'qwenimage21') {
    if (!(r.cfg >= 0 && r.cfg <= 30)) return 'CFG 需在 0 到 30 之间'
    if (r.negative.trim() && r.cfg <= 1) return '使用反向提示词时，请将 CFG 设为大于 1 的值'
  }
  if (r.prompt.includes('\0') || r.negative.includes('\0')) return '提示词不能包含空字符'
  const files = [init?.path, mask, control?.path, ...(references ?? [])]
  if (files.some((path) => path !== undefined && !/\.(?:png|jpe?g|webp)$/i.test(path))) return '请输入 PNG、JPEG 或 WebP 图片'
}

/** Read the actual dimensions and reject truncated writes without decoding or flattening Qwen's alpha channel. */
export async function picture(file: string, inputError?: string): Promise<Extract<Output, { kind: 'image' }>> {
  const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(inputError ?? 'NCNN 没有生成图片，请检查磁盘空间和模型文件')
    throw error
  })
  try {
    const { size } = await handle.stat()
    const { buffer: head } = await handle.read(Buffer.alloc(33))
    const { buffer: end } = await handle.read(Buffer.alloc(12), { position: Math.max(0, size - 12) })
    if (
      size < 58 ||
      head.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
      head.readUInt32BE(29) !== crc32(head.subarray(12, 29)) ||
      end.toString('hex') !== '0000000049454e44ae426082'
    )
      throw new Error(inputError ?? 'NCNN 没有生成完整的 PNG 图片，请检查磁盘空间')
    const width = head.readUInt32BE(16)
    const height = head.readUInt32BE(20)
    if (!width || !height) throw new Error(inputError ?? 'NCNN 返回的图片尺寸无效')
    return { kind: 'image', file, mime: 'image/png', width, height }
  } finally {
    await handle.close()
  }
}

/** Only the regular Z-Image adapter needs an exact match. Qwen and Tile resize their inputs. */
export async function checkControl(e: MediaContext): Promise<void> {
  const { control, width, height } = e.request
  if (!control || !adapters.find((a) => a.id === control.adapter)?.matchSize) return
  const { path } = control
  const source = /\.png$/i.test(path) ? await picture(path, '无法读取控制图，请重新提供完整的 PNG 图片') : await mediaSource(e, path)
  if (source.width !== width || source.height !== height)
    throw new Error(`控制图为 ${source.width}×${source.height}，请使用与生成尺寸 ${width}×${height} 相同的控制图`)
}

export async function generateImage(e: Execution): Promise<Made> {
  const { request: r, seed } = e
  // The kernel checks drafts and edit plans before their prompt has been filled in.
  if (!r.prompt.trim()) throw new Error('请填写图片提示词')
  if (r.control) await checkControl(e)
  const file = join(r.dir, 'image.png')
  const zImage = r.model === 'z-image-turbo' || r.model === 'z-image'
  const steps = r.model === 'qwenimage21-turbo' ? 8 : r.model === 'h3image' ? 6 : r.steps
  // Model folders are siblings in the working directory. Z parses a signed int but seeds a 32-bit MT engine.
  const args = ['-m', r.model, '-s', `${r.width},${r.height}`, '-l', String(steps), '-r', String(zImage ? seed | 0 : seed)]
  // Qwen requests transparency through the prompt, not a CLI flag.
  const transparent = isQwen(r.model) && r.creation?.transparent === true
  const prompt = transparent
    ? `This is an RGBA image with transparency. ${r.prompt}${/[.!?。！？]\s*$/.test(r.prompt) ? '' : '.'} The image has alpha channel and the background is transparent.`
    : r.prompt
  args.push('-p', prompt, '-o', file)
  if (r.model === 'qwenimage21') {
    args.push('-w', String(r.cfg))
    // With no -n (even an empty one), the CLI disables CFG entirely.
    if (r.cfg > 1) args.push('-n', r.negative)
  } else if (r.model === 'z-image' && r.negative) args.push('-n', r.negative)
  if (r.model === 'h3image') args.push('--cache-size', '0')
  if (r.init && r.mask) args.push('-i', r.init.path, '-k', r.mask)
  // The approved caption and raster overlay are already composed by the kernel; image 1 is the marked original.
  const references = r.creation?.studio?.kind === 'annotate' ? r.media : r.references
  for (const path of references ?? []) args.push('-i', path)
  if (r.control) {
    args.push('-c', r.control.path, zImage ? '-w' : '--control-scale', String(r.control.strength))
    if (r.control.adapter === 'z-image-control-tile') args.push('-t')
  }
  await run(e, args)
  const unused = r.negative.trim() && r.model !== 'z-image' && r.model !== 'qwenimage21'
  return { seed, outputs: [await picture(file)], ...(unused ? { note: '当前模型不支持反向提示词，本次未使用' } : {}) }
}
