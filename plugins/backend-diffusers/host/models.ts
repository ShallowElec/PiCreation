/**
 * The models the diffusers server can load, among the app's model library: image models of the families it runs,
 * as a diffusers folder (model_index.json) or a single checkpoint file, which diffusers' `from_single_file` reads.
 */
import type { ModelChoice, ModelEntry } from '@picreation/plugin-api'

/** The library's family names this backend runs, and how the user reads them. */
const FAMILIES: Record<string, string> = { sd1: 'SD 1.5', sdxl: 'SDXL' }

/** What the server needs to load a model. */
export interface Source {
  path: string
  architecture: string
}

export interface Found {
  models: ModelChoice[]
  sources: Map<string, Source>
}

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`

export function choicesFrom(entries: ModelEntry[]): Found {
  const found: Found = { models: [], sources: new Map() }
  for (const m of entries) {
    const family = m.architecture && FAMILIES[m.architecture]
    if (m.kind !== 'model' || !family || (m.format !== 'folder' && m.format !== 'safetensors')) continue
    found.models.push({ id: m.path, name: m.card.name, tiers: ['standard'], note: `${family} · ${gib(m.size)}` })
    found.sources.set(m.path, { path: m.path, architecture: m.architecture! })
  }
  return found
}
