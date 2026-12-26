import { stat } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { join } from 'node:path'
import type { GenerateRequest, GpuDevice } from '@picreation/plugin-api'
import type { Source } from './models.ts'
import type { ServerCall } from './request.ts'

const GiB = 2 ** 30
const unit = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1

export const studioModel = (model?: Source) => model?.architecture === 'qwen-image-layered' || model?.architecture === 'ic-light'

/** The same checks run on plans and actual jobs. No speculative model load or download to check an edit. */
export function studioCall(r: GenerateRequest, model: Source | undefined, output: string): ServerCall {
  const spec = r.creation?.studio
  if (!model || !studioModel(model)) throw new Error('请在「模型库」中安装 Qwen-Image-Layered 或 IC-Light，并选择对应模型')
  if (
    r.kind !== 'image' ||
    !spec ||
    r.task ||
    r.init ||
    r.references?.length ||
    r.mask ||
    r.firstFrame ||
    r.lastFrame ||
    r.control ||
    r.loras.length ||
    r.vae
  )
    throw new Error('拆层和重新打光只能用工具内指定的图片，不能叠加其他输入或 LoRA')
  if (!Number.isInteger(r.steps) || r.steps < 1 || r.steps > 100) throw new Error('采样步数应为 1 至 100')
  const background = spec.kind === 'relight' && spec.mode === 'background'
  if (r.media?.length !== (background ? 2 : 1) || r.media.some((path) => !path))
    throw new Error(background ? '重新打光需要透明前景和一张背景图' : '请提供一张要处理的图片')
  const shared = { input: r.media[0], prompt: r.prompt, seed: r.seed, steps: r.steps, output }
  if (spec.kind === 'layered' && model.architecture === 'qwen-image-layered') {
    const { layers, resolution } = spec
    if (!Number.isInteger(layers) || layers < 2 || layers > 8 || ![640, 1024].includes(resolution))
      throw new Error('生成式拆层支持 2 至 8 层，分辨率为 640 或 1024')
    const files = Array.from({ length: layers }, (_, i) => join(r.dir, `layer-${i + 1}.png`))
    return { method: 'layered', params: { ...shared, model, layers, resolution, files } }
  }
  if (spec.kind === 'relight' && model.architecture === 'ic-light') {
    const { x, y, color, strength, mode } = spec
    if (
      !unit(x) ||
      !unit(y) ||
      !unit(strength) ||
      strength < 0.05 ||
      !/^#[0-9a-f]{6}$/i.test(color) ||
      !['light', 'background'].includes(mode)
    )
      throw new Error('请检查光源位置、颜色、强度和打光方式')
    const offset = model.offsets?.[mode]
    if (!offset) throw new Error(`请在「模型库」中安装 IC-Light ${background ? 'FBC（背景融合）' : 'FC（方向与光色）'}`)
    return {
      method: 'relight',
      params: {
        ...shared,
        model: { path: model.path, architecture: model.architecture, offset },
        x,
        y,
        color,
        strength,
        ...(background ? { background: r.media[1] } : {}),
      },
    }
  }
  throw new Error('这个模型不能执行所选的创作工具，请切换模型')
}

export function hardwareProblem(layered: boolean, devices: GpuDevice[], memory = totalmem()): string | undefined {
  const gpu = devices.find((d) => d.vendor === 'nvidia')
  const lighter = layered ? '；可改用更轻的 LayerD 设计稿拆层' : ''
  if (!gpu) return `未检测到本机 NVIDIA 显卡${lighter}`
  if (layered && gpu.computeCapability && Number(gpu.computeCapability) < 8)
    return `这块显卡的计算能力为 ${gpu.computeCapability}，原生 BF16 需要 8.0 或更高${lighter}`
  const vram = layered ? 8 : 4
  const ram = layered ? 56 : 6
  // NVIDIA reports slightly less than the labelled capacity on some cards.
  if ((gpu.mostBytes ?? gpu.totalBytes) < (vram - 0.5) * GiB || memory < ram * GiB)
    return `本机显存 ${(gpu.totalBytes / GiB).toFixed(1)} GB、内存 ${(memory / GiB).toFixed(1)} GB，至少需要 ${vram} GB 显存和 ${ram} GB 内存${lighter}`
}

export async function checkStudio(r: GenerateRequest, devices: GpuDevice[], memory = totalmem()): Promise<void> {
  const problem = hardwareProblem(r.creation?.studio?.kind === 'layered', devices, memory)
  if (problem) throw new Error(problem)
  if (!r.planning) {
    for (const path of r.media!) {
      const input = await stat(path).catch(() => undefined)
      if (!input?.isFile() || !input.size) throw new Error('找不到输入图片，请重新选择')
    }
  }
}
