/**
 * Finding models in the folders the user names, and turning what the engine says about each file into the choices the
 * app offers. A MOSS-Image bundle is a folder with transformer/, text_encoder/, tokenizer/ and vae/; every other weight
 * file is asked about one by one with `inspect`, whose answers are cached, since they depend only on the file.
 */
import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Choice, ControlChoice, ModelChoice } from '@picreation/plugin-api'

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

/** How deep a scan goes below each folder the user names. */
const MAX_DEPTH = 5
const BUNDLE_PARTS = ['transformer', 'text_encoder', 'tokenizer', 'vae']

/** A MOSS-Image folder. Without weights (only configs and tokenizer) it is no model of its own, but lends those. */
export interface Bundle {
  path: string
  complete: boolean
}

const hasWeights = async (dir: string) => (await readdir(dir).catch(() => [])).some((name) => name.endsWith('.safetensors'))

/** The bundles and weight files under `roots` (folders, or weight files themselves). A bundle's own files are not listed. */
export async function walk(roots: string[]): Promise<{ bundles: Bundle[]; files: WeightFile[] }> {
  const bundles: Bundle[] = []
  const files: WeightFile[] = []
  const add = async (path: string) => {
    const info = await stat(path).catch(() => null)
    if (info) files.push({ path, size: info.size, mtime: info.mtimeMs })
  }
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return // a folder that went away or cannot be read has nothing to offer
    }
    const names = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name))
    if (BUNDLE_PARTS.every((part) => names.has(part))) {
      const weights = await Promise.all(['transformer', 'text_encoder', 'vae'].map((part) => hasWeights(join(dir, part))))
      bundles.push({ path: dir, complete: weights.every(Boolean) })
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory() && depth < MAX_DEPTH) await visit(path, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.safetensors')) await add(path)
    }
  }
  for (const root of roots) {
    if (root.endsWith('.safetensors')) await add(root)
    else await visit(root, 0)
  }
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
  /** Files the engine cannot use, with why, for the log. */
  skipped: string[]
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

/**
 * The choices the found files make. Complete bundles run at reference or high; a file runs at the tiers the engine
 * allows it. A DiT that borrows a bundle without weights also takes a text encoder file (an INT8 one when there is) and
 * a VAE file (the small one when there is).
 */
export function choicesFrom(bundles: Bundle[], inspected: (Inspected & { size: number })[]): Found {
  const found: Found = { models: [], sources: new Map(), vaes: [], loras: [], controls: [], edits: [], skipped: [] }
  for (const { path } of bundles.filter((b) => b.complete)) {
    found.models.push({ id: path, name: `${basename(dirname(path))} ${basename(path)}`, tiers: ['reference', 'high'], note: '模型包' })
    found.sources.set(path, { bundle: path })
  }
  const usable = inspected.filter((file) => {
    if (!file.loadable && file.kind !== 'unknown' && file.kind !== 'text_encoder') found.skipped.push(`${file.path}: ${file.note ?? ''}`)
    return file.loadable
  })
  const encoders = usable.filter((f) => f.kind === 'text_encoder').map((f) => f.path)
  const encoder = encoders.find((p) => /int8/i.test(basename(p))) ?? encoders[0]
  for (const file of usable) {
    const choice = { id: file.path, name: nameOf(file.path), note: gib(file.size) }
    if (file.kind === 'vae') found.vaes.push(choice)
    else if (file.kind === 'lora') {
      found.loras.push(choice)
      if (/edit/i.test(file.path)) found.edits.push(file.path)
    } else if (file.kind === 'control_adapter') found.controls.push({ ...choice, kinds: file.control_kinds ?? [] })
  }
  const vae = (found.vaes.find((v) => /small/i.test(v.name)) ?? found.vaes[0])?.id
  for (const file of usable.filter((f) => f.kind === 'dit')) {
    const bundle = bundleFor(file.path, bundles)
    const missing = !bundle ? '模型包（分词器和配置）' : bundle.complete ? null : !encoder ? '文本编码器文件' : !vae ? 'VAE 文件' : null
    if (missing) {
      found.skipped.push(`${file.path}：单文件 DiT 缺少${missing}`)
      continue
    }
    const note = [file.precision, gib(file.size)].filter(Boolean).join(' · ')
    found.models.push({ id: file.path, name: nameOf(file.path), tiers: file.tiers ?? [], note })
    found.sources.set(file.path, {
      bundle: bundle!.path,
      dit: file.path,
      ...(bundle!.complete ? {} : { textEncoder: encoder!, vae: vae! }),
    })
  }
  return found
}
