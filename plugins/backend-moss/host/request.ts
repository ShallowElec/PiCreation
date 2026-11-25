/** The app's request in moss-server's terms: what to `load`, and what to `generate` with it. */
import type { GenerateRequest } from '@picreation/plugin-api'
import type { ModelSource } from './models.ts'

export interface EngineParams {
  load: Record<string, unknown>
  generate: Record<string, unknown>
}

/**
 * `output` is the PNG to write. `edit` is the LoRA that makes reference pictures work; it is added when the request has references and does not
 * already use it, since the engine takes references only alongside such an adapter.
 */
export function engineParams(r: GenerateRequest, source: ModelSource, edit: string | undefined, output: string): EngineParams {
  if (r.references?.length && !edit) throw new Error('使用参考图需要编辑 LoRA，请在「设置 › 模型」中下载「MOSS-Image 编辑 LoRA」')
  const loras = r.loras.map((l) => ({ path: l.id, strength: l.strength }))
  if (r.references?.length && edit && !loras.some((l) => l.path === edit)) loras.push({ path: edit, strength: 1 })
  return {
    load: {
      model: source.bundle,
      tier: r.tier,
      ...(source.dit ? { dit_file: source.dit } : {}),
      ...(source.textEncoder ? { text_encoder_file: source.textEncoder } : {}),
      ...(r.vae || source.vae ? { vae_file: r.vae || source.vae } : {}),
    },
    generate: {
      output,
      prompt: r.prompt,
      negative_prompt: r.negative,
      width: r.width,
      height: r.height,
      steps: r.steps,
      cfg: r.cfg,
      shift: r.shift,
      seed: r.seed ?? -1,
      sampler: r.sampler,
      scheduler: r.scheduler,
      loras,
      ...(r.preview ? { preview_output: r.preview, preview_every: previewEvery(r) } : {}),
      ...(r.init ? { init_image: r.init.path, denoise_strength: r.init.strength, ...(r.mask ? { mask: r.mask } : {}) } : {}),
      ...(r.references?.length ? { references: { images: r.references.slice(0, 4) } } : {}),
      ...(r.control
        ? {
            control: {
              adapter: r.control.adapter,
              images: [
                { kind: r.control.kind, path: r.control.path, strength: r.control.strength, start: r.control.start, end: r.control.end },
              ],
            },
          }
        : {}),
    },
  }
}

/**
 * Steps between previews: about a dozen in a run, half as many above 1 MP, since each costs the GPU a full-size copy
 * and a PNG write while it waits (MossInfer docs/server-protocol.md, `preview`).
 */
const previewEvery = (r: GenerateRequest) => Math.max(1, Math.ceil(r.steps / (r.width * r.height > 1024 * 1024 ? 6 : 12)))

const phases: Record<string, string> = { text_encoder: '编码描述', dit_load: '加载模型', denoise: '采样', decode: '解码' }
export const phaseName = (phase: unknown): string | undefined => (typeof phase === 'string' ? (phases[phase] ?? phase) : undefined)

/** An engine error in words for the user; the engine's message stays for the details. */
export function explainError(code: string, message: string): string {
  if (code === 'out_of_memory') return `显存不足：${message}`
  if (code === 'cuda') return `显卡错误，引擎将重新启动：${message}`
  if (code === 'model') return `模型文件错误：${message}`
  if (code === 'io') return `无法读取文件：${message}`
  return message
}
