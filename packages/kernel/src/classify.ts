/**
 * What a model file is, told from the file itself where it can be: a safetensors file starts with a JSON header naming
 * every tensor, and the names give away the kind and the family (a LoRA has lora_down, SDXL has label_emb, Flux has
 * double_blocks…). GGUF and pickled files are not opened; the folder they sit in (ComfyUI's loras/, A1111's VAE/) says
 * what they are, or they stay `other`, still usable by a plugin that knows better.
 */
import { open } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { ClassifierRule, ModelFamily, ModelFormat, ModelKind } from '@picreation/plugin-api'
import { MODEL_FORMATS } from './shared/models'

/** The parts of a picture or video model that a file may hold or leave to files of their own. */
export type Part = Extract<ModelKind, 'vae' | 'text-encoder'>

export interface Classified {
  kind: ModelKind
  architecture?: string
  format: Exclude<ModelFormat, 'folder'>
  /** The parts an image or video model's file is known not to hold; absent when it holds them all or cannot be told. */
  lacks?: Part[]
}

/** A header larger than this is not a real one; the format caps it at 100 MB. */
const MAX_HEADER = 100 * 2 ** 20

/** Far more than a real model_index.json, which names a few components; it comes from model sites, any size. */
const MAX_INDEX = 64 * 2 ** 10

/** The first `bytes` of the file at `path`, as text. */
async function readStart(path: string, bytes: number): Promise<string> {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await file.read(buffer, 0, bytes, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await file.close()
  }
}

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

/** A family as the classifier tries it; a contributed one is one. */
export type Family = Pick<ModelFamily, 'id' | 'kind' | 'diffusersClass' | 'signature'>

/**
 * The classifier's own families, the most specific first. A safetensors file is of the first family whose `signature`
 * parts are all among its tensor names, a diffusers folder of the first whose `diffusersClass` starts its pipeline's
 * class name. A family with several signatures has a row for each.
 */
const TABLE: Family[] = [
  { id: 'hunyuan-video', kind: 'video', diffusersClass: 'HunyuanVideo', signature: ['double_blocks', 'txt_in.individual_token_refiner'] },
  { id: 'wan', kind: 'video', diffusersClass: 'Wan', signature: ['patch_embedding', 'text_embedding'] },
  { id: 'ltx', kind: 'video', diffusersClass: 'LTX', signature: ['patchify_proj', 'adaln_single'] },
  { id: 'flux', kind: 'image', diffusersClass: 'Flux', signature: ['double_blocks'] },
  { id: 'flux', kind: 'image', signature: ['single_transformer_blocks'] },
  { id: 'sd3', kind: 'image', diffusersClass: 'StableDiffusion3', signature: ['joint_blocks'] },
  { id: 'sdxl', kind: 'image', diffusersClass: 'StableDiffusionXL', signature: ['input_blocks', 'label_emb'] },
  { id: 'sdxl', kind: 'image', signature: ['conditioner.embedders.1'] },
  { id: 'sdxl', kind: 'image', signature: ['lora_te2_'] },
  { id: 'sdxl', kind: 'image', signature: ['text_encoder_2'] },
  { id: 'sd2', kind: 'image', signature: ['cond_stage_model.model.transformer'] },
  { id: 'sd1', kind: 'image', diffusersClass: 'StableDiffusion', signature: ['input_blocks'] },
  { id: 'sd1', kind: 'image', signature: ['lora_te_'] },
]

/**
 * The families in the order they are tried: the table, then the contributed ones as the contributions index lists them
 * (the app's own first), each just before the first row of the family it names as `before`, or last. A `before` may
 * name another contributed family, wherever it is listed. Only what the classifier reads is kept, so the order stands
 * for what it would do.
 */
export function familyOrder(contributed: ModelFamily[]): Family[] {
  const pick = ({ id, kind, diffusersClass, signature }: ModelFamily): Family => ({
    id,
    kind,
    ...(diffusersClass === undefined ? {} : { diffusersClass }),
    ...(signature === undefined ? {} : { signature }),
  })
  const order: Family[] = [...TABLE, ...contributed.filter((f) => f.before === undefined).map(pick)]
  for (const family of contributed) {
    if (family.before === undefined) continue
    const at = order.findIndex((f) => f.id === family.before)
    order.splice(at < 0 ? order.length : at, 0, pick(family))
  }
  return order
}

const kindOf = (family: Family): ModelKind => (family.kind === 'video' ? 'video' : 'model')

/**
 * Where each part is when the model holds it, by name prefix: in one file, ldm and SGM checkpoints keep them under
 * first_stage_model / cond_stage_model / conditioner, ComfyUI's and SD3's under vae / text_encoders; a diffusers folder
 * has a folder for each, vae/ and text_encoder/ (with text_encoder_2/… beside it). A file with none of a part's
 * prefixes is the diffusion model alone, as ComfyUI's diffusion_models/ and unet/ hold them.
 */
const BUNDLED: { part: Part; tensors: string[]; folders: string[] }[] = [
  { part: 'vae', tensors: ['first_stage_model.', 'vae.'], folders: ['vae'] },
  {
    part: 'text-encoder',
    tensors: ['cond_stage_model.', 'conditioner.embedders.', 'text_encoders.', 'text_encoder.'],
    folders: ['text_encoder'],
  },
]

/**
 * The parts none of `names` starts as, for a model of `family`; undefined when metadata named the family, which is
 * always one of the table's. Only the table's families are known to keep their parts where BUNDLED says: a contributed
 * one may keep them elsewhere or need none, so nothing is said of what it lacks.
 */
function lacking(names: string[], where: 'tensors' | 'folders', family: Family | undefined): { lacks?: Part[] } {
  if (family && !TABLE.includes(family)) return {}
  const lacks = BUNDLED.filter((b) => !names.some((n) => b[where].some((prefix) => n.startsWith(prefix)))).map((b) => b.part)
  return lacks.length ? { lacks } : {}
}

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
 * What a safetensors file with these tensors and metadata is. Plugins' `rules` name what the families cannot tell the
 * family of.
 */
function classifyTensors(
  names: string[],
  metadata: Record<string, string>,
  rules: ClassifierRule[],
  families: Family[],
): Omit<Classified, 'format'> {
  const found = byTable(names, metadata, families)
  if (found.architecture) return found
  const rule = rules.find((r) => r.tensors && hasAll(names, r.tensors))
  return rule ? ruled(rule) : found
}

function byTable(names: string[], metadata: Record<string, string>, families: Family[]): Omit<Classified, 'format'> {
  const said = (metadata['modelspec.architecture'] ?? metadata['ss_base_model_version'] ?? '').toLowerCase()
  // Metadata only ever names image families.
  const named = METADATA.find(([prefix]) => said.startsWith(prefix))?.[1]
  const matched = named ? undefined : families.find((f) => f.signature && hasAll(names, f.signature))
  const family = named ?? matched?.id
  const of = (architecture: string | undefined) => (architecture ? { architecture } : {})
  const addOn = ADD_ONS.find(
    (a) => (a.any && hasAny(names, a.any)) || (a.only && names.length > 0 && names.every((n) => a.only!.includes(n))),
  )
  if (addOn) return { kind: addOn.kind, ...of(addOn.kind === 'upscaler' ? undefined : (addOn.architecture ?? family)) }
  if (family) return { kind: matched ? kindOf(matched) : 'model', architecture: family, ...lacking(names, 'tensors', matched) }
  const part = PARTS.find((p) => hasAny(names, p.any))
  return part ? { kind: part.kind, ...of(part.architecture) } : { kind: 'other' }
}

/**
 * What a folder holding `names` is when it is one model of several files: a plugin's rule says so, or it is a
 * diffusers folder (model_index.json), whose pipeline class names the family. Null for an ordinary folder.
 */
export async function classifyFolder(
  dir: string,
  names: string[],
  rules: ClassifierRule[],
  families: Family[],
): Promise<Omit<Classified, 'format'> | null> {
  const rule = rules.find((r) => r.folder && r.folder.every((n) => names.includes(n)))
  if (rule) return ruled(rule)
  if (!names.includes('model_index.json')) return null
  // Only the class name is needed, which diffusers writes first, and a damaged index still marks a diffusers folder,
  // just of no known family. The library reads it on every scan, so a huge one is read no further than its start.
  const index = await readStart(join(dir, 'model_index.json'), MAX_INDEX)
  const name = /"_class_name"\s*:\s*"([^"]+)"/.exec(index)?.[1] ?? ''
  const family = families.find((f) => f.diffusersClass && name.startsWith(f.diffusersClass))
  return family ? { kind: kindOf(family), architecture: family.id, ...lacking(names, 'folders', family) } : { kind: 'model' }
}

/** What the model file at `path` is; null when it is not a model file the library lists. */
export async function classifyFile(path: string, rules: ClassifierRule[] = [], families: Family[]): Promise<Classified | null> {
  const format = MODEL_FORMATS[extname(path).toLowerCase()]
  if (!format) return null
  const header = format === 'safetensors' ? await readHeader(path) : null
  const found = header ? classifyTensors(header.names, header.metadata, rules, families) : { kind: 'other' as const }
  // A plugin's rule of kind other still names what the file is, such as a model that cuts out a picture's subject.
  if (found.kind !== 'other' || found.architecture) return { ...found, format }
  return { kind: kindByFolder(path) ?? 'other', format }
}
