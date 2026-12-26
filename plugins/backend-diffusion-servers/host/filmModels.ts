import { statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { ModelChoice, ModelEntry, PluginContext, StudioSpec } from '@picreation/plugin-api'

export type FilmSpec = Extract<StudioSpec, { kind: 'videoEdit' | 'remake' }>
type Kind = FilmSpec['kind']
type Library = Pick<PluginContext['models'], 'list' | 'dir'>
interface Weight {
  folder: string
  name: string
  size: number
  sha256: string
}

// Tela v0.5.26 native/presets/recipes.json (W4A8); Viggle-Remake-INT4 f243076c and Comfy-Org/MiniMax-H3 7361244d LFS objects.
const checkpoints = {
  videoEdit: {
    folder: 'diffusion_models',
    name: 'minimax-h3-ref2va-int4.safetensors',
    size: 11_773_627_872,
    sha256: 'f058e417066074ff6d523c7ccfc839a5766b7721a78629d539b4881b71acff17',
  },
  remake: {
    folder: 'diffusion_models',
    name: 'viggle-remake-edit-int4.safetensors',
    size: 11_773_627_872,
    sha256: '0b8663f2fd88393a99b092623c345a981cc7efff87405febd55e426e20a6a83f',
  },
}
const pika = {
  folder: 'loras',
  name: 'pika_h3_flex_ref2va_v1_bf16.safetensors',
  size: 1_956_172_304,
  sha256: 'de3745ceb7d8d5c20898dd8fa3a05f1c0b00089ccd55297b2a8bab95c766b0e0',
}
const shared = [
  {
    folder: 'text_encoders',
    name: 'qwen3vl_32b_minimax_h3_int4.safetensors',
    size: 14_725_124_160,
    sha256: '55aa13b2a012ca32f09f1c898e93f66344f3b897559068d11733dabff6ac0a6b',
  },
  {
    folder: 'vae',
    name: 'minimax_h3_video_vae_int8_convrot.safetensors',
    size: 2_811_065_184,
    sha256: '52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e',
  },
  {
    folder: 'vae',
    name: 'minimax_h3_audio_vae_fp32.safetensors',
    size: 605_254_808,
    sha256: '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48',
  },
]
const names = { videoEdit: 'MiniMax H3 · 视频局部重绘与配音', remake: 'Viggle Remake Edit · MiniMax H3 关键帧改片' }
const ids = { videoEdit: 'tela-h3-video-edit-int4', remake: 'tela-viggle-remake-edit-int4' }
const licence = (kind: Kind) =>
  `https://huggingface.co/${kind === 'remake' ? 'Viggle/Viggle-Remake' : 'MiniMaxAI/MiniMax-H3'}/blob/main/LICENSE`
const restriction = 'MiniMax H3 社区许可不覆盖欧盟、英国、韩国和美国，模型及输出均受限制。'

export function setupFilm(kind: Kind): string {
  const source = kind === 'remake' ? 'Viggle-Remake-INT4' : 'MiniMax-H3-INT4'
  return `${restriction}${licence(kind)}。取得授权后，在应用下载目录外新建文件夹：从 Hugging Face 的 sfumato-ai/${source} 将 dit/${checkpoints[kind].name} 放入 diffusion_models/；从 sfumato-ai/MiniMax-H3-INT4 取 text_encoders/${shared[0]!.name}；从 Comfy-Org/MiniMax-H3 取 ${[...shared.slice(1), ...(kind === 'videoEdit' ? [pika] : [])].map((w) => `${w.folder}/${w.name}`).join('、')}，保留子目录。在「模型库 → 导入文件夹」选这个根目录，等待 SHA-256 校验完成。`
}

export async function authorizeFilm(ctx: Pick<PluginContext, 'ask'>, kind: Kind): Promise<void> {
  const yes = await ctx.ask({
    title: `确认本次使用 ${names[kind]} 的许可`,
    message: `${restriction}请阅读 ${licence(kind)}（含可接受使用政策）。仅在许可地域内运行并使用输出，确保拥有素材及肖像授权，公开时标明 AI 生成，商用须同时符合 Tela BUSL-1.1。仅使用你已导入的权重，不会上传素材。`,
    accept: '我符合地域限制并同意条款',
    decline: '不运行',
  })
  if (!yes) throw new Error('尚未确认 MiniMax H3 许可，本次未运行。请由管理员在应用内确认地域和使用条款')
}

// The library hashes imports in the background and groups copies by SHA. Never elect an app download as an import.
function roots(lib: Library, entry: ModelEntry | undefined, weight: Weight): string[] {
  if (!entry || entry.size !== weight.size || entry.format !== 'safetensors') return []
  const paths = entry.downloaded ? entry.copies : [entry.path, ...entry.copies]
  const found: string[] = []
  for (const file of paths) {
    if (basename(file) !== weight.name || basename(dirname(file)) !== weight.folder) continue
    const root = dirname(dirname(file))
    const part = relative(lib.dir, root)
    if (!isAbsolute(root) || !(isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`))) continue
    const info = statSync(file, { throwIfNoEntry: false })
    if (info?.isFile() && info.size === weight.size && (entry.path !== file || info.mtimeMs === entry.modified)) found.push(root)
  }
  return found
}

export interface FilmBundle {
  kind: Kind
  root?: string
  model: ModelChoice
}

/** All parts must be together: --models resolves its VAEs under this one root. */
export function filmBundles(lib: Library): FilmBundle[] {
  const weights = [...Object.values(checkpoints), pika, ...shared]
  const locations = new Map<Weight, string[]>()
  for (const entry of lib.list()) {
    const weight = entry.sha256 && weights.find((w) => w.sha256 === entry.sha256)
    if (weight) locations.set(weight, roots(lib, entry, weight))
  }
  return (['videoEdit', 'remake'] as const).map((kind): FilmBundle => {
    const main = checkpoints[kind]
    const required = [main, ...shared, ...(kind === 'videoEdit' ? [pika] : [])]
    const folders = new Set(required.flatMap((w) => locations.get(w) ?? []))
    let lacking = required,
      root: string | undefined
    for (const dir of folders) {
      const missing = required.filter((w) => !locations.get(w)?.includes(dir))
      if (missing.length < lacking.length) lacking = missing
      if (!missing.length) {
        root = dir
        break
      }
    }
    const model: ModelChoice = {
      id: ids[kind],
      name: names[kind],
      tiers: [],
      takes: ['prompt', 'seed'],
      family: 'h3',
      capabilities: ['studio-video'],
      creative: { studio: { kind, video: true, maxInputs: kind === 'remake' ? 3 : 2 } },
      plainInputs: false,
      limits: { grid: 1, side: 4096, fps: [24] },
      ...(root
        ? { file: join(root, main.folder, main.name), sha256: main.sha256, note: `INT4 · 本机导入 · ${restriction}` }
        : { lacking: lacking.map((w) => w.name), note: setupFilm(kind) }),
    }
    return { kind, root, model }
  })
}

export function filmWeights(kind: Kind): string[] {
  const args = ['--checkpoint', checkpoints[kind].name, '--quant', 'dit=w4a8', '--quant', 'text=w4a8', '--spark', 'on', '--cfg', '1.0']
  return kind === 'remake'
    ? ['--preset', 'viggle-remake', ...args, '--sampler', 'euler', '--knots', '1.0,0.983607,0.96,0.923077,0.857143,0.705882,0.0']
    : [...args, '--lora', `${pika.name}:1.0:branch`, '--sampler', 'lcm', '--knots', '1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0']
}
