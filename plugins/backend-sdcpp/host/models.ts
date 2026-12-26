/**
 * The models sd-server can run, among the app's model library, and the options that start it with each one's files.
 * A whole checkpoint of SD 1.5, SDXL or SD 3 is one file. A Flux.1, FLUX.2 klein, Qwen-Image-Edit or Wan file holds the
 * diffusion model alone and runs with its text encoders and VAE beside it, which the library has as files of their own:
 * they are told apart by their headers, and by family or file name where a header does not say (Flux.1's VAE from SD
 * 3's, which has its shapes). The library does not tell what a GGUF file is, so its family is what its header says, else its
 * file name; one of neither runs as a whole checkpoint, as sd.cpp's own conversions are, named as the user named it. A model whose
 * parts are not all there is still listed, saying which are missing, so the user sees what to fetch; so is a variant
 * of a family this backend does not run yet, such as Wan's image-to-video models, saying what it is, and one that needs
 * a larger card than the machine has. All are refused, and the last two are listed as doing nothing, so that nothing is
 * started with one.
 */
import { basename } from 'node:path'
import type { Capability, GpuDevice, Limits, ModelChoice, ModelEntry, ModelHeader, ModelKind } from '@picreation/plugin-api'
import { atMost, GIB, gib, kleinFree, picturesOn, tooSmall, type Least } from './memory.ts'

type Tensors = ModelHeader['tensors'] | undefined

const architectureOf = (header: ModelHeader | undefined) => header?.metadata['general.architecture']

/** A LoRA a model runs with, for every request or only for those of a task. */
export interface Lora {
  /** The part it is. */
  name: string
  file: string
  strength: number
  task?: Capability
}

/** A file a family's diffusion model runs with, and the sd-server option that loads it. */
interface Part {
  name: string
  /** None for a LoRA, which sd-server finds in a folder and each request names. */
  option?: string
  lora?: Pick<Lora, 'strength' | 'task'>
  kind: ModelKind
  /** Whether file `m` with this header is one; undefined when it does not say, as a part of another family has it too. */
  told(header: ModelHeader, m: ModelEntry): boolean | undefined
  /** Whether it is one by its family in the library or its name, for a file whose header does not say. */
  named(m: ModelEntry): boolean
}

const named = (m: ModelEntry, pattern: RegExp) => pattern.test(basename(m.path)) || pattern.test(m.card.name)

/** What a file calls the model it holds, in GGUF's key or safetensors'; often nothing. */
const titleOf = (header: ModelHeader | undefined) => header?.metadata['general.name'] ?? header?.metadata['modelspec.title'] ?? ''

/** Whether `pattern` is in the address `m` was downloaded from, or its page's. */
const cameAs = ({ source }: ModelEntry, pattern: RegExp) => pattern.test(source.url ?? '') || pattern.test(source.page ?? '')

const has = (tensors: Tensors, part: string) => !!tensors && [...tensors.keys()].some((n) => n.includes(part))

/** The shape of the first tensor whose name `pattern` matches. */
function shapeOf(tensors: Tensors, pattern: RegExp): number[] | undefined {
  for (const [name, shape] of tensors ?? []) if (pattern.test(name)) return shape
  return undefined
}

/**
 * Whether a text encoder knows `words` words and gives each `width` numbers, the shape of its token embedding, which
 * CLIP, T5, language models and GGUF files each name in their own way.
 */
const knows = (words: number, width: number) => (header: ModelHeader) => {
  const shape = shapeOf(header.tensors, /(^|\.)(token_embedding|shared|embed_tokens|token_embd)\.weight$/)
  return shape && shape[0] === words && shape[1] === width
}

/**
 * Whether a VAE's latents have `channels` channels, between its encoder and its decoder, in `rank` dimensions, one more
 * for a video's. Undefined when they do, as families share such latents and not the VAE.
 */
const latents = (channels: number, rank: 4 | 5) => (header: ModelHeader) => {
  const shape = shapeOf(header.tensors, /(^|\.)decoder\.conv(_in|1)\.weight$/)
  return shape && (shape.length !== rank || shape[1] !== channels) ? false : undefined
}

const CLIP_L: Part = {
  name: 'CLIP-L',
  option: '--clip_l',
  kind: 'text-encoder',
  told: knows(49408, 768),
  named: (m) => (m.architecture === 'clip' || named(m, /clip/i)) && !named(m, /clip[-_ ]?g(?![a-z])|vision/i),
}
const T5XXL: Part = {
  name: 'T5-XXL',
  option: '--t5xxl',
  kind: 'text-encoder',
  told: knows(32128, 4096),
  named: (m) => (m.architecture === 't5' || named(m, /t5/i)) && !named(m, /umt5/i),
}
/** Wan's text encoder, which sd-server loads through the T5 option. */
const UMT5: Part = {
  name: 'UMT5-XXL',
  option: '--t5xxl',
  kind: 'text-encoder',
  told: knows(256384, 4096),
  named: (m) => named(m, /umt5/i),
}
const FLUX_VAE: Part = {
  name: 'Flux VAE',
  option: '--vae',
  kind: 'vae',
  told: latents(16, 4),
  named: (m) => m.architecture === 'flux' || named(m, /flux|^ae\./i),
}
/** Models trained on from a language model to compare texts, which have its shapes and give other numbers for a word. */
const NO_WRITER = /embedding|reranker/i
/**
 * What FLUX.2 klein 4B reads its words with. Qwen3-VL 4B's language half has the same shape, and sd.cpp does not read the
 * weights ComfyUI packs to 4 and 8 bits its own way (`.comfy_quant`).
 */
const QWEN3_4B: Part = {
  name: 'Qwen3 4B',
  option: '--llm',
  kind: 'text-encoder',
  told: (header, m) =>
    knows(151936, 2560)(header) &&
    (architectureOf(header) ?? 'qwen3') === 'qwen3' &&
    !named(m, NO_WRITER) &&
    !NO_WRITER.test(titleOf(header)) &&
    !has(header.tensors, 'visual.') &&
    !has(header.tensors, '.comfy_quant'),
  named: (m) => named(m, /qwen[-_ ]?3[-_ ]?4b/i) && !named(m, NO_WRITER),
}
/**
 * The only VAE that keeps the mean of its latents, whichever size its decoder is. One published without the encoder
 * cannot take the pictures klein edits.
 */
const FLUX2_VAE: Part = {
  name: 'Flux.2 VAE',
  option: '--vae',
  kind: 'vae',
  told: ({ tensors }) => tensors && has(tensors, 'bn.running_mean') && has(tensors, 'encoder.'),
  named: (m) => named(m, /flux[-_. ]?2/i),
}
const QWEN2_VL = /qwen[-_ ]?2[-_ ]?vl/i
/**
 * What Qwen-Image-Edit reads its words with. A GGUF file of it leaves out the half that sees pictures, which is one of its
 * own. Qwen2-VL 7B has the shapes and the architecture of this half, and another half that sees.
 */
const QWEN25_VL: Part = {
  name: 'Qwen2.5-VL 7B',
  option: '--llm',
  kind: 'text-encoder',
  told: (header, m) =>
    architectureOf(header) === 'qwen2vl' && knows(152064, 3584)(header) && !named(m, QWEN2_VL) && !QWEN2_VL.test(titleOf(header)),
  named: (m) => named(m, /qwen[-_ ]?2[._]5[-_ ]?vl[-_ ]?7b/i) && !named(m, /mmproj/i),
}
const QWEN25_VL_VISION: Part = {
  name: 'Qwen2.5-VL 7B mmproj',
  option: '--llm_vision',
  kind: 'text-encoder',
  told: (header) =>
    architectureOf(header) === 'clip' && shapeOf(header.tensors, /^mm\.2\.weight$/)?.[0] === 3584 && has(header.tensors, '.ffn_gate.'),
  named: (m) => named(m, /mmproj/i) && named(m, /qwen[-_ ]?2[._]5[-_ ]?vl[-_ ]?7b/i),
}
/** Trained on from Wan 2.1's, whose shapes it has. */
const QWEN_IMAGE_VAE: Part = {
  name: 'Qwen-Image VAE',
  option: '--vae',
  kind: 'vae',
  told: latents(16, 5),
  named: (m) => named(m, /qwen[-_ ]?image[-_ ]?vae/i),
}
/** The LoRA that brings Qwen-Image-Edit-2511 down from forty steps to four; those of its other versions are not for it. */
const LIGHTNING: Part = {
  name: 'Lightning LoRA',
  kind: 'lora',
  lora: { strength: 1 },
  told: () => undefined,
  named: (m) => named(m, /edit[-_ ]?2511.*lightning.*4[-_ ]?steps?/i),
}
const ANGLES: Part = {
  name: 'Multiple-Angles LoRA',
  kind: 'lora',
  // As its page recommends.
  lora: { strength: 0.9, task: 'camera-angle' },
  told: () => undefined,
  named: (m) => named(m, /edit[-_ ]?2511.*multiple[-_ ]?angles/i),
}
/** Every Wan model but Wan 2.2 TI2V 5B decodes with the Wan 2.1 VAE; that one's own has 48 channels. */
const WAN_VAE: Part = {
  name: 'Wan 2.1 VAE',
  option: '--vae',
  kind: 'vae',
  told: latents(16, 5),
  named: (m) => (m.architecture === 'wan' || named(m, /wan/i)) && !named(m, /2[._]?2/),
}

/** The bits a weight takes in a file from which on it does as well as a larger one, near enough: GGUF's Q4 types take 4.5. */
const ENOUGH_BITS = 4

/** The bits a weight of `m` takes; undefined when its header was not read. */
function bitsOf(m: ModelEntry, header: ModelHeader | undefined): number | undefined {
  if (!header?.tensors.size) return undefined
  let weights = 0
  for (const shape of header.tensors.values()) weights += shape.reduce((n, d) => n * d, 1)
  return (8 * m.size) / weights
}

/**
 * The file among `entries` that is `part`, with what `headers` say: of several the smallest, which leaves the most of a
 * card to the model, but one packed so tightly that it reads words poorly only where there is no other, and then the
 * largest. One the library has no kind for, as a GGUF file outside a tool's folders, is one only when its header says so.
 */
function partOf(part: Part, entries: ModelEntry[], headers: ReadonlyMap<string, ModelHeader>): ModelEntry | undefined {
  const told = (m: ModelEntry) => {
    const header = headers.get(m.path)
    return header && part.told(header, m)
  }
  const files = entries
    .filter((m) => m.format !== 'folder' && (m.kind === part.kind ? (told(m) ?? part.named(m)) : m.kind === 'other' && told(m)))
    .sort((a, b) => a.size - b.size)
  return files.find((m) => (bitsOf(m, headers.get(m.path)) ?? ENOUGH_BITS) >= ENOUGH_BITS) ?? files.at(-1)
}

/** The input channels of the weight `name`, its second dimension, when the header was read. */
function inputs(tensors: Tensors, name: string): number | undefined {
  for (const [n, shape] of tensors ?? []) if (n === name || n.endsWith(`.${name}`)) return shape[1]
  return undefined
}

/**
 * The models other than Flux.1's text-to-image ones that share their names: Chroma and Flux.2 take no CLIP-L, so have
 * no `vector_in` beside their `double_blocks` (diffusers names both otherwise), and Flux.3 has blocks of its own; Fill
 * and Depth or Canny take the picture's latents in beside the noise, 384 and 128 channels where Flux.1 takes 64 (Flux.2
 * takes 128 too, of its own VAE); Kontext is told from Flux.1 dev only by name.
 */
function fluxVariant(m: ModelEntry, header: ModelHeader | undefined): string | undefined {
  const tensors = header?.tensors
  const channels = inputs(tensors, 'img_in.weight') ?? inputs(tensors, 'x_embedder.weight')
  const clip = !has(tensors, 'double_blocks') || has(tensors, 'vector_in.')
  if (named(m, /kontext/i)) return 'Flux Kontext'
  if (named(m, /chroma/i) || has(tensors, 'distilled_guidance_layer')) return 'Chroma'
  if (named(m, /flux[._ -]?3/i) || has(tensors, 'emb_in.image')) return 'Flux.3'
  if (named(m, /flux[._ -]?2/i) || !clip) return 'Flux.2 等不用 CLIP-L 的 Flux 模型'
  if (named(m, /fill/i) || channels === 384) return 'Flux Fill'
  if (named(m, /depth|canny/i) || (channels ?? 64) !== 64) return 'Flux Depth 和 Canny'
  return undefined
}

/**
 * Flux.2's models other than klein 4B, by how wide the text they take is, which is their text encoder's: 7680 numbers a
 * word in klein 4B, 12288 in klein 9B, 15360 in dev. The one klein 4B was distilled from has its shapes, and needs many
 * more steps than the four it is run with here: only words tell it, its own or those of where it came from.
 */
function flux2Variant(m: ModelEntry, header: ModelHeader | undefined): string | undefined {
  const width = inputs(header?.tensors, 'txt_in.weight')
  if (width === 12288) return 'FLUX.2 klein 9B'
  if (width === 15360) return 'FLUX.2 dev'
  if (width !== 7680) return '这个 Flux.2 模型'
  return named(m, /base/i) || /base/i.test(titleOf(header)) || cameAs(m, /klein[^/]*base/i) ? 'FLUX.2 klein Base' : undefined
}

/** What a klein is run as where neither the file nor where it came from says which of the two it is, but at most its name. */
const asKlein4B = (m: ModelEntry, header: ModelHeader | undefined) =>
  /klein/i.test(titleOf(header)) || cameAs(m, /klein/i) ? undefined : '按 klein 4B 运行'

/**
 * Wan's models other than its text-to-video ones, which share their names: VACE has blocks of its own, image-to-video
 * takes the picture's latents in, 36 channels, and 2.2 TI2V 5B its own VAE's 48; the experts of 2.2 A14B are told from
 * 2.1's 14B only by name.
 */
function wanVariant(m: ModelEntry, header: ModelHeader | undefined): string | undefined {
  const tensors = header?.tensors
  const channels = inputs(tensors, 'patch_embedding.weight')
  if (named(m, /vace/i) || has(tensors, 'vace_')) return 'Wan VACE'
  if (named(m, /ti2v/i) || channels === 48) return 'Wan 2.2 TI2V'
  if (named(m, /i2v|flf2v/i) || has(tensors, 'img_emb.') || channels === 36) return 'Wan 图生视频模型'
  if (named(m, /wan[-_ ]?2[._]2|(high|low)[-_ ]?noise/i)) return 'Wan 2.2 A14B'
  return undefined
}

/** Qwen-Image-Edit from 2511 on takes the pictures it edits in at a time of their own, which its files mark. */
const qwenEditVariant = (_: ModelEntry, header: ModelHeader | undefined) =>
  has(header?.tensors, '__index_timestep_zero__') ? undefined : 'Qwen-Image-Edit 2511 以外的版本'

interface Family {
  name: string
  kind: 'image' | 'video'
  /** How its own file loads: as a whole checkpoint, or as the diffusion model beside its parts. */
  option: '--model' | '--diffusion-model'
  parts: Part[]
  /** Options it always runs with. */
  options?: string[]
  /** Width and height are multiples of this, the latent's scale times the model's patch size. */
  grid: number
  /** It is guidance-distilled, as Flux dev is: the recipe's CFG is its distilled guidance, and real CFG stays 1. */
  distilled?: boolean
  /** The steps it was distilled to: it samples with these and its own schedule, and no setting of the recipe's has a say. */
  steps?: number
  /** The shift it samples with, when not its own. */
  shift?: number
  /** What it needs of the card's memory at least, for one kept within what is free (memory.ts). */
  least?: Least
  /** What it does, when not the catalog's. */
  capabilities?: Capability[]
  imageInputs?: { mode: 'references'; maxImages: number }
  takes?: ModelChoice['takes']
  selection?: ModelChoice['selection']
  limits?: Limits
  /**
   * For a whole checkpoint: what its text encoder's tensors are named with, as the diffusion model alone has the same
   * names otherwise. ComfyUI-GGUF's files of these families are the diffusion model alone.
   */
  encoder?: string
  /** What `m` is, when it is a variant of the family this backend does not run. */
  variant?: (m: ModelEntry, header: ModelHeader | undefined) => string | undefined
  /** What it is taken for, said with it, where nothing tells which of two that run differently it is. */
  taken?: (m: ModelEntry, header: ModelHeader | undefined) => string | undefined
}

/** Wan 2.1's sizes at 480p and 720p, at the 16 frames a second it was trained at, up to its 81 frames. */
const WAN: Limits = {
  sizes: [
    { width: 832, height: 480 },
    { width: 480, height: 832 },
    { width: 1280, height: 720 },
    { width: 720, height: 1280 },
  ],
  fps: [16],
  durations: [1, 2, 3, 4, 5],
}

/** The most FLUX.2 klein 4B and Qwen-Image-Edit are asked to draw at once, which is what they draw best at too. */
const MEGAPIXEL = 1024 * 1024

/** The library's families of the models this backend runs, by the ids ComfyUI-GGUF's headers use too. */
const FAMILIES: Record<string, Family> = {
  sd1: { name: 'SD 1.5', kind: 'image', option: '--model', parts: [], grid: 8, encoder: 'cond_stage_model.' },
  sdxl: { name: 'SDXL', kind: 'image', option: '--model', parts: [], grid: 8, encoder: 'conditioner.' },
  sd3: { name: 'SD 3', kind: 'image', option: '--model', parts: [], grid: 16, encoder: 'text_encoders.' },
  flux: {
    name: 'Flux',
    kind: 'image',
    option: '--diffusion-model',
    parts: [CLIP_L, T5XXL, FLUX_VAE],
    grid: 16,
    distilled: true,
    variant: fluxVariant,
  },
  flux2: {
    name: 'Flux.2',
    kind: 'image',
    option: '--diffusion-model',
    parts: [QWEN3_4B, FLUX2_VAE],
    grid: 16,
    steps: 4,
    least: { free: kleinFree(1), shared: 16 * GIB },
    capabilities: ['text-to-image', 'references', 'instruct-edit'],
    // It takes away what is painted over and leaves what is only outlined. Asked to fill an area or a margin, it kept the
    // colour in 29 of 132 pictures; asked to replace a flat shape, in none. Without the natural colours, paper and snow
    // turned pink.
    selection: {
      redraw: {
        as: 'fill',
        colour: '#ff00ff',
        words:
          "Replace the flat magenta shape with this: {prompt}. It is whole, has its natural colours and stands in the picture's own light and perspective. Around it the background goes on, and nothing of the flat magenta shape is left.",
      },
      erase: {
        as: 'fill',
        colour: '#ff00ff',
        words:
          'Remove the flat magenta shape from the picture. Where it was, the background that is behind it is seen, with its own texture, light and colours. Nothing of the flat magenta shape is left.',
      },
      extend: {
        as: 'fill',
        colour: '#ff00ff',
        words:
          'Replace the flat magenta margins with the rest of the scene, so that the picture goes on up to its new edges: {prompt}. There is no frame and no border, nothing of the flat magenta margins is left, and nothing in the picture is repeated.',
      },
    },
    imageInputs: { mode: 'references', maxImages: 4 },
    takes: ['prompt', 'seed', 'size'],
    limits: { pixels: { native: MEGAPIXEL, max: MEGAPIXEL }, grid: 16 },
    variant: flux2Variant,
    taken: asKlein4B,
  },
  'qwen-image-edit': {
    name: 'Qwen-Image-Edit',
    kind: 'image',
    option: '--diffusion-model',
    parts: [QWEN25_VL, QWEN25_VL_VISION, QWEN_IMAGE_VAE, LIGHTNING, ANGLES],
    options: ['--model-args', 'qwen_image_zero_cond_t=true'],
    // sd.cpp takes the pictures it edits in at multiples of 32, so one drawn on a finer grid would be shifted against them.
    grid: 32,
    steps: 4,
    shift: 3,
    least: { free: 7 * GIB, shared: 32 * GIB },
    capabilities: ['instruct-edit', 'camera-angle'],
    // Shown a selection it left or took the wrong thing too often: outlined, 18 of 42 were good; painted over, lines step
    // at its border.
    imageInputs: { mode: 'references', maxImages: 3 },
    takes: ['prompt', 'seed', 'size'],
    limits: { pixels: { native: MEGAPIXEL, max: MEGAPIXEL }, grid: 32 },
    variant: qwenEditVariant,
  },
  wan: {
    name: 'Wan',
    kind: 'video',
    option: '--diffusion-model',
    parts: [UMT5, WAN_VAE],
    grid: 16,
    capabilities: ['text-to-video'],
    limits: WAN,
    variant: wanVariant,
  },
}

const UNKNOWN_GGUF: Family = { name: 'GGUF', kind: 'image', option: '--model', parts: [], grid: 8 }

/** The families a tensor of a GGUF file's gives away. */
const TENSORS: [string, string][] = [
  ['double_stream_modulation_img.', 'flux2'],
  ['__index_timestep_zero__', 'qwen-image-edit'],
]

/**
 * The models a tensor of a GGUF file's gives away that this backend does not run alone. No language model has these. What
 * follows Lumina 2's layout shares its refiners, so they do not tell which of them a file is.
 */
const NOT_RUN: [string, string][] = [
  ['txt_norm.', 'Qwen-Image 和较早的 Qwen-Image-Edit'],
  ['noise_refiner.', 'Z-Image、Lumina 2、OmniGen2 一类模型'],
]

/** What only a file that brings its text encoders has: sd-server loads such a one whole, whatever its family. */
const ENCODERS = ['text_encoders.', 'cond_stage_model.']

/** The families a GGUF file's name gives away, when its header names none. */
const GGUF_NAMES: [RegExp, string][] = [
  [/flux/i, 'flux'],
  [/wan/i, 'wan'],
]

/** What a model choice runs as. */
export interface Model {
  name: string
  kind: 'image' | 'video'
  /** sd-server's options that load it, with the files' paths. */
  args: string[]
  /** Its files' bytes together, which is about what the weights take in memory. */
  bytes: number
  grid: number
  distilled: boolean
  /** The steps it samples with whatever the recipe says, for one distilled to them, and its shift when not its own. */
  steps?: number
  shift?: number
  loras?: Lora[]
  /** The most pixels it draws at once, when it has such a limit. */
  pixels?: number
  /** What it needs of the card's memory at least, when it is kept within what is free. */
  least?: Least
  /** Number of ordered references this complete klein 4B can follow on the current machine. */
  fusionInputs?: number
  /** The parts the library lacks, by name. */
  missing: string[]
  /** Why it does not run here whatever the library has: a variant this backend does not run, or cards too small for it. */
  unfit?: string
}

export interface Found {
  models: ModelChoice[]
  /** By choice id. */
  runs: Map<string, Model>
  /** What the library has of what a model runs with: the families of the models that run here, and the parts, by name. */
  has: Set<string>
}

/** That a model runs only with the parts `missing`, and where they are had. */
export const lacks = (missing: string[]) => `缺少 ${missing.join('、')}：在「模型库」中下载或导入`

/** What a model of the library's family `id` asks for, in words, when the machine's `devices` are too small for it. */
export function tooSmallFor(id: string, devices: GpuDevice[] | undefined): string | undefined {
  const least = FAMILIES[id]?.least
  return least && tooSmall(devices, least)
}

/** Whether a model runs on the machine's `devices` that is too large for `some` of them alone. */
export const runsMore = (devices: GpuDevice[], some: GpuDevice[]): boolean =>
  Object.keys(FAMILIES).some((id) => tooSmallFor(id, some) && !tooSmallFor(id, devices))

const READ: ReadonlySet<ModelKind> = new Set(['model', 'video', 'text-encoder', 'vae', 'other'])

/** Whether `m` may be a model this backend runs or a part of one, whose header `choicesFrom` is then to be given. */
export function wantsHeader(m: ModelEntry): m is ModelEntry & { format: 'gguf' | 'safetensors' } {
  return (m.format === 'gguf' || m.format === 'safetensors') && READ.has(m.kind)
}

/** The family `m` runs as, with its id when it is one of the library's, when it is a model this backend runs, or is known not to. */
function familyOf(m: ModelEntry, header: ModelHeader | undefined): { id?: string; family: Family } | null {
  if (!wantsHeader(m) || m.kind === 'text-encoder' || m.kind === 'vae') return null
  if (m.format === 'safetensors') {
    const family = m.architecture ? FAMILIES[m.architecture] : undefined
    return family && m.kind === (family.kind === 'video' ? 'video' : 'model') ? { id: m.architecture!, family } : null
  }
  // The folder a GGUF file is in says it is a model, not whether it makes pictures or videos. A Flux.2 file's header
  // names it `flux`, or nothing, and Qwen-Image-Edit's as Qwen-Image, so its tensors are asked first.
  const told = TENSORS.find(([name]) => has(header?.tensors, name))?.[1]
  const id = told ?? m.architecture ?? architectureOf(header) ?? GGUF_NAMES.find(([pattern]) => named(m, pattern))?.[1]
  if (id && FAMILIES[id]) return { id, family: FAMILIES[id] }
  const whole = ENCODERS.some((name) => has(header?.tensors, name))
  const other = whole ? undefined : NOT_RUN.find(([name]) => has(header?.tensors, name))?.[1]
  if (other) return { family: { ...UNKNOWN_GGUF, variant: () => other } }
  if (id) return null
  return m.kind === 'other' ? null : { family: UNKNOWN_GGUF }
}

/**
 * Why a model that needs `least` does not run on `devices`, those of `all` the machine's that the build in use runs on.
 * Only CUDA's leaves any out, and only Vulkan's runs on those.
 */
function unfitFor(least: Least, devices: GpuDevice[], all: GpuDevice[]): string | undefined {
  const needs = tooSmall(atMost(devices), least)
  return needs && (tooSmall(atMost(all), least) ? `该模型${needs}` : 'CUDA 版只用 NVIDIA 显卡，改用 Vulkan 版')
}

/**
 * The models among `entries` that sd-server runs on `devices`, those of `all` the machine's that the build in use runs
 * on, with what `headers`, by path, says of them. Without `devices`, as when a driver does not answer, none is too large.
 */
export function choicesFrom(
  entries: ModelEntry[],
  headers: ReadonlyMap<string, ModelHeader> = new Map(),
  devices?: GpuDevice[],
  all = devices,
): Found {
  const parts = new Map(Object.values(FAMILIES).flatMap((f) => f.parts.map((p) => [p, partOf(p, entries, headers)])))
  const found: Found = { models: [], runs: new Map(), has: new Set([...parts].flatMap(([p, file]) => (file ? [p.name] : []))) }
  for (const m of entries) {
    const header = headers.get(m.path)
    const of = familyOf(m, header)
    if (!of) continue
    const { id, family } = of
    const tensors = header?.tensors
    const unsupported =
      family.encoder && tensors && !has(tensors, family.encoder) ? `${family.name} 的单独扩散模型` : family.variant?.(m, header)
    const args = [family.option, m.path, ...(unsupported ? [] : (family.options ?? []))]
    const loras: Lora[] = []
    const missing: string[] = []
    const reads: string[] = []
    let bytes = m.size
    for (const part of unsupported ? [] : family.parts) {
      const file = parts.get(part)
      if (!file) missing.push(part.name)
      else {
        if (part.option) args.push(part.option, file.path)
        if (part.lora) loras.push({ name: part.name, file: file.path, ...part.lora })
        if (part.option === '--llm') reads.push(`文本编码器 ${file.card.name}`)
        bytes += file.size
      }
    }
    const { capabilities, selection, imageInputs, takes, limits, steps, shift, least } = family
    const unfit = unsupported
      ? `stable-diffusion.cpp 不能运行 ${unsupported}`
      : least && devices && unfitFor(least, devices, all ?? devices)
    const lacking = !unfit && missing.length > 0
    const taken = unfit ? undefined : family.taken?.(m, header)
    const images = imageInputs && { ...imageInputs, maxImages: picturesOn(devices, imageInputs.maxImages) }
    const fusionInputs = id === 'flux2' && !unfit && !lacking ? images?.maxImages : undefined
    if (id && !unsupported) found.has.add(id)
    found.models.push({
      id: m.path,
      name: m.card.name,
      tiers: ['standard'],
      note: lacking ? lacks(missing) : [family.name, gib(m.size), ...(taken ? [taken] : []), ...reads].join(' · '),
      ...(lacking ? { lacking: missing } : {}),
      file: m.path,
      ...(id ? { family: id } : {}),
      ...(unfit ? { unfit, capabilities: [] } : capabilities ? { capabilities } : {}),
      ...(images ? { imageInputs: images } : {}),
      ...(fusionInputs ? { creative: { studio: { kind: 'fusion', maxInputs: fusionInputs } } } : {}),
      ...(takes ? { takes } : {}),
      ...(selection ? { selection } : {}),
      ...(limits ? { limits } : {}),
    })
    const run: Model = { name: m.card.name, kind: family.kind, args, bytes, grid: family.grid, distilled: !!family.distilled, missing }
    const sampled = { ...(steps ? { steps } : {}), ...(shift ? { shift } : {}), ...(loras.length ? { loras } : {}) }
    const own = { ...sampled, ...(limits?.pixels ? { pixels: limits.pixels.max } : {}), ...(least ? { least } : {}) }
    found.runs.set(m.path, { ...run, ...own, ...(fusionInputs ? { fusionInputs } : {}), ...(unfit ? { unfit } : {}) })
  }
  return found
}
