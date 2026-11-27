/**
 * The models the diffusers server can load, among the app's model library: image models of the families it runs, as a
 * diffusers folder (model_index.json) or, for SD 1.5 and SDXL, a single checkpoint file, which diffusers'
 * `from_single_file` reads; and the LoRAs for those families.
 */
import type { Choice, ModelChoice, ModelEntry } from '@picreation/plugin-api'

/** The library's family names this backend runs, and how the user reads them. */
const FAMILIES: Record<string, string> = { sd1: 'SD 1.5', sdxl: 'SDXL', sd3: 'SD 3', flux: 'Flux' }
/**
 * Families whose single files the server loads. An SD3 or Flux file usually holds the transformer alone, and
 * `from_single_file` would fetch the rest from their gated Hugging Face repos.
 */
const SINGLE_FILES = new Set(['sd1', 'sdxl'])

/** What the server needs to load a model or a LoRA. */
export interface Source {
  path: string
  architecture: string
  /** Bytes on disk; a folder's files together. */
  size: number
}

export interface Found {
  models: ModelChoice[]
  loras: Choice[]
  /** The models' and the LoRAs' files, by choice id. */
  sources: Map<string, Source>
}

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`
const mib = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MB`

export function choicesFrom(entries: ModelEntry[]): Found {
  const found: Found = { models: [], loras: [], sources: new Map() }
  for (const m of entries) {
    const family = m.architecture && FAMILIES[m.architecture]
    if (!family) continue
    const identity = { file: m.path, family: m.architecture! }
    if (m.kind === 'model' && (m.format === 'folder' || (m.format === 'safetensors' && SINGLE_FILES.has(m.architecture!))))
      found.models.push({ id: m.path, name: m.card.name, tiers: ['standard'], note: `${family} · ${gib(m.size)}`, ...identity })
    else if (m.kind === 'lora' && m.format === 'safetensors')
      found.loras.push({ id: m.path, name: m.card.name, note: `${family} · ${mib(m.size)}`, ...identity })
    else continue
    found.sources.set(m.path, { path: m.path, architecture: m.architecture!, size: m.size })
  }
  return found
}
