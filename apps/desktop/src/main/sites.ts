/**
 * What the model sites' own public APIs say of the model on a page: Hugging Face's model API and Civitai's REST API.
 * Each site recognises its model pages by address, names the API address that describes the model, and maps the
 * answer to the files offered and the card the library keeps. The answers are not checked here; the kernel checks
 * what it is handed.
 */
import type { ModelCard, ModelKind } from '@picreation/plugin-api'
import { MODEL_FORMATS } from '@picreation/kernel/shared/models'
import type { SiteId } from '../shared/shell'

export interface SiteFile {
  /** What the user picks it by. */
  name: string
  url: string
  /** Where it goes, relative to the library's folder. */
  file: string
  /** Bytes, when the site says exactly. */
  size?: number
  sha256?: string
}

export interface SiteModel {
  /** The model's page, as the library's source keeps it. */
  page: string
  kind?: ModelKind
  card: Partial<ModelCard> & { name: string }
  files: SiteFile[]
}

export interface Site {
  id: SiteId
  home: string
  /** The hosts its pages, sign-in and downloads are on; their subdomains count too. */
  hosts: string[]
  /** The API address describing the model on `page`; null when it is not a model's page. */
  api(page: URL): string | null
  /** The model, from what the API answered for `page`. */
  model(answer: unknown, page: URL): SiteModel
}

export const isModelFile = (name: string): boolean => !!MODEL_FORMATS[/\.[^./]+$/.exec(name)?.[0].toLowerCase() ?? '']

/** Whether `url` is an https address on one of the site's hosts. */
export function onSite(site: Site, url: string): boolean {
  const { protocol, hostname } = URL.parse(url) ?? {}
  return protocol === 'https:' && site.hosts.some((h) => hostname === h || hostname?.endsWith(`.${h}`))
}

/** Path segments of `page` on `host`, decoded; null on any other host. */
const segments = (page: URL, host: string) =>
  page.protocol === 'https:' && page.hostname === host ? page.pathname.split('/').filter(Boolean).map(decodeURIComponent) : null

const notes = (base: string | string[] | undefined) => (base?.length ? { notes: `基础模型：${[base].flat().join('、')}` } : {})

/** Hugging Face's first path segments that are not an owner's name. */
const HF_RESERVED = new Set([
  'api',
  'blog',
  'collections',
  'datasets',
  'docs',
  'learn',
  'models',
  'organizations',
  'papers',
  'posts',
  'settings',
  'spaces',
  'tasks',
])

interface HfModel {
  id: string
  sha?: string
  cardData?: {
    license?: string
    base_model?: string | string[]
    instance_prompt?: string | null
    widget?: { output?: { url?: string } }[]
  }
  siblings?: { rfilename: string; size?: number; lfs?: { sha256?: string; size?: number } }[]
}

const huggingFace: Site = {
  id: 'huggingface',
  home: 'https://huggingface.co/models?pipeline_tag=text-to-image',
  hosts: ['huggingface.co', 'hf.co'],
  api(page) {
    const [owner, name] = segments(page, 'huggingface.co') ?? []
    if (!owner || !name || HF_RESERVED.has(owner)) return null
    // With blobs, each file comes with its exact size and, for one in LFS, its SHA-256.
    return `https://huggingface.co/api/models/${encodeURIComponent(owner)}/${encodeURIComponent(name)}?blobs=true`
  },
  model(answer) {
    const { id, sha = 'main', cardData = {}, siblings = [] } = answer as HfModel
    // The revision the page shows, by commit, so a resumed download fetches the same bytes.
    const resolve = (path: string) => `https://huggingface.co/${id}/resolve/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`
    const cover = cardData.widget?.find((w) => w.output?.url)?.output?.url
    const words = cardData.instance_prompt?.trim()
    return {
      page: `https://huggingface.co/${id}`,
      card: {
        name: id,
        ...(cover ? { cover: new URL(cover, resolve('')).href } : {}),
        ...(words ? { triggerWords: [words] } : {}),
        ...(cardData.license ? { licence: cardData.license } : {}),
        ...notes(cardData.base_model),
      },
      files: siblings
        .filter((s) => isModelFile(s.rfilename))
        .map((s) => ({
          name: s.rfilename,
          url: resolve(s.rfilename),
          file: `huggingface/${id}/${s.rfilename}`,
          ...((s.lfs?.size ?? s.size) !== undefined ? { size: s.lfs?.size ?? s.size } : {}),
          ...(s.lfs?.sha256 ? { sha256: s.lfs.sha256 } : {}),
        })),
    }
  },
}

/** Civitai's model types as the library's kinds; the others the library works out from the file. */
const CIVITAI_KINDS: Record<string, ModelKind> = {
  Checkpoint: 'model',
  LORA: 'lora',
  LoCon: 'lora',
  DoRA: 'lora',
  TextualInversion: 'embedding',
  VAE: 'vae',
  Controlnet: 'control',
  Upscaler: 'upscaler',
}

interface CivitaiModel {
  id: number
  name: string
  type?: string
  modelVersions: {
    id: number
    name: string
    baseModel?: string
    trainedWords?: string[]
    files: { name: string; downloadUrl: string; hashes?: { SHA256?: string } }[]
    images?: { url: string; type?: string; nsfwLevel?: number }[]
  }[]
}

const civitai: Site = {
  id: 'civitai',
  home: 'https://civitai.com/models',
  // Civitai signs in through these providers, in the same window so the login lands in the site's session.
  hosts: ['civitai.com', 'accounts.google.com', 'github.com', 'discord.com', 'reddit.com'],
  api(page) {
    const [models, id] = segments(page, 'civitai.com') ?? []
    return models === 'models' && id && /^\d+$/.test(id) ? `https://civitai.com/api/v1/models/${id}` : null
  },
  model(answer, page) {
    const model = answer as CivitaiModel
    // The page names a version when the user picked one; else it shows the newest, which the API lists first.
    const wanted = Number(page.searchParams.get('modelVersionId'))
    const version = model.modelVersions.find((v) => v.id === wanted) ?? model.modelVersions[0]
    if (!version) return { page: page.href, card: { name: model.name }, files: [] }
    const kind = CIVITAI_KINDS[model.type ?? '']
    // Only a picture rated safe for work becomes the cover the settings show.
    const cover = version.images?.find((i) => i.type === 'image' && (i.nsfwLevel ?? 1) <= 1)?.url
    const words = (version.trainedWords ?? []).map((w) => w.replace(/[\s,]+$/, '').trim()).filter(Boolean)
    return {
      page: `https://civitai.com/models/${model.id}?modelVersionId=${version.id}`,
      ...(kind ? { kind } : {}),
      card: {
        name: `${model.name} ${version.name}`,
        ...(cover ? { cover } : {}),
        ...(words.length ? { triggerWords: words } : {}),
        ...notes(version.baseModel),
      },
      // Civitai gives sizes in rounded kilobytes, too rough for the queue, which asks the server instead.
      files: version.files
        .filter((f) => isModelFile(f.name))
        .map((f) => ({
          name: f.name,
          url: f.downloadUrl,
          file: `civitai/${model.id}/${f.name}`,
          ...(f.hashes?.SHA256 ? { sha256: f.hashes.SHA256.toLowerCase() } : {}),
        })),
    }
  },
}

export const SITES: Record<SiteId, Site> = { huggingface: huggingFace, civitai }
