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
  if (r.references?.length && !edit) throw new Error('参考图需要编辑 LoRA：在「模型库」中下载「MOSS-Image 编辑 LoRA」')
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

const phases: Record<string, string> = { text_encoder: '编码提示词', dit_load: '加载模型', denoise: '生成中', decode: '解码' }
export const phaseName = (phase: unknown): string | undefined => (typeof phase === 'string' ? (phases[phase] ?? phase) : undefined)

const BF16_HIGH_EXACT =
  'tier high with attention exact on a bf16 dit and text encoder is the reference configuration; use tier reference, or 8-bit attention'

/** The one broad engine error that has a stable, safe recovery action in the app. */
export function errorCode(code: string, message: string): string {
  return code === 'invalid_argument' && message.toLowerCase().includes(BF16_HIGH_EXACT) ? 'incompatible_tier' : code
}

/** An engine error in words for the user. Engine diagnostics stay in the local engine log. */
export function explainError(code: string, message: string): string {
  if (errorCode(code, message) === 'incompatible_tier') return '当前模型和运行环境不支持「高」质量。请把质量改为「最高」后重新生成。'
  if (code === 'invalid_params' || code === 'invalid_argument') return '当前生成参数无效。请检查模型支持的尺寸、质量和输入图片。'
  if (code === 'not_supported') return '当前引擎不支持此操作。请检查所选模型或更换运行位置。'
  if (code === 'out_of_memory') return '显存不足。请关闭占用显卡的应用、降低分辨率或改用较低质量后重试。'
  if (code === 'cuda') return '显卡运行错误，引擎将重新启动。请重试；如仍出现，请检查显卡驱动。'
  if (code === 'model') return '模型文件错误。请在「模型库」中检查或重新下载模型。'
  if (code === 'io') return '无法读取所需文件。请确认文件仍存在且当前账户有读取权限。'
  if (code === 'exited') return 'MOSS 引擎已退出。请重试；如仍出现，请在「引擎与平台」中检查引擎。'
  if (code === 'busy') return 'MOSS 引擎正忙。请等待当前任务结束后重试。'
  return 'MOSS 引擎运行失败。请重试；如仍出现，请在「引擎与平台」中查看诊断。'
}
