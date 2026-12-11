/**
 * What a model file is, told from the file itself where it can be: a safetensors file starts with a JSON header naming
 * every tensor, and the names give away the kind and the family (a LoRA has lora_down, SDXL has label_emb, Flux has
 * double_blocks…). Which names make which family is the plugins' (`modelFamilies`). GGUF and pickled files are not
 * opened; the folder they sit in, when a plugin's `toolFolders` names it (ComfyUI's loras/, A1111's VAE/), says what
 * they are, or they stay `other`, still usable by a plugin that knows better.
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

/** A family as the classifier tries it: a contributed one with its signatures as a list, whether it had one or several. */
export interface Family {
  id: string
  kind: ModelFamily['kind']
  diffusersClass?: string
  signatures: string[][]
  metadata: string[]
  embeddingTensors: string[]
  usualParts: boolean
}

/**
 * The families in the order they are tried: the contributed ones as the contributions index lists them, each just
 * before the family it names as `before`, wherever that one is listed, so a chain of them keeps its order; one whose
 * `before` names no family turned on goes last. Only what the classifier reads is kept, so the order stands for what it
 * would do.
 */
export function familyOrder(contributed: ModelFamily[]): Family[] {
  const one = (signature: string[] | string[][]): signature is string[] => signature.every((part) => typeof part === 'string')
  const pick = ({ id, kind, diffusersClass, signature, metadata, embeddingTensors, usualParts }: ModelFamily): Family => ({
    id,
    kind,
    ...(diffusersClass === undefined ? {} : { diffusersClass }),
    signatures: signature === undefined ? [] : one(signature) ? [signature] : signature,
    metadata: metadata ?? [],
    embeddingTensors: embeddingTensors ?? [],
    usualParts: usualParts === true,
  })
  const order: Family[] = contributed.filter((f) => f.before === undefined).map(pick)
  let waiting = contributed.filter((f) => f.before !== undefined)
  // A family can go in once the one it names is in, which may itself be waiting for another.
  for (let placed = true; placed;) {
    placed = false
    for (const family of waiting) {
      const at = order.findIndex((f) => f.id === family.before)
      if (at < 0) continue
      order.splice(at, 0, pick(family))
      placed = true
    }
    waiting = waiting.filter((f) => !order.some((o) => o.id === f.id))
  }
  return [...order, ...waiting.map(pick)]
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
 * The parts none of `names` starts as, for a model of `family`. Only a family with `usualParts` is known to keep its
 * parts where BUNDLED says: another may keep them elsewhere or need none, so nothing is said of what it lacks.
 */
function lacking(names: string[], where: 'tensors' | 'folders', family: Family): { lacks?: Part[] } {
  if (!family.usualParts) return {}
  const lacks = BUNDLED.filter((b) => !names.some((n) => b[where].some((prefix) => n.startsWith(prefix)))).map((b) => b.part)
  return lacks.length ? { lacks } : {}
}

/**
 * Kinds that say nothing of a family on their own, tried before families since a LoRA or a ControlNet carries the
 * names of the model it is for: one of the name parts is there.
 */
const ADD_ONS: { kind: ModelKind; any: string[] }[] = [
  { kind: 'lora', any: ['lora_up.', 'lora_down.', 'lora_A.', 'lora_B.', 'lora.up.', 'lora.down.', '.hada_w1', '.lokr_w1'] },
  { kind: 'control', any: ['control_model.', 'input_hint_block', 'controlnet_'] },
  { kind: 'embedding', any: ['emb_params', 'string_to_param'] },
  { kind: 'upscaler', any: ['conv_first.', 'RRDB_trunk.', '.RDB1.', '.rdb1.'] },
]

/** Parts of a model on their own, for files with no family's names. */
const PARTS: { kind: ModelKind; any: string[]; architecture?: string }[] = [
  { kind: 'vae', any: ['decoder.conv_in', 'decoder.upsamples'] },
  { kind: 'text-encoder', any: ['text_model.encoder.', 'transformer.resblocks.'], architecture: 'clip' },
  { kind: 'text-encoder', any: ['encoder.block.'], architecture: 't5' },
  { kind: 'text-encoder', any: ['model.layers.', 'embed_tokens'] },
]

/** The kinds tools keep in folders of these names, in lower case, as the plugins' `toolFolders` name them. */
export type FolderKinds = ReadonlyMap<string, ModelKind>

/** The kind the folders around `path` hold, nearest first, when one of them is a tool's folder for a kind. */
function kindByFolder(path: string, folders: FolderKinds): ModelKind | undefined {
  for (let dir = dirname(path), depth = 0; depth < 3 && dir !== dirname(dir); dir = dirname(dir), depth++) {
    const kind = folders.get(basename(dir).toLowerCase())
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
  const found = byFamily(names, metadata, families)
  if (found.architecture) return found
  const rule = rules.find((r) => r.tensors && hasAll(names, r.tensors))
  return rule ? ruled(rule) : found
}

function byFamily(names: string[], metadata: Record<string, string>, families: Family[]): Omit<Classified, 'format'> {
  const said = (metadata['modelspec.architecture'] ?? metadata['ss_base_model_version'] ?? '').toLowerCase()
  const family =
    families.find((f) => f.metadata.some((prefix) => said.startsWith(prefix))) ??
    families.find((f) => f.signatures.some((signature) => hasAll(names, signature)))
  const of = (architecture: string | undefined) => (architecture ? { architecture } : {})
  const addOn = ADD_ONS.find((a) => hasAny(names, a.any))
  if (addOn) return { kind: addOn.kind, ...of(addOn.kind === 'upscaler' ? undefined : family?.id) }
  const embedding = families.find(
    (f) => f.embeddingTensors.length > 0 && names.length > 0 && names.every((n) => f.embeddingTensors.includes(n)),
  )
  if (embedding) return { kind: 'embedding', architecture: embedding.id }
  if (family) return { kind: kindOf(family), architecture: family.id, ...lacking(names, 'tensors', family) }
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

/** Classes whose components keep their settings in a file of another name than config.json, and hold no weights. */
const NO_CONFIG = /(Scheduler|Tokenizer|TokenizerFast|FeatureExtractor|Processor)$/

/**
 * The components of the diffusers folder `dir` that keep a config.json, as its model_index.json names them: its
 * models, not its scheduler, tokenizer or processor, nor one it sets to null. Null when the index is gone or no JSON,
 * as a copy cut short leaves it.
 */
export async function configuredComponents(dir: string): Promise<string[] | null> {
  let index: unknown
  try {
    index = JSON.parse(await readStart(join(dir, 'model_index.json'), MAX_INDEX))
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (typeof index !== 'object' || index === null) return null
  return Object.entries(index).flatMap(([name, value]) =>
    !name.startsWith('_') && Array.isArray(value) && typeof value[1] === 'string' && !NO_CONFIG.test(value[1]) ? [name] : [],
  )
}

/** What the model file at `path` is; null when it is not a model file the library lists. */
export async function classifyFile(
  path: string,
  rules: ClassifierRule[],
  families: Family[],
  folders: FolderKinds,
): Promise<Classified | null> {
  const format = MODEL_FORMATS[extname(path).toLowerCase()]
  if (!format) return null
  const header = format === 'safetensors' ? await readHeader(path) : null
  const found = header ? classifyTensors(header.names, header.metadata, rules, families) : { kind: 'other' as const }
  // A plugin's rule of kind other still names what the file is, such as a model that cuts out a picture's subject.
  if (found.kind !== 'other' || found.architecture) return { ...found, format }
  return { kind: kindByFolder(path, folders) ?? 'other', format }
}
