/**
 * The models the diffusers server can load, among the app's model library: image models of the families it runs, as a
 * diffusers folder (model_index.json) or, for SD 1.5 and SDXL, a single checkpoint file, which diffusers'
 * `from_single_file` reads; video models as diffusers folders of the pipelines in video.ts; the LoRAs for the image
 * families; and the weights of the models that do one task on a picture, BiRefNet to cut out its subject and SAM 2.1
 * to select an object, which this plugin's classifier rules name.
 */
import type { Capability, Choice, ClassifierRule, Limits, ModelChoice, ModelEntry } from '@picreation/plugin-api'
import type { VideoRow } from './video.ts'

interface Family {
  /** How the user reads it. */
  name: string
  /**
   * Its single files load too. An SD3, Flux or Qwen-Image file usually holds the transformer alone, and
   * `from_single_file` would fetch the rest from their gated Hugging Face repos.
   */
  single?: boolean
  /** What its models do, when not the catalog's: drawing from a description, redrawing and inpainting. */
  capabilities?: Capability[]
  selection?: ModelChoice['selection']
  limits?: Limits
  /** The family of the LoRAs it takes, when they are made for the model it was trained from. */
  loras?: string
  /** What memory it needs, when it is more than a graphics card holds. */
  needs?: string
}

const MP = 2 ** 20

/** The library's family names of the image models this backend runs. */
const FAMILIES: Record<string, Family> = {
  sd1: { name: 'SD 1.5', single: true },
  sdxl: { name: 'SDXL', single: true },
  sd3: { name: 'SD 3' },
  flux: { name: 'Flux' },
  // Its pipeline draws at about a megapixel by default; past about three, edits lose detail and drift. The server loads
  // its folders in bfloat16 only, 54 GB of weights, which offloading keeps in system memory; the 38 GB transformer plus
  // the server's 3 GB of headroom must fit in free GPU memory, or it runs layer by layer.
  'qwen-image-edit': {
    name: 'Qwen-Image-Edit',
    capabilities: ['instruct-edit'],
    // Where something is painted over it puts another thing, so what is to go is outlined.
    selection: {
      erase: {
        as: 'outline',
        colour: '#ff00ff',
        words:
          'Remove the object inside the magenta outline, and the outline itself. Fill its place with the background that is behind it.',
      },
    },
    limits: { pixels: { native: MP, max: 3 * MP } },
    loras: 'qwen-image',
    needs: '需约 56 GB 内存；空闲显存不到 41 GB 时逐层运行，很慢',
  },
}

/** The LoRA families the FAMILIES take, and how the user reads them. */
const LORA_FAMILIES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(FAMILIES).flatMap(([id, f]) => (f.loras ? [] : [[id, f.name]]))),
  'qwen-image': 'Qwen-Image',
}

/** The family of the LoRAs a model of `architecture` takes. */
export const loraFamily = (architecture: string): string => FAMILIES[architecture]?.loras ?? architecture

/** Models that do one task on a picture rather than draw one, by their family in the library, and the task. */
const TASK_MODELS: Record<string, { name: string; task: Capability }> = {
  birefnet: { name: 'BiRefNet', task: 'remove-background' },
  sam2: { name: 'SAM 2.1', task: 'segment' },
}

/**
 * What tells the task models' safetensors files apart, as Hugging Face publishes them: BiRefNet's general and lite
 * weights (ZhengPeng7/BiRefNet, BiRefNet_lite), and SAM 2.1's in transformers' layout (facebook/sam2.1-hiera-*).
 */
export const RULES: ClassifierRule[] = [
  { kind: 'other', architecture: 'birefnet', tensors: ['squeeze_module.', 'decoder.gdt_convs_attn_', 'bb.patch_embed.'] },
  { kind: 'other', architecture: 'sam2', tensors: ['vision_encoder.backbone.', 'prompt_encoder.point_embed', 'mask_decoder.'] },
]

/** What the server needs to load a model or a LoRA. */
export interface Source {
  path: string
  architecture: string
  /** Bytes on disk; a folder's files together. */
  size: number
  /** A video folder's pipeline. */
  video?: VideoRow
}

export interface Found {
  models: ModelChoice[]
  loras: Choice[]
  /** The models' and the LoRAs' files, by choice id. */
  sources: Map<string, Source>
}

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`
const mib = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MB`

/** The library's video folders, whose pipelines `choicesFrom` needs read from their configs. */
export const videoFolders = (entries: ModelEntry[]): ModelEntry[] => entries.filter((m) => m.kind === 'video' && m.format === 'folder')

/**
 * A video folder's choice. Its note says that a model too big for the GPU still runs, as the server then loads it in
 * groups of layers, slower, unless its row says what it needs instead.
 */
function videoChoice(m: ModelEntry, row: VideoRow): ModelChoice {
  return {
    id: m.path,
    name: m.card.name,
    tiers: ['standard'],
    note: [row.name, gib(m.size), row.needs ?? '显存不足时自动分批加载'].join(' · '),
    capabilities: row.capabilities,
    limits: row.limits,
    file: m.path,
    ...(m.architecture ? { family: m.architecture } : {}),
  }
}

/** The choice `m` is, when the server can load it. */
function choiceOf(m: ModelEntry, architecture: string): { model: ModelChoice } | { lora: Choice } | null {
  const identity = { file: m.path, family: architecture }
  const family = FAMILIES[architecture]
  const task = TASK_MODELS[architecture]
  if (m.kind === 'model' && family && (m.format === 'folder' || (m.format === 'safetensors' && family.single))) {
    const { capabilities, selection, limits, needs } = family
    const offers = {
      ...(capabilities ? { capabilities } : {}),
      ...(selection ? { selection } : {}),
      ...(limits ? { limits } : {}),
    }
    const note = [family.name, gib(m.size), ...(needs ? [needs] : [])].join(' · ')
    return { model: { id: m.path, name: m.card.name, tiers: ['standard'], note, ...offers, ...identity } }
  }
  if (task && m.format === 'safetensors')
    return {
      model: {
        id: m.path,
        name: m.card.name,
        tiers: ['standard'],
        note: `${task.name} · ${gib(m.size)}`,
        capabilities: [task.task],
        ...identity,
      },
    }
  const lora = LORA_FAMILIES[architecture]
  if (m.kind === 'lora' && lora && m.format === 'safetensors')
    return { lora: { id: m.path, name: m.card.name, note: `${lora} · ${mib(m.size)}`, ...identity } }
  return null
}

/** The choices among `entries`; a video folder is one once its pipeline is read, which `videos` holds by path. */
export function choicesFrom(entries: ModelEntry[], videos: ReadonlyMap<string, VideoRow | null> = new Map()): Found {
  const found: Found = { models: [], loras: [], sources: new Map() }
  for (const m of entries) {
    const video = m.kind === 'video' && m.format === 'folder' ? videos.get(m.path) : undefined
    if (video) {
      found.models.push(videoChoice(m, video))
      found.sources.set(m.path, { path: m.path, architecture: m.architecture ?? '', size: m.size, video })
      continue
    }
    const choice = m.architecture ? choiceOf(m, m.architecture) : null
    if (!choice) continue
    if ('model' in choice) found.models.push(choice.model)
    else found.loras.push(choice.lora)
    found.sources.set(m.path, { path: m.path, architecture: m.architecture!, size: m.size })
  }
  return found
}
