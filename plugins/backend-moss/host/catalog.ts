/**
 * The list of model files the plugin can download, and where from. The list ships with the plugin (catalog.json) and
 * is refreshed from the repository at runtime, so new models appear without an app update; of the copy shipped, the
 * copy kept from the last refresh and a freshly fetched one, the newest is used. A file's canonical copies are on
 * Hugging Face and, when the item names one, ModelScope; the kernel adds the mirrors it knows. Every copy has the same
 * SHA-256, so a download may switch between them.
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
  kind: Exclude<LibraryKind, 'engine' | 'node'>
  name: string
  note?: string
  recommended?: boolean
  /** A model's licence as its page names it, and whether that allows commercial use. */
  licence?: { name: string; commercial: boolean }
  /** Support files (configs, tokenizer) other items need, not offered on their own. */
  hidden?: boolean
  /** Items downloaded along with this one: the configs, and a text encoder and VAE unless one of that kind is there. */
  needs?: string[]
  /** The Hugging Face repo and the revision whose files the hashes are of. */
  repo: string
  revision: string
  /** The same files on ModelScope, whose repo names and revisions are its own, so no rule can derive them from `repo`. */
  modelscope?: { repo: string; revision: string }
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
      (i.modelscope === undefined || (isText(i.modelscope?.repo) && isText(i.modelscope.revision))) &&
      (i.licence === undefined || (isText(i.licence?.name) && typeof i.licence.commercial === 'boolean')) &&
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

/** The canonical URLs of `file` of `item`: Hugging Face's, then ModelScope's when the item names its copy there. */
export function urlsOf(item: CatalogItem, file: CatalogFile): string[] {
  const path = file.path.split('/').map(encodeURIComponent).join('/')
  const urls = [`https://huggingface.co/${item.repo}/resolve/${item.revision}/${path}`]
  const ms = item.modelscope
  if (ms) urls.push(`https://www.modelscope.cn/models/${ms.repo}/resolve/${ms.revision}/${path}`)
  return urls
}
