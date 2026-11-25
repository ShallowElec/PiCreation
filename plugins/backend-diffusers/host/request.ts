/** The app's request in the diffusers server's terms, and what the server says back in the app's. */
import type { GenerateRequest, Progress } from '@picreation/plugin-api'
import type { Source } from './models.ts'
import type { ServerEvent } from './server.ts'

/** The `generate` params for `r`, writing the picture to `output`. */
export function serverParams(r: GenerateRequest, source: Source, output: string): Record<string, unknown> {
  return {
    model: source,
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
  if (code === 'no_gpu') return 'PyTorch 无法使用显卡：请检查 NVIDIA 驱动，或在「设置 › 引擎」中重新安装 Diffusers 运行环境'
  return message
}
