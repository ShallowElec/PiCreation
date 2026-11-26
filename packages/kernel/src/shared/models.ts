/** The model library and the download queue as pages see them. */
import type { Choice, DownloadInfo, ModelEntry, ModelFormat } from '@picreation/plugin-api'
import { z } from 'zod'

/** The extensions the library lists, by format; `.sft` is a short safetensors name some tools use. */
export const MODEL_FORMATS: Record<string, Exclude<ModelFormat, 'folder'>> = {
  '.safetensors': 'safetensors',
  '.sft': 'safetensors',
  '.gguf': 'gguf',
  '.ckpt': 'ckpt',
  '.pt': 'ckpt',
  '.pth': 'ckpt',
}

/** The library's entry for a file or folder, which may be listed under another of its copies. */
export const entryFor = (models: ModelEntry[], file: string): ModelEntry | undefined =>
  models.find((m) => m.path === file || m.copies.includes(file))

/** A SHA-256 as A1111 and Civitai write it in a picture's infotext (AutoV2): its first 10 hex digits, lowercase. */
export const autoV2 = (sha256: string): string => sha256.slice(0, 10).toLowerCase()

/**
 * The family a backend's choice is or is made for: what the library worked out for its file, which every backend that
 * uses the file then agrees on, else what the backend says.
 */
export const familyOf = (choice: Choice, models: ModelEntry[]): string | undefined =>
  (choice.file === undefined ? undefined : entryFor(models, choice.file)?.architecture) ?? choice.family

/** Another tool's models folder found on this machine and not used yet. */
export interface FoundFolder {
  path: string
  tool: string
}

/** A folder or file the library lists models from. */
export interface ModelFolder {
  path: string
  /** The app's own folder, where downloaded models go; it cannot be removed. */
  own?: boolean
  /** The tool the folder belongs to, when it is another tool's models folder. */
  tool?: string
  /** How many models it holds; absent until it was first looked through. */
  count?: number
  /** Why it cannot be used now, e.g. it is gone. */
  problem?: string
}

export interface ModelsState {
  models: ModelEntry[]
  folders: ModelFolder[]
  found: FoundFolder[]
  /** Looking through the folders, or working out files' hashes, is under way. */
  busy: boolean
  /** By model id: the newer version the site a model came from has, and its page there. */
  updates?: Record<string, ModelUpdate>
}

/** A newer version of a model on the site it was downloaded from. */
export interface ModelUpdate {
  version: string
  page: string
}

/** How the app reaches the network for downloads. */
export interface NetSettings {
  /** An http(s) proxy for every request the app makes, e.g. `http://127.0.0.1:7890`; empty for none. */
  proxy: string
  /** Bytes per second all downloads share; 0 for no limit. */
  bandwidth: number
  /** How many downloads run at once. */
  parallel: number
  /** `auto` lets mirrors serve where they prove better; `off` keeps every request on the canonical URLs. */
  mirrors: 'auto' | 'off'
  /** By upstream id: `origin`, or the id of the mirror the user chose for it. */
  picks: Record<string, string>
}

/** How one upstream's sources are doing, and which of them a tool the app starts would be sent to now. */
export interface UpstreamStatus {
  id: string
  name: string
  /** `origin` or a mirror's id. */
  current: string
  /** The origin first, then the mirrors that may serve a tool. */
  sources: {
    /** `origin` or a mirror's id. */
    id: string
    name: string
    bytesPerSecond?: number
    measuredAt?: number
    /** Why it is cooling down after a failure, as UI text. */
    down?: string
  }[]
}

export interface DownloadsState {
  downloads: DownloadInfo[]
  net: NetSettings
  upstreams: UpstreamStatus[]
}

/** What a model's card says, as a page edits it and a plugin tells it. */
export const cardSchema = z
  .object({
    name: z.string(),
    cover: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]),
    triggerWords: z.array(z.string()),
    settings: z.record(z.string(), z.union([z.string(), z.number()])),
    licence: z.string(),
    notes: z.string(),
  })
  .partial()
