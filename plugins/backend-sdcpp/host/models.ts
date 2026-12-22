/**
 * The models sd-server can run, among the app's model library, and the options that start it with each one's files.
 * A whole checkpoint of SD 1.5, SDXL or SD 3 is one file. A Flux or Wan file holds the diffusion model alone and runs
 * with its text encoders and VAE beside it, which the library has as files of their own: they are told apart by their
 * headers, and by family or file name where a header does not say (Flux.1's VAE from SD 3's, which has its shapes).
 * The library does not open GGUF files, so their family is what their header names, else what their file name says;
 * one of neither runs as a whole checkpoint, as sd.cpp's own conversions are, named as the user named it. A model whose
 * parts are not all there is still listed, saying which are missing, so the user sees what to fetch; so is a variant
 * of a family this backend does not run yet, such as Wan's image-to-video models, saying what it is. Both are refused.
 */
import { basename } from 'node:path'
import type { Capability, Limits, ModelChoice, ModelEntry, ModelKind } from '@picreation/plugin-api'
import type { Header } from './header.ts'

type Tensors = Header['tensors']

/** A file a family's diffusion model runs with, and the sd-server option that loads it. */
interface Part {
  name: string
  option: string
  kind: ModelKind
  /** Whether a file with these tensors is one; undefined when they do not say, as a part of another family has them too. */
  told(tensors: NonNullable<Tensors>): boolean | undefined
  /** Whether it is one by its family in the library or its name, for a file whose tensors do not say. */
  named(m: ModelEntry): boolean
}

const named = (m: ModelEntry, pattern: RegExp) => pattern.test(basename(m.path)) || pattern.test(m.card.name)

/** The shape of the first tensor whose name `pattern` matches. */
function shapeOf(tensors: NonNullable<Tensors>, pattern: RegExp): number[] | undefined {
  for (const [name, shape] of tensors) if (pattern.test(name)) return shape
  return undefined
}

/**
 * Whether a text encoder knows `words` words and gives each `width` numbers, the shape of its token embedding, which
 * CLIP, T5, language models and GGUF files each name in their own way.
 */
const knows = (words: number, width: number) => (tensors: NonNullable<Tensors>) => {
  const shape = shapeOf(tensors, /(^|\.)(token_embedding|shared|embed_tokens|token_embd)\.weight$/)
  return shape && shape[0] === words && shape[1] === width
}

/**
 * Whether a VAE's latents have `channels` channels, between its encoder and its decoder, in `rank` dimensions, one more
 * for a video's. Undefined when they do, as families share such latents and not the VAE.
 */
const latents = (channels: number, rank: 4 | 5) => (tensors: NonNullable<Tensors>) => {
  const shape = shapeOf(tensors, /(^|\.)decoder\.conv(_in|1)\.weight$/)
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
/** Every Wan model but Wan 2.2 TI2V 5B decodes with the Wan 2.1 VAE; that one's own has 48 channels. */
const WAN_VAE: Part = {
  name: 'Wan 2.1 VAE',
  option: '--vae',
  kind: 'vae',
  told: latents(16, 5),
  named: (m) => (m.architecture === 'wan' || named(m, /wan/i)) && !named(m, /2[._]?2/),
}

/**
 * The file among `entries` that is `part`, with what `headers` say. One the library has no kind for, as a GGUF file
 * outside a tool's folders, is one only when its header says so.
 */
function partOf(part: Part, entries: ModelEntry[], headers: ReadonlyMap<string, Header>): ModelEntry | undefined {
  const told = (m: ModelEntry) => {
    const tensors = headers.get(m.path)?.tensors
    return tensors && part.told(tensors)
  }
  const files = entries.filter((m) => m.format !== 'folder')
  return files.find((m) => m.kind === part.kind && (told(m) ?? part.named(m))) ?? files.find((m) => m.kind === 'other' && told(m))
}

const has = (tensors: Tensors, part: string) => !!tensors && [...tensors.keys()].some((n) => n.includes(part))

/** The input channels of the weight `name`, its second dimension, when the header was read. */
function inputs(tensors: Tensors, name: string): number | undefined {
  for (const [n, shape] of tensors ?? []) if (n === name || n.endsWith(`.${name}`)) return shape[1]
  return undefined
}

/**
 * The models other than Flux.1's text-to-image ones that share their names: Chroma and Flux.2 take no CLIP-L, so have
 * no `vector_in` beside their `double_blocks` (diffusers names both otherwise); Fill and Depth or Canny take the
 * picture's latents in beside the noise, 384 and 128 channels where Flux.1 takes 64 (Flux.2 takes 128 too, of its own
 * VAE); Kontext is told from Flux.1 dev only by name.
 */
function fluxVariant(m: ModelEntry, tensors: Tensors): string | undefined {
  const channels = inputs(tensors, 'img_in.weight') ?? inputs(tensors, 'x_embedder.weight')
  const clip = !has(tensors, 'double_blocks') || has(tensors, 'vector_in.')
  if (named(m, /kontext/i)) return 'Flux Kontext'
  if (named(m, /chroma/i) || has(tensors, 'distilled_guidance_layer')) return 'Chroma'
  if (named(m, /flux[._ -]?2/i) || !clip) return 'Flux.2 等不用 CLIP-L 的 Flux 模型'
  if (named(m, /fill/i) || channels === 384) return 'Flux Fill'
  if (named(m, /depth|canny/i) || (channels ?? 64) !== 64) return 'Flux Depth 和 Canny'
  return undefined
}

/**
 * Wan's models other than its text-to-video ones, which share their names: VACE has blocks of its own, image-to-video
 * takes the picture's latents in, 36 channels, and 2.2 TI2V 5B its own VAE's 48; the experts of 2.2 A14B are told from
 * 2.1's 14B only by name.
 */
function wanVariant(m: ModelEntry, tensors: Tensors): string | undefined {
  const channels = inputs(tensors, 'patch_embedding.weight')
  if (named(m, /vace/i) || has(tensors, 'vace_')) return 'Wan VACE'
  if (named(m, /ti2v/i) || channels === 48) return 'Wan 2.2 TI2V'
  if (named(m, /i2v|flf2v/i) || has(tensors, 'img_emb.') || channels === 36) return 'Wan 图生视频模型'
  if (named(m, /wan[-_ ]?2[._]2|(high|low)[-_ ]?noise/i)) return 'Wan 2.2 A14B'
  return undefined
}

interface Family {
  name: string
  kind: 'image' | 'video'
  /** How its own file loads: as a whole checkpoint, or as the diffusion model beside its parts. */
  option: '--model' | '--diffusion-model'
  parts: Part[]
  /** Width and height are multiples of this, the latent's scale times the model's patch size. */
  grid: number
  /** It is guidance-distilled, as Flux dev is: the recipe's CFG is its distilled guidance, and real CFG stays 1. */
  distilled?: boolean
  capabilities?: Capability[]
  limits?: Limits
  /**
   * For a whole checkpoint: what its text encoder's tensors are named with, as the diffusion model alone has the same
   * names otherwise. ComfyUI-GGUF's files of these families are the diffusion model alone.
   */
  encoder?: string
  /** What `m` is, said after 暂不支持, when it is a variant of the family this backend does not run. */
  variant?: (m: ModelEntry, tensors: Tensors) => string | undefined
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
  /** The parts the library lacks, by name. */
  missing: string[]
  /** What it is, said after 暂不支持, when it is a variant this backend does not run. */
  unsupported?: string
}

export interface Found {
  models: ModelChoice[]
  /** By choice id. */
  runs: Map<string, Model>
}

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`

const READ: ReadonlySet<ModelKind> = new Set(['model', 'video', 'text-encoder', 'vae', 'other'])

/** Whether `m` may be a model this backend runs or a part of one, whose header `choicesFrom` is then to be given. */
export function wantsHeader(m: ModelEntry): m is ModelEntry & { format: 'gguf' | 'safetensors' } {
  return (m.format === 'gguf' || m.format === 'safetensors') && READ.has(m.kind)
}

/** The family `m` runs as, with its id when it is one of the library's, when it is a model this backend runs. */
function familyOf(m: ModelEntry, header: Header | undefined): { id?: string; family: Family } | null {
  if (!wantsHeader(m) || m.kind === 'text-encoder' || m.kind === 'vae') return null
  if (m.format === 'safetensors') {
    const family = m.architecture ? FAMILIES[m.architecture] : undefined
    return family && m.kind === (family.kind === 'video' ? 'video' : 'model') ? { id: m.architecture!, family } : null
  }
  // The folder a GGUF file is in says it is a model, not whether it makes pictures or videos.
  const id = m.architecture ?? header?.architecture ?? GGUF_NAMES.find(([pattern]) => named(m, pattern))?.[1]
  if (id) return FAMILIES[id] ? { id, family: FAMILIES[id] } : null
  return m.kind === 'other' ? null : { family: UNKNOWN_GGUF }
}

/** The models among `entries` that sd-server runs, with what `headers`, by path, says of them. */
export function choicesFrom(entries: ModelEntry[], headers: ReadonlyMap<string, Header> = new Map()): Found {
  const found: Found = { models: [], runs: new Map() }
  for (const m of entries) {
    const header = headers.get(m.path)
    const of = familyOf(m, header)
    if (!of) continue
    const { id, family } = of
    const tensors = header?.tensors
    const unsupported =
      family.encoder && tensors && !has(tensors, family.encoder) ? `${family.name} 的单独扩散模型` : family.variant?.(m, tensors)
    const args = [family.option, m.path]
    const missing: string[] = []
    let bytes = m.size
    for (const part of unsupported ? [] : family.parts) {
      const file = partOf(part, entries, headers)
      if (!file) missing.push(part.name)
      else {
        args.push(part.option, file.path)
        bytes += file.size
      }
    }
    const said = unsupported ? [`暂不支持 ${unsupported}`] : missing.length ? [`缺少 ${missing.join('、')}`] : []
    const { capabilities, limits } = family
    found.models.push({
      id: m.path,
      name: m.card.name,
      tiers: ['standard'],
      note: [family.name, gib(m.size), ...said].join(' · '),
      file: m.path,
      ...(id ? { family: id } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(limits ? { limits } : {}),
    })
    const run: Model = { name: m.card.name, kind: family.kind, args, bytes, grid: family.grid, distilled: !!family.distilled, missing }
    found.runs.set(m.path, unsupported ? { ...run, unsupported } : run)
  }
  return found
}
