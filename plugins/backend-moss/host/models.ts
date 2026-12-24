/**
 * Finding what MOSS can load among the app's model library, and turning what the engine says about each file into the
 * choices the app offers. A MOSS-Image bundle is a folder with transformer/, text_encoder/, tokenizer/ and vae/, which
 * the plugin teaches the library (`BUNDLE`); every other weight file is asked about one by one with `inspect`, whose
 * answers are cached, since they depend only on the file.
 */
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Choice, ClassifierRule, ControlChoice, ModelChoice, ModelEntry, ModelKind } from '@picreation/plugin-api'

/** What `inspect` says about a file, the parts used here. */
export interface Inspected {
  path: string
  kind: 'dit' | 'text_encoder' | 'vae' | 'lora' | 'control_adapter' | 'unknown'
  loadable: boolean
  note?: string
  precision?: string | null
  tiers?: string[]
  control_kinds?: string[]
}

export interface WeightFile {
  path: string
  size: number
  mtime: number
}

/** The folders the library lists as one MOSS-Image model. */
export const BUNDLE: ClassifierRule = {
  kind: 'model',
  architecture: 'moss-image',
  folder: ['transformer', 'text_encoder', 'tokenizer', 'vae'],
}

/** A MOSS-Image folder. Without weights (only configs and tokenizer) it is no model of its own, but lends those. */
export interface Bundle {
  path: string
  complete: boolean
}

const hasWeights = async (dir: string) => (await readdir(dir).catch(() => [])).some((name) => name.endsWith('.safetensors'))

/** Kinds that belong to one family; of these, only MOSS-Image's or those of no known family can be for MOSS. */
const OF_A_FAMILY = new Set<ModelKind>(['model', 'lora', 'control'])

/**
 * The bundles and weight files among the library's models that MOSS may be able to load: its bundles, and safetensors
 * files of no other family. Text encoders and VAEs are shared between families, so any of them may do.
 */
export async function fromLibrary(models: ModelEntry[]): Promise<{ bundles: Bundle[]; files: WeightFile[] }> {
  const bundles = await Promise.all(
    models
      .filter((m) => m.format === 'folder' && m.architecture === 'moss-image')
      .map(async (m) => ({
        path: m.path,
        complete: (await Promise.all(['transformer', 'text_encoder', 'vae'].map((part) => hasWeights(join(m.path, part))))).every(Boolean),
      })),
  )
  const files = models
    .filter(
      (m) =>
        m.format === 'safetensors' &&
        (m.kind === 'text-encoder' ||
          m.kind === 'vae' ||
          m.kind === 'other' ||
          (OF_A_FAMILY.has(m.kind) && (!m.architecture || m.architecture === 'moss-image'))),
    )
    .map((m) => ({ path: m.path, size: m.size, mtime: m.modified }))
  return { bundles, files }
}

/**
 * How a model choice runs: the bundle it takes its tokenizer and configs from, and the single files that replace the
 * bundle's parts. A bundle without weights needs all three; `vae` is then the one used when the recipe names none.
 */
export interface ModelSource {
  bundle: string
  dit?: string
  textEncoder?: string
  vae?: string
}

export interface Found {
  models: ModelChoice[]
  sources: Map<string, ModelSource>
  vaes: Choice[]
  loras: Choice[]
  controls: ControlChoice[]
  /** LoRAs that make reference pictures work (an edit adapter); the first is added when references are used. */
  edits: string[]
  /** Why the engine cannot use a file, by its path; a model among them stands in `models` too, as `unfit` or `lacking`. */
  skipped: Map<string, string>
}

/** Generic file names that say nothing; such a file is named after its folder. */
const GENERIC = new Set(['pytorch_lora_weights', 'adapter_model', 'lora', 'model', 'diffusion_pytorch_model'])

const stem = (path: string) => basename(path).replace(/\.safetensors$/, '')
const nameOf = (path: string) => (GENERIC.has(stem(path)) ? basename(dirname(path)) : stem(path))
const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`

/** A single-file DiT borrows a bundle's tokenizer and configs: the one of its own variant when its name says which. */
function bundleFor(file: string, bundles: Bundle[]): Bundle | undefined {
  const name = stem(file).toLowerCase()
  const variant = ['base', 'sft'].find((v) => name.includes(v))
  return (variant && bundles.find((b) => basename(b.path).toLowerCase().includes(variant))) || bundles[0]
}

/** The first compute capability with the engine's 8-bit attention, and that of the RTX 50, which alone runs NVFP4. */
const Q8_ATTENTION = 8
const NVFP4 = 12

/**
 * Of `tiers`, those the engine runs a DiT of precision `dit` at with a text encoder of precision `encoder` on a card of
 * compute capability `card` (MossInfer's `resolve_tier`, as MossStudio's `tierForWeights` reads it). `inspect` answers
 * for the bundle's own text encoder and for every card. Reference takes no quantized weights; High is 8-bit attention,
 * which a card without it runs only for quantized weights, as on bf16 ones it would be Reference. What is not known, the
 * weights or the card, rules nothing out by itself.
 */
export function tiersFor(tiers: string[], dit: string | null | undefined, encoder: string | null | undefined, card?: number): string[] {
  if (dit === 'nvfp4' && card !== undefined && card < NVFP4) return []
  const quantized = [dit, encoder].some((p) => p && p !== 'bf16')
  const exact = card !== undefined && card < Q8_ATTENTION
  return tiers.filter((tier) => (tier === 'reference' ? !quantized : tier === 'high' ? quantized || !exact : true))
}

/**
 * The engine takes four reference pictures at most, the one it starts from and the one that sets the layout not among
 * them (`engineParams`), and says how far the one it starts from may change.
 */
const TAKES = { maxReferences: 4, strength: true }

/**
 * The choices the found files make on a card of compute capability `card`. Complete bundles hold bf16 weights, which run
 * at reference or high; a file runs at the tiers the engine allows it. A DiT that borrows a bundle without weights also
 * takes a text encoder file (an INT8 one when there is) and a VAE file (the small one when there is).
 */
export function choicesFrom(bundles: Bundle[], inspected: (Inspected & { size: number })[], card?: number): Found {
  const found: Found = { models: [], sources: new Map(), vaes: [], loras: [], controls: [], edits: [], skipped: new Map() }
  for (const { path } of bundles.filter((b) => b.complete)) {
    found.models.push({
      id: path,
      name: `${basename(dirname(path))} ${basename(path)}`,
      tiers: tiersFor(['reference', 'high'], 'bf16', 'bf16', card),
      note: '模型包',
      file: path,
      family: 'moss-image',
      imageInputs: TAKES,
    })
    found.sources.set(path, { bundle: path })
  }
  const usable = inspected.filter((file) => {
    if (!file.loadable && file.kind !== 'unknown' && file.kind !== 'text_encoder') found.skipped.set(file.path, file.note ?? '')
    return file.loadable
  })
  // Listed all the same, or whoever imported it would look for it in vain.
  const unfit = (file: Inspected, why: string) =>
    found.models.push({
      id: file.path,
      name: nameOf(file.path),
      tiers: file.tiers?.length ? file.tiers : ['high'],
      capabilities: [],
      file: file.path,
      unfit: why,
    })
  // What the engine says of such a file is in English, for the log.
  for (const file of inspected) if (file.kind === 'dit' && !file.loadable) unfit(file, 'MOSS 本地引擎无法加载这个模型文件')
  const encoders = usable.filter((f) => f.kind === 'text_encoder')
  const encoder = encoders.find((f) => /int8/i.test(basename(f.path))) ?? encoders[0]
  for (const file of usable) {
    const choice = { id: file.path, name: nameOf(file.path), note: gib(file.size), file: file.path }
    if (file.kind === 'vae') found.vaes.push(choice)
    else if (file.kind === 'lora') {
      found.loras.push(choice)
      if (/edit/i.test(file.path)) found.edits.push(file.path)
    } else if (file.kind === 'control_adapter') found.controls.push({ ...choice, kinds: file.control_kinds ?? [] })
  }
  const vae = (found.vaes.find((v) => /small/i.test(v.name)) ?? found.vaes[0])?.id
  for (const file of usable.filter((f) => f.kind === 'dit')) {
    const bundle = bundleFor(file.path, bundles)
    const missing = !bundle
      ? ['模型包（分词器和配置）']
      : bundle.complete
        ? []
        : [...(encoder ? [] : ['文本编码器文件']), ...(vae ? [] : ['VAE 文件'])]
    // Of the text encoders still to get, the INT8 one leaves the most models running, so a card that cannot run this one
    // with it cannot at all, and nothing is downloaded in vain.
    const tiers = tiersFor(file.tiers ?? [], file.precision, bundle?.complete ? 'bf16' : encoder ? encoder.precision : 'int8', card)
    if (file.tiers?.length && !tiers.length) {
      const why = `这张显卡不能运行 ${file.precision ?? ''} 权重`
      found.skipped.set(file.path, why)
      unfit(file, why)
      continue
    }
    if (missing.length) {
      const lacks = `缺少${missing.join('、')}`
      found.skipped.set(file.path, `单文件 DiT ${lacks}`)
      found.models.push({
        id: file.path,
        name: nameOf(file.path),
        tiers: tiers.length ? tiers : ['high'],
        lacking: missing,
        note: `${lacks}，请在「模型库」中下载或导入`,
        file: file.path,
        family: 'moss-image',
        imageInputs: TAKES,
      })
      continue
    }
    const note = [file.precision, gib(file.size)].filter(Boolean).join(' · ')
    found.models.push({ id: file.path, name: nameOf(file.path), tiers, note, file: file.path, family: 'moss-image', imageInputs: TAKES })
    found.sources.set(file.path, {
      bundle: bundle!.path,
      dit: file.path,
      ...(bundle!.complete ? {} : { textEncoder: encoder!.path, vae: vae! }),
    })
  }
  return found
}
