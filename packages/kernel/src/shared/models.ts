/** The model library and the download queue as pages see them. */
import type { DownloadInfo, DownloadRequest, ModelEntry, ModelFormat } from '@picreation/plugin-api'

/** The extensions the library lists, by format; `.sft` is a short safetensors name some tools use. */
export const MODEL_FORMATS: Record<string, Exclude<ModelFormat, 'folder'>> = {
  '.safetensors': 'safetensors',
  '.sft': 'safetensors',
  '.gguf': 'gguf',
  '.ckpt': 'ckpt',
  '.pt': 'ckpt',
  '.pth': 'ckpt',
}

/**
 * The model sites' own hosts, by the desktop app's site id; a subdomain of one counts too. A download handed to
 * `downloadModel` must start on one of them, since that call lets a page fetch into the library's folder.
 */
export const MODEL_SITE_HOSTS = { huggingface: ['huggingface.co', 'hf.co'], civitai: ['civitai.com'] } as const

/** Whether `url` is an https address on one of `hosts` or a subdomain of one. */
export function onHosts(url: string, hosts: readonly string[]): boolean {
  const { protocol, hostname } = URL.parse(url) ?? {}
  return protocol === 'https:' && hosts.some((h) => hostname === h || hostname?.endsWith(`.${h}`))
}

/** A model file to download into the library, with what is known of it, as the desktop app's model sites hand it over. */
export type ModelDownload = Omit<DownloadRequest, 'into' | 'priority'>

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
}

/** How the app reaches the network for downloads. */
export interface NetSettings {
  /** An http(s) proxy for every request the app makes, e.g. `http://127.0.0.1:7890`; empty for none. */
  proxy: string
  /** Bytes per second all downloads share; 0 for no limit. */
  bandwidth: number
  /** How many downloads run at once. */
  parallel: number
}

export interface DownloadsState {
  downloads: DownloadInfo[]
  net: NetSettings
}
