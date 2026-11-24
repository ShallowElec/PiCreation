/**
 * The list of model files the plugin can download, and where from. The list ships with the plugin (catalog.json) and
 * is refreshed from the repository at runtime, so new models appear without an app update; of the copy shipped, the
 * copy kept from the last refresh and a freshly fetched one, the newest is used. A file is fetched from Hugging Face,
 * its mirror hf-mirror.com, or ModelScope; it has the same SHA-256 on each, so a download may switch between them.
 */
import type { LibraryKind } from '@picreation/plugin-api'

export const CATALOG_URL = 'https://cdn.jsdelivr.net/gh/ShallowElec/PiCreation@main/plugins/backend-moss/catalog.json'

export interface CatalogFile {
  path: string
  size: number
  sha256: string
}

export interface CatalogItem {
  id: string
  kind: Exclude<LibraryKind, 'engine'>
  name: string
  note?: string
  recommended?: boolean
  /** Support files (configs, tokenizer) other items need, not offered on their own. */
  hidden?: boolean
  /** Items downloaded along with this one: the configs, and a text encoder and VAE unless one of that kind is there. */
  needs?: string[]
  /** The Hugging Face repo and the revision whose files the hashes are of. */
  repo: string
  revision: string
  modelscope?: string
  files: CatalogFile[]
}

export interface Catalog {
  /** When the list was last changed, as an ISO time; the newest copy wins. */
  updated: string
  items: CatalogItem[]
}

const KINDS = new Set(['model', 'text-encoder', 'vae', 'lora', 'control'])
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
/** A path inside the repo: no absolute paths, no `..`, so a catalog cannot write outside the models folder. */
const isRepoPath = (v: unknown): v is string => isText(v) && !/^[\\/]|^[A-Za-z]:|\\/.test(v) && !v.split('/').includes('..')

/** A catalog from parsed JSON, or null when it is not one; items this version cannot read are left out. */
export function readCatalog(json: unknown): Catalog | null {
  const c = json as Partial<Catalog> | null
  if (!c || !isText(c.updated) || Number.isNaN(Date.parse(c.updated)) || !Array.isArray(c.items)) return null
  const items = c.items.filter(
    (i: Partial<CatalogItem>) =>
      isText(i.id) &&
      KINDS.has(i.kind as string) &&
      isText(i.name) &&
      isText(i.repo) &&
      isText(i.revision) &&
      Array.isArray(i.files) &&
      i.files.length > 0 &&
      i.files.every((f) => isRepoPath(f.path) && Number.isSafeInteger(f.size) && f.size >= 0 && /^[a-f0-9]{64}$/.test(f.sha256)),
  )
  return { updated: c.updated, items }
}

/** The newest of the copies there are. */
export function newest(...copies: (Catalog | null)[]): Catalog | null {
  return copies.reduce<Catalog | null>((best, c) => (c && (!best || Date.parse(c.updated) > Date.parse(best.updated)) ? c : best), null)
}

export type Source = 'huggingface' | 'hf-mirror' | 'modelscope'
const SOURCES: Source[] = ['huggingface', 'hf-mirror', 'modelscope']

/** Where `file` of `item` is fetched from on `source`; null when the item is not on it. */
export function urlOf(item: CatalogItem, file: CatalogFile, source: Source): string | null {
  const path = file.path.split('/').map(encodeURIComponent).join('/')
  if (source === 'modelscope') return item.modelscope ? `https://www.modelscope.cn/models/${item.modelscope}/resolve/master/${path}` : null
  const host = source === 'huggingface' ? 'huggingface.co' : 'hf-mirror.com'
  return `https://${host}/${item.repo}/resolve/${item.revision}/${path}`
}

const PROBES: Record<Source, string> = {
  huggingface: 'https://huggingface.co/api/models/Comfy-Org/MOSS-Image',
  'hf-mirror': 'https://hf-mirror.com/api/models/Comfy-Org/MOSS-Image',
  modelscope: 'https://www.modelscope.cn/api/v1/models/Comfy-Org/MOSS-Image',
}

/** The sources that answer, fastest first; all of them in the usual order when none answers, so a download still tries. */
export async function probeSources(): Promise<Source[]> {
  const timed = await Promise.all(
    SOURCES.map(async (source) => {
      const start = Date.now()
      const ok = await fetch(PROBES[source], { signal: AbortSignal.timeout(4000) })
        .then(async (r) => (await r.body?.cancel(), r.ok))
        .catch(() => false)
      return { source, ok, ms: Date.now() - start }
    }),
  )
  const reachable = timed.filter((t) => t.ok).sort((a, b) => a.ms - b.ms)
  return reachable.length ? reachable.map((t) => t.source) : SOURCES
}
