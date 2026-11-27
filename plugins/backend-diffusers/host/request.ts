/** The app's request in the diffusers server's terms, and what the server says back in the app's. */
import { basename } from 'node:path'
import type { GenerateRequest, Progress } from '@picreation/plugin-api'
import type { Source } from './models.ts'
import type { ServerEvent } from './server.ts'

/**
 * The `generate` params for `r`, writing the picture to `output`, with the model's and LoRAs' files from `sources`.
 * Throws, in words for the user, when a file is gone or a LoRA is for another family than the model.
 */
export function serverParams(r: GenerateRequest, sources: Map<string, Source>, output: string): Record<string, unknown> {
  const model = sources.get(r.model)
  if (!model) throw new Error('未找到该模型的文件')
  const loras = r.loras.map((l) => {
    const lora = sources.get(l.id)
    if (!lora) throw new Error('未找到 LoRA 的文件')
    if (lora.architecture !== model.architecture) throw new Error(`LoRA ${basename(lora.path)} 与模型不是同一系列，不能一起使用`)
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
  const name = phase === 'load' ? '加载模型' : phase === 'decode' ? '解码' : '采样'
  return { phase: name, ...(fraction !== undefined ? { fraction } : {}), ...(preview === true ? { preview: true } : {}) }
}

/** A server error in words for the user; the server's message stays for the details. */
export function explain(code: string, message: string): string {
  if (code === 'out_of_memory') return `显存不足：请减小尺寸，或关闭其他占用显卡的程序后重试（${message}）`
  if (code === 'model') return `无法加载模型：${message}`
  if (code === 'lora') return `无法加载 LoRA：${message}`
  if (code === 'no_gpu') return 'PyTorch 无法使用显卡：请检查 NVIDIA 驱动，或在「设置 › 组件」中修复「Diffusers 运行环境」'
  return message
}
