/** The app's request in moss-server's terms: what to `load`, and what to `generate` with it. */
import type { GenerateRequest, JobState } from '@picreation/plugin-api'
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
      prompt: layoutPrompt(r),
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
      ...(r.references?.length ? { references: { images: r.references } } : {}),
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

export class LayoutError extends Error {}

const unit = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1

/** MOSS-Image reads centred pixel coordinates, vertical first. Leave room for one pixel even at the far edge. */
function centeredBox(box: JobState | undefined, width: number, height: number, index: number) {
  const [x1, y1, x2, y2] = Array.isArray(box) && box.length === 4 ? box : []
  if (!unit(x1) || !unit(y1) || !unit(x2) || !unit(y2) || x1 >= x2 || y1 >= y2)
    throw new LayoutError(`区域 ${index} 的框必须在画面内，且宽高都要大于零`)
  const left = Math.min(Math.round(x1 * width), width - 1)
  const top = Math.min(Math.round(y1 * height), height - 1)
  const right = Math.max(Math.round(x2 * width), left + 1)
  const bottom = Math.max(Math.round(y2 * height), top + 1)
  return [top - height / 2, left - width / 2, bottom - height / 2, right - width / 2]
}

function layoutPrompt({ plugins, prompt, width, height }: GenerateRequest): string {
  const regions = plugins?.['picreation.backend-moss']?.['regions']
  if (regions === undefined) return prompt
  if (!Array.isArray(regions)) throw new LayoutError('画面布局的区域列表格式不正确')
  const items = []
  for (const [i, region] of regions.entries()) {
    const n = i + 1
    if (!region || typeof region !== 'object' || Array.isArray(region)) throw new LayoutError(`区域 ${n} 的格式不正确`)
    const { hidden, label, caption, text, bbox } = region
    if (hidden === true) continue
    if (hidden !== undefined && hidden !== false) throw new LayoutError(`区域 ${n} 的显示状态不正确`)
    if (label !== 'object' && label !== 'character' && label !== 'text') throw new LayoutError(`区域 ${n} 的类型应为物体、人物或文字`)
    if (typeof caption !== 'string' || !caption.trim()) throw new LayoutError(`请填写区域 ${n} 的描述`)
    if (label === 'text' && (typeof text !== 'string' || !text.trim())) throw new LayoutError(`请填写文字区域 ${n} 要显示的文字`)
    items.push({ label, caption: caption.trim(), bbox: centeredBox(bbox, width, height, n), ...(label === 'text' ? { text } : {}) })
  }
  if (!items.length) return prompt
  if (typeof prompt !== 'string' || !prompt.trim()) throw new LayoutError('请填写画面的整体描述')
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width % 16 || height % 16)
    throw new LayoutError('画面布局的宽高必须是 16 的正整数倍')
  return JSON.stringify({
    summary: { caption: prompt.trim(), canvas: 'single' },
    items,
    bbox_coord_space: 'abs_centralized',
    bbox_format: 'yxyx',
  })
}

/**
 * Steps between previews: about a dozen in a run, half as many above 1 MP, since each costs the GPU a full-size copy
 * and a PNG write while it waits (MossInfer docs/server-protocol.md, `preview`).
 */
const previewEvery = (r: GenerateRequest) => Math.max(1, Math.ceil(r.steps / (r.width * r.height > 1024 * 1024 ? 6 : 12)))

const phases: Record<string, string> = { text_encoder: '编码提示词', dit_load: '加载模型', denoise: '生成中', decode: '解码' }
export const phaseName = (phase: unknown): string | undefined => (typeof phase === 'string' ? (phases[phase] ?? phase) : undefined)
