/** The app's request in the diffusers server's terms, and what the server says back in the app's. */
import { basename } from 'node:path'
import type { Capability, GenerateRequest, JobState, Progress } from '@picreation/plugin-api'
import { loraFamily, type Source } from './models.ts'
import type { ServerEvent } from './server.ts'
import { videoShape } from './video.ts'

/** A request to the server: its method and params. */
export interface ServerCall {
  method: 'generate' | 'generate_video' | 'remove_background' | 'segment' | 'layered' | 'relight'
  params: Record<string, unknown>
}

/**
 * Qwen-Image-Edit's sampling, as its authors run it. A task request's steps and guidance are those of the picture's
 * recipe, made for the model that drew it, and no recipe draws with a model that only edits.
 */
const INSTRUCT = { steps: 40, cfg: 4 }

/** The tasks of a drawing, a redraw and an inpainting; a request that names none is one of them by its shape. */
const DRAWINGS = new Set<Capability | undefined>([undefined, 'text-to-image', 'image-to-image', 'inpaint'])

/**
 * The server call for `r`, writing the picture to `output`, with the model's and LoRAs' files from `sources`: a drawing,
 * a redraw or an edit by instruction is a `generate`; a cut-out and an object's mask have methods of their own. Throws,
 * in words for the user, when a file is gone, a LoRA is for another family than the model, or the task lacks its input.
 */
export function serverCall(r: GenerateRequest, sources: Map<string, Source>, output: string): ServerCall {
  const model = sources.get(r.model)
  if (!model) throw new Error('未找到该模型的文件，请更换模型，或在「模型库」中重新导入')
  if (r.task === 'remove-background') return { method: 'remove_background', params: { model, input: input(r), output } }
  if (r.task === 'segment') return { method: 'segment', params: { model, input: input(r), points: points(r.params?.['points']), output } }
  if (r.task === 'instruct-edit')
    return { method: 'generate', params: { ...drawing(r, model, sources, output), ...INSTRUCT, reference: input(r) } }
  if (DRAWINGS.has(r.task)) return { method: 'generate', params: drawing(r, model, sources, output) }
  // The plugin ships without node_modules, so the kit's words for a task are not at hand: its id goes last, as a detail.
  throw new Error(`Diffusers 本地引擎不支持这项任务（${r.task}）`)
}

/**
 * The `generate_video` call for `r`, but for the ffmpeg to encode with: the server encodes the video to `files.output`
 * and writes its first frame to `files.poster`; the frames, size and shift are the model's pipeline's (video.ts).
 * Throws, in words for the user, when the model is not a video one, the request starts or ends on a picture the model
 * cannot take, or it names a LoRA, which no video pipeline of the server loads.
 */
export function videoCall(r: GenerateRequest, sources: Map<string, Source>, files: { output: string; poster: string }): ServerCall {
  const source = sources.get(r.model)
  const row = source?.video
  if (!source || !row) throw new Error('未找到该视频模型的文件')
  const can = (c: Capability) => row.capabilities.includes(c)
  if (r.firstFrame && !can('image-to-video')) throw new Error('这个视频模型不支持首帧')
  if (!r.firstFrame && !can('text-to-video')) throw new Error('这个视频模型需要首帧')
  if (r.lastFrame && !can('last-frame')) throw new Error('这个视频模型不支持尾帧')
  if (r.loras.length) throw new Error('Diffusers 本地引擎的视频模型不能使用 LoRA')
  const { cls, frames, fps, width, height, flowShift } = videoShape(r, row)
  return {
    method: 'generate_video',
    params: {
      model: { path: source.path, cls },
      prompt: r.prompt,
      negative: r.negative,
      steps: r.steps,
      cfg: r.cfg,
      flow_shift: flowShift,
      seed: r.seed,
      width,
      height,
      frames,
      fps,
      ...(r.firstFrame ? { first: r.firstFrame } : {}),
      ...(r.lastFrame ? { last: r.lastFrame } : {}),
      ...files,
      ...(r.preview ? { preview: r.preview } : {}),
    },
  }
}

/** The `generate` params of a drawing, redraw or inpainting. */
function drawing(r: GenerateRequest, model: Source, sources: Map<string, Source>, output: string): Record<string, unknown> {
  const loras = r.loras.map((l) => {
    const lora = sources.get(l.id)
    if (!lora) throw new Error('未找到 LoRA 的文件')
    if (lora.architecture !== loraFamily(model.architecture))
      throw new Error(`LoRA ${basename(lora.path)} 与模型的基础模型不同，不能一起使用`)
    return { path: lora.path, strength: l.strength }
  })
  return {
    model,
    loras,
    output,
    prompt: r.prompt,
    negative: r.negative,
    steps: r.steps,
    cfg: r.cfg,
    seed: r.seed,
    width: r.width,
    height: r.height,
    sampler: r.sampler,
    scheduler: r.scheduler,
    ...(r.init ? { init: r.init } : {}),
    ...(r.init && r.mask ? { mask: r.mask } : {}),
    ...(r.preview ? { preview: r.preview } : {}),
  }
}

/** The picture a task works on; an edit by instruction may also be given it as its reference. */
function input(r: GenerateRequest): string {
  const file = r.media?.[0] ?? (r.task === 'instruct-edit' ? r.references?.[0] : undefined)
  if (!file) throw new Error('Diffusers 本地引擎没有收到要处理的图片')
  return file
}

/** `segment`'s points, each in the picture's pixels and selecting unless `include` is false. */
function points(value: JobState | undefined): { x: number; y: number; include: boolean }[] {
  const list = Array.isArray(value) ? value : []
  if (!list.length) throw new Error('选择物体需要在图上点一个点')
  return list.map((p) => {
    const { x, y, include } = p && typeof p === 'object' && !Array.isArray(p) ? p : {}
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
      throw new Error('选择物体的每个点都要有以像素计的 x 和 y')
    return { x, y, include: include !== false }
  })
}

/**
 * What a run needs on the GPU besides the weights: activations and the VAE's decode, at about 1 MP for a picture and
 * for every frame of a video.
 */
const HEADROOM = { image: 3 * 2 ** 30, video: 6 * 2 ** 30 }

/**
 * The GPU memory a run of a model of `size` bytes on disk needs, which the kernel makes room for before the run's turn.
 * The weights count at their size on disk: the server loads them at 16 bits, so a 32-bit file takes half that, and a
 * folder may hold copies the server does not load. Asking too much only makes other runtimes free memory needlessly;
 * asking too little ends the run out of memory.
 */
export function estimate(size: number, kind: 'image' | 'video'): number {
  return size + HEADROOM[kind]
}

/** Sampling is nearly all of a run; the share after it is the VAE's decode. */
const SAMPLING = 0.95

export function progressOf(event: ServerEvent): Progress {
  const { phase, step, steps, preview } = event
  const fraction = typeof step === 'number' && typeof steps === 'number' && steps > 0 ? (SAMPLING * step) / steps : undefined
  const name = phase === 'load' ? '加载模型' : phase === 'decode' ? '解码' : phase === 'encode' ? '编码视频' : '生成中'
  return { phase: name, ...(fraction !== undefined ? { fraction } : {}), ...(preview === true ? { preview: true } : {}) }
}

/** The `vram` setting's modes, each ruling out more of the faster placements (python/server.py `place`). */
const VRAM_MODES = ['auto', 'low', 'lowest'] as const
type VramMode = (typeof VRAM_MODES)[number]

/** The `vram` setting as the user set it; `auto` until they do. */
export const vramMode = (value: unknown): VramMode => VRAM_MODES.find((mode) => mode === value) ?? 'auto'
