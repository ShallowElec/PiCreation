/**
 * The models sd-server can run, among the app's model library, and the options that start it with each one's files.
 * A whole checkpoint of SD 1.5, SDXL or SD 3 is one file. A Flux or Wan file holds the diffusion model alone and runs
 * with its text encoders and VAE beside it, which the library has as files of their own: they are picked by kind and
 * by the family the library worked out, or by file name where it cannot tell (CLIP-L from CLIP-G, T5-XXL from UMT5,
 * and GGUF files, which it does not open). A model whose parts are not all there is still listed, saying which are
 * missing, so the user sees what to fetch. A GGUF file of no family the library knows runs as a whole checkpoint, as
 * sd.cpp's own conversions are, named as the user named it.
 */
import { basename } from 'node:path'
import type { Capability, Limits, ModelChoice, ModelEntry, ModelKind } from '@picreation/plugin-api'

/** A file a family's diffusion model runs with, and the sd-server option that loads it. */
interface Part {
  name: string
  option: string
  kind: ModelKind
  is(m: ModelEntry): boolean
}

const named = (m: ModelEntry, pattern: RegExp) => pattern.test(basename(m.path)) || pattern.test(m.card.name)

const CLIP_L: Part = {
  name: 'CLIP-L',
  option: '--clip_l',
  kind: 'text-encoder',
  is: (m) => (m.architecture === 'clip' || named(m, /clip/i)) && !named(m, /clip[-_ ]?g(?![a-z])|vision/i),
}
const T5XXL: Part = {
  name: 'T5-XXL',
  option: '--t5xxl',
  kind: 'text-encoder',
  is: (m) => (m.architecture === 't5' || named(m, /t5/i)) && !named(m, /umt5/i),
}
/** Wan's text encoder, which sd-server loads through the T5 option. */
const UMT5: Part = { name: 'UMT5-XXL', option: '--t5xxl', kind: 'text-encoder', is: (m) => named(m, /umt5/i) }
const FLUX_VAE: Part = { name: 'Flux VAE', option: '--vae', kind: 'vae', is: (m) => m.architecture === 'flux' || named(m, /flux|^ae\./i) }
/** Every Wan model but Wan 2.2 TI2V 5B decodes with the Wan 2.1 VAE; that one's own is told apart by its name. */
const WAN_VAE: Part = {
  name: 'Wan 2.1 VAE',
  option: '--vae',
  kind: 'vae',
  is: (m) => (m.architecture === 'wan' || named(m, /wan/i)) && !named(m, /2[._]?2/),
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

/** The library's families of the models this backend runs. */
const FAMILIES: Record<string, Family> = {
  sd1: { name: 'SD 1.5', kind: 'image', option: '--model', parts: [], grid: 8 },
  sdxl: { name: 'SDXL', kind: 'image', option: '--model', parts: [], grid: 8 },
  sd3: { name: 'SD 3', kind: 'image', option: '--model', parts: [], grid: 16 },
  flux: { name: 'Flux', kind: 'image', option: '--diffusion-model', parts: [CLIP_L, T5XXL, FLUX_VAE], grid: 16, distilled: true },
  wan: {
    name: 'Wan 2.1',
    kind: 'video',
    option: '--diffusion-model',
    parts: [UMT5, WAN_VAE],
    grid: 16,
    capabilities: ['text-to-video'],
    limits: WAN,
  },
}

const UNKNOWN_GGUF: Family = { name: 'GGUF', kind: 'image', option: '--model', parts: [], grid: 8 }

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
  /** The parts the library lacks, by name; empty when it can run. */
  missing: string[]
}

export interface Found {
  models: ModelChoice[]
  /** By choice id. */
  runs: Map<string, Model>
}

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`

/** The family `m` runs as, when it is a model this backend runs. */
function familyOf(m: ModelEntry): Family | null {
  if (m.format !== 'safetensors' && m.format !== 'gguf') return null
  const family = m.architecture ? FAMILIES[m.architecture] : undefined
  if (family) return (family.kind === 'video' ? m.kind === 'video' : m.kind === 'model') ? family : null
  return !m.architecture && m.kind === 'model' && m.format === 'gguf' ? UNKNOWN_GGUF : null
}

export function choicesFrom(entries: ModelEntry[]): Found {
  const found: Found = { models: [], runs: new Map() }
  for (const m of entries) {
    const family = familyOf(m)
    if (!family) continue
    const args = [family.option, m.path]
    const missing: string[] = []
    let bytes = m.size
    for (const part of family.parts) {
      const file = entries.find((e) => e.kind === part.kind && e.format !== 'folder' && part.is(e))
      if (!file) missing.push(part.name)
      else {
        args.push(part.option, file.path)
        bytes += file.size
      }
    }
    const note = [family.name, gib(m.size), ...(missing.length ? [`缺少 ${missing.join('、')}`] : [])].join(' · ')
    const { capabilities, limits } = family
    found.models.push({
      id: m.path,
      name: m.card.name,
      tiers: ['standard'],
      note,
      file: m.path,
      ...(m.architecture ? { family: m.architecture } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(limits ? { limits } : {}),
    })
    found.runs.set(m.path, { name: m.card.name, kind: family.kind, args, bytes, grid: family.grid, distilled: !!family.distilled, missing })
  }
  return found
}
