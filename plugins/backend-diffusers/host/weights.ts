import { statSync } from 'node:fs'
import { join } from 'node:path'
import type {
  Capability,
  GpuDevice,
  Library,
  ModelChoice,
  ModelEntry,
  ModelOffer,
  OfferedFile,
  PluginContext,
} from '@picreation/plugin-api'
import { layered, light, sd15, type Snapshot } from './catalog.ts'
import type { Found } from './models.ts'
import { hardwareProblem } from './studio.ts'

const APACHE = { name: 'Apache-2.0', commercial: true }
const RAIL = { name: 'CreativeML OpenRAIL-M', commercial: true }
const QWEN = 'Qwen-Image-Layered'
const SD = 'Stable Diffusion 1.5'
const OFFSETS = [
  { mode: 'light', file: light.files.find(([name]) => name.endsWith('_fc.safetensors'))!, name: 'IC-Light FC', note: '方向与光色' },
  {
    mode: 'background',
    file: light.files.find(([name]) => name.endsWith('_fbc.safetensors'))!,
    name: 'IC-Light FBC',
    note: '背景融合与光色',
  },
] as const

/** Also accept the original full-precision SD 1.5 release when imported instead of the smaller fp16 snapshot. */
const fullSD: Record<string, number> = {
  'safety_checker/model.safetensors': 1215981830,
  'text_encoder/model.safetensors': 492265874,
  'unet/diffusion_pytorch_model.safetensors': 3438167540,
  'vae/diffusion_pytorch_model.safetensors': 334643276,
}

/** A folder is one library entry, not an entry per file. Don't advertise a partially downloaded pipeline. */
function complete(root: string, snapshot: Snapshot, full = false): boolean {
  try {
    return snapshot.files.every(([name, size]) => {
      const path = full ? name.replace('.fp16.', '.') : name
      const file = statSync(join(root, path), { throwIfNoEntry: false })
      return file?.isFile() && file.size === (full ? (fullSD[path] ?? size) : size)
    })
  } catch {
    // A disconnected or unreadable imported folder must not hide the other models.
    return false
  }
}

function files(snapshot: Snapshot, directory: string, has: () => boolean): OfferedFile[] {
  const url = `https://huggingface.co/${snapshot.repo}/resolve/${snapshot.revision}`
  return snapshot.files.map(([name, size, sha256]) => ({
    name,
    file: `diffusers/${directory}/${name}`,
    into: 'models',
    urls: [`${url}/${name}`],
    size,
    sha256,
    has,
  }))
}

function studioChoice(kind: 'layered' | 'relight'): Pick<ModelChoice, 'tiers' | 'takes' | 'limits' | 'creative' | 'capabilities'> {
  return {
    tiers: [],
    takes: ['prompt', 'seed', 'steps'],
    limits: { steps: { min: 1, max: 100 } },
    capabilities: ['studio-image'],
    creative: { studio: { kind } },
  }
}

/** Shared base, independently downloadable relighting modes. Only the authors' two offsets match, even after a rename. */
export class StudioWeights {
  readonly library: Library
  #qwen = false
  #base = false

  constructor({ models, gpu }: PluginContext) {
    const base = files(sd15, SD, () => this.#base)
    const page = `https://huggingface.co/${light.repo}`
    const offers: (ModelOffer & { capabilities: Capability[] })[] = [
      {
        id: 'qwen-image-layered',
        name: QWEN,
        note: '生成式拆层 · NVIDIA BF16（计算能力 8.0+）· 显存 ≥8 GB · 内存 ≥56 GB',
        licence: APACHE,
        capabilities: ['studio-image'],
        tip: '装载时需约 54 GB 可用内存，建议配备 64 GB 以上。显存不足时逐层加载，很慢。也可选择更轻的 LayerD 设计稿拆层。',
        files: files(layered, QWEN, () => this.#qwen),
      },
      ...OFFSETS.map(({ mode, file: [file, size, sha256], name, note }): ModelOffer & { capabilities: Capability[] } => ({
        id: `ic-light-${mode}`,
        name,
        note: `重新打光 · ${note} · NVIDIA 显存 ≥4 GB · 内存 ≥6 GB`,
        licence: RAIL,
        capabilities: ['studio-image'],
        tip: '需要透明前景。两种模式共享 SD 1.5 底模，装载时需约 4 GB 可用内存。请先阅读 CreativeML OpenRAIL-M 许可和使用限制。',
        files: [
          ...base,
          {
            name: file,
            file: `diffusers/IC-Light/${file}`,
            into: 'models',
            size,
            sha256,
            urls: [`${page}/resolve/${light.revision}/${file}`],
            model: {
              kind: 'other',
              architecture: 'ic-light',
              card: { name, licence: RAIL.name },
              page,
              site: 'Hugging Face',
              version: light.revision,
            },
          },
        ],
      })),
    ]
    const queue = models.offers(() => offers)
    const listeners = new Set<() => void>()
    let hardware: GpuDevice[] | string = '正在检测本机显卡'
    const issue = (id: string) => (typeof hardware === 'string' ? hardware : hardwareProblem(id === 'qwen-image-layered', hardware))
    const refresh = async () => {
      hardware = await gpu.devices().catch(() => '无法读取本机显卡信息，请检查 NVIDIA 驱动后刷新')
      for (const listener of listeners) listener()
    }
    this.library = {
      ...queue,
      refresh,
      onChange(listener) {
        const off = queue.onChange(listener)
        listeners.add(listener)
        return () => {
          off()
          listeners.delete(listener)
        }
      },
      state() {
        const state = queue.state()
        for (const item of state.items) {
          const problem = issue(item.id)
          if (problem && !item.problem && item.state !== 'downloading') item.problem = problem
        }
        return state
      },
      download(id) {
        const problem = issue(id)
        if (problem) throw new Error(problem)
        queue.download(id)
      },
    }
    void refresh()
  }

  add(entries: ModelEntry[], found: Found): void {
    this.#qwen = false
    let base: ModelEntry | undefined
    for (const m of entries) {
      if (m.kind !== 'model' || m.format !== 'folder') continue
      if (m.architecture === 'qwen-image-layered' && complete(m.path, layered)) {
        this.#qwen = true
        found.models.push({
          id: m.path,
          name: m.card.name,
          file: m.path,
          family: m.architecture,
          note: `${QWEN} · 建议 64 GB 以上内存，显存不足时逐层运行`,
          ...studioChoice('layered'),
        })
        found.sources.set(m.path, { path: m.path, architecture: m.architecture, size: m.size })
      }
      if (!base && m.architecture === 'sd1' && (complete(m.path, sd15) || complete(m.path, sd15, true))) base = m
    }
    this.#base = !!base
    if (!base) return
    const offsets: Partial<Record<'light' | 'background', string>> = {}
    const modes: string[] = []
    for (const { mode, file, note } of OFFSETS) {
      const offset = entries.find((m) => m.format === 'safetensors' && m.sha256 === file[2])
      if (!offset) continue
      offsets[mode] = offset.path
      modes.push(note)
    }
    if (!modes.length) return
    const id = 'ic-light-sd15'
    found.models.push({
      id,
      name: 'IC-Light',
      identity: id,
      family: 'ic-light',
      note: `${SD} · ${modes.join('、')}`,
      ...studioChoice('relight'),
    })
    found.sources.set(id, { path: base.path, architecture: 'ic-light', size: base.size, offsets })
  }
}
