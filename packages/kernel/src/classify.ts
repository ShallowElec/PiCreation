/**
 * What a model file is, told from the file itself where it can be: a safetensors file starts with a JSON header naming
 * every tensor, and the names give away the kind and the family (a LoRA has lora_down, SDXL has label_emb, Flux has
 * double_blocks…). GGUF and pickled files are not opened; the folder they sit in (ComfyUI's loras/, A1111's VAE/) says
 * what they are, or they stay `other`, still usable by a plugin that knows better.
 */
import { open, readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { ClassifierRule, ModelFormat, ModelKind } from '@picreation/plugin-api'

export interface Classified {
  kind: ModelKind
  architecture?: string
  format: Exclude<ModelFormat, 'folder'>
}

/** The extensions the library lists, by format; `.sft` is a short safetensors name some tools use. */
export const FORMATS: Record<string, Classified['format']> = {
  '.safetensors': 'safetensors',
  '.sft': 'safetensors',
  '.gguf': 'gguf',
  '.ckpt': 'ckpt',
  '.pt': 'ckpt',
  '.pth': 'ckpt',
}

/** A header larger than this is not a real one; the format caps it at 100 MB. */
const MAX_HEADER = 100 * 2 ** 20

/** The tensor names and metadata of a safetensors file; null when it is not one. */
async function readHeader(path: string): Promise<{ names: string[]; metadata: Record<string, string> } | null> {
  const file = await open(path, 'r')
  try {
    const head = Buffer.alloc(8)
    if ((await file.read(head, 0, 8, 0)).bytesRead < 8) return null
    const length = Number(head.readBigUInt64LE())
    if (length < 2 || length > MAX_HEADER) return null
    const text = Buffer.alloc(length)
    if ((await file.read(text, 0, length, 8)).bytesRead < length) return null
    let json: unknown
    try {
      json = JSON.parse(text.toString('utf8'))
    } catch {
      return null // not JSON: something else that happens to end in .safetensors
    }
    if (!json || typeof json !== 'object') return null
    const { __metadata__: metadata, ...tensors } = json as Record<string, unknown>
    const meta = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {}
    return {
      names: Object.keys(tensors),
      metadata: Object.fromEntries(Object.entries(meta).filter((e): e is [string, string] => typeof e[1] === 'string')),
    }
  } finally {
    await file.close()
  }
}

/** Families by tensors only they have, the most specific first: each lists name parts that must all be there. */
const FAMILIES: [architecture: string, parts: string[]][] = [
  ['hunyuan-video', ['double_blocks', 'txt_in.individual_token_refiner']],
  ['wan', ['patch_embedding', 'text_embedding']],
  ['ltx', ['patchify_proj', 'adaln_single']],
  ['flux', ['double_blocks']],
  ['flux', ['single_transformer_blocks']],
  ['sd3', ['joint_blocks']],
  ['sdxl', ['input_blocks', 'label_emb']],
  ['sdxl', ['conditioner.embedders.1']],
  ['sdxl', ['lora_te2_']],
  ['sdxl', ['text_encoder_2']],
  ['sd2', ['cond_stage_model.model.transformer']],
  ['sd1', ['input_blocks']],
  ['sd1', ['lora_te_']],
]
const VIDEO = new Set(['hunyuan-video', 'wan', 'ltx'])

/** What kohya's and the model spec's metadata call a family, by the start of the value. */
const METADATA: [prefix: string, architecture: string][] = [
  ['stable-diffusion-xl', 'sdxl'],
  ['sdxl', 'sdxl'],
  ['stable-diffusion-v1', 'sd1'],
  ['sd_v1', 'sd1'],
  ['stable-diffusion-v2', 'sd2'],
  ['sd_v2', 'sd2'],
  ['stable-diffusion-3', 'sd3'],
  ['sd3', 'sd3'],
  ['flux', 'flux'],
]

/**
 * Kinds that say nothing of a family on their own, tried before families since a LoRA or a ControlNet carries the
 * names of the model it is for. `any`: one of the name parts is there; `only`: every name is one of these.
 */
const ADD_ONS: { kind: ModelKind; any?: string[]; only?: string[]; architecture?: string }[] = [
  { kind: 'lora', any: ['lora_up.', 'lora_down.', 'lora_A.', 'lora_B.', 'lora.up.', 'lora.down.', '.hada_w1', '.lokr_w1'] },
  { kind: 'control', any: ['control_model.', 'input_hint_block', 'controlnet_'] },
  { kind: 'embedding', any: ['emb_params', 'string_to_param'] },
  { kind: 'embedding', only: ['clip_l', 'clip_g'], architecture: 'sdxl' },
  { kind: 'upscaler', any: ['conv_first.', 'RRDB_trunk.', '.RDB1.', '.rdb1.'] },
]

/** Parts of a model on their own, for files with no family's names. */
const PARTS: { kind: ModelKind; any: string[]; architecture?: string }[] = [
  { kind: 'vae', any: ['decoder.conv_in', 'decoder.upsamples'] },
  { kind: 'text-encoder', any: ['text_model.encoder.', 'transformer.resblocks.'], architecture: 'clip' },
  { kind: 'text-encoder', any: ['encoder.block.'], architecture: 't5' },
  { kind: 'text-encoder', any: ['model.layers.', 'embed_tokens'] },
]

/** The folder names ComfyUI, A1111 and Forge keep each kind in. */
const FOLDERS: Record<string, ModelKind> = {
  checkpoints: 'model',
  'stable-diffusion': 'model',
  diffusion_models: 'model',
  unet: 'model',
  loras: 'lora',
  lora: 'lora',
  lycoris: 'lora',
  vae: 'vae',
  text_encoders: 'text-encoder',
  clip: 'text-encoder',
  controlnet: 'control',
  t2i_adapter: 'control',
  embeddings: 'embedding',
  upscale_models: 'upscaler',
  esrgan: 'upscaler',
  realesrgan: 'upscaler',
}

/** The kind the folders around `path` hold, nearest first, when one of them is a tool's folder for a kind. */
function kindByFolder(path: string): ModelKind | undefined {
  for (let dir = dirname(path), depth = 0; depth < 3 && dir !== dirname(dir); dir = dirname(dir), depth++) {
    const kind = FOLDERS[basename(dir).toLowerCase()]
    if (kind) return kind
  }
  return undefined
}

const hasAll = (names: string[], parts: string[]) => parts.every((part) => names.some((n) => n.includes(part)))
const hasAny = (names: string[], parts: string[]) => names.some((n) => parts.some((part) => n.includes(part)))

const ruled = (rule: ClassifierRule) => ({ kind: rule.kind, ...(rule.architecture ? { architecture: rule.architecture } : {}) })

/**
 * What a safetensors file with these tensors and metadata is. Plugins' `rules` name what the app's own table cannot
 * tell the family of.
 */
function classifyTensors(names: string[], metadata: Record<string, string>, rules: ClassifierRule[]): Omit<Classified, 'format'> {
  const found = byTable(names, metadata)
  if (found.architecture) return found
  const rule = rules.find((r) => r.tensors && hasAll(names, r.tensors))
  return rule ? ruled(rule) : found
}

function byTable(names: string[], metadata: Record<string, string>): Omit<Classified, 'format'> {
  const said = (metadata['modelspec.architecture'] ?? metadata['ss_base_model_version'] ?? '').toLowerCase()
  const family = METADATA.find(([prefix]) => said.startsWith(prefix))?.[1] ?? FAMILIES.find(([, parts]) => hasAll(names, parts))?.[0]
  const of = (architecture: string | undefined) => (architecture ? { architecture } : {})
  const addOn = ADD_ONS.find(
    (a) => (a.any && hasAny(names, a.any)) || (a.only && names.length > 0 && names.every((n) => a.only!.includes(n))),
  )
  if (addOn) return { kind: addOn.kind, ...of(addOn.kind === 'upscaler' ? undefined : (addOn.architecture ?? family)) }
  if (family) return { kind: VIDEO.has(family) ? 'video' : 'model', architecture: family }
  const part = PARTS.find((p) => hasAny(names, p.any))
  return part ? { kind: part.kind, ...of(part.architecture) } : { kind: 'other' }
}

/** Diffusers pipelines by the start of their class name, the most specific first. */
const PIPELINES: [prefix: string, architecture: string][] = [
  ['StableDiffusionXL', 'sdxl'],
  ['StableDiffusion3', 'sd3'],
  ['StableDiffusion', 'sd1'],
  ['Flux', 'flux'],
  ['Wan', 'wan'],
  ['HunyuanVideo', 'hunyuan-video'],
  ['LTX', 'ltx'],
]

/**
 * What a folder holding `names` is when it is one model of several files: a plugin's rule says so, or it is a
 * diffusers folder (model_index.json), whose pipeline class names the family. Null for an ordinary folder.
 */
export async function classifyFolder(dir: string, names: string[], rules: ClassifierRule[]): Promise<Omit<Classified, 'format'> | null> {
  const rule = rules.find((r) => r.folder && r.folder.every((n) => names.includes(n)))
  if (rule) return ruled(rule)
  if (!names.includes('model_index.json')) return null
  // Only the class name is needed, and a damaged index still marks a diffusers folder, just of no known family.
  const index = await readFile(join(dir, 'model_index.json'), 'utf8')
  const name = /"_class_name"\s*:\s*"([^"]+)"/.exec(index)?.[1] ?? ''
  const architecture = PIPELINES.find(([prefix]) => name.startsWith(prefix))?.[1]
  return architecture ? { kind: VIDEO.has(architecture) ? 'video' : 'model', architecture } : { kind: 'model' }
}

/** What the model file at `path` is; null when it is not a model file the library lists. */
export async function classifyFile(path: string, rules: ClassifierRule[] = []): Promise<Classified | null> {
  const format = FORMATS[extname(path).toLowerCase()]
  if (!format) return null
  const header = format === 'safetensors' ? await readHeader(path) : null
  const found = header ? classifyTensors(header.names, header.metadata, rules) : { kind: 'other' as const }
  if (found.kind !== 'other') return { ...found, format }
  return { kind: kindByFolder(path) ?? 'other', format }
}
