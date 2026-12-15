/**
 * Model sites as shells, pages and the browser extension see them. A shell fetches the requests the kernel names with
 * the site's own session and hands back the answers; the kernel turns them into an offer of files to download.
 */
import type { ImportedSettings, ModelCard, ModelKind, ModelRef } from '@picreation/plugin-api'
import { KernelError } from './rpc'

/** Whether `url` is an https address on one of `hosts` or a subdomain of one. */
export function onHosts(url: string, hosts: readonly string[]): boolean {
  const { protocol, hostname } = URL.parse(url) ?? {}
  return protocol === 'https:' && hosts.some((h) => hostname === h || hostname?.endsWith(`.${h}`))
}

/**
 * Whether `url` is one of the site's download addresses, whose redirect elsewhere leads to the file. One function for
 * the kernel and the shells, so a window lets through the same redirects the rule's own tests check.
 */
export function isDownloadStart(rule: { hosts: readonly string[]; downloads?: readonly string[] }, url: string): boolean {
  return onHosts(url, rule.hosts) && (rule.downloads ?? []).some((pathname) => new URLPattern({ pathname, protocol: 'https' }).test(url))
}

/** The largest answer the kernel or a shell reads, so a site cannot make it hold an unbounded document. */
export const SITE_ANSWER_LIMIT = 8 * 1024 * 1024

const tooLarge = () => new KernelError('refused', '网站返回的模型信息超过 8 MiB，没有读取')

/**
 * A site's answer as JSON, read no further than SITE_ANSWER_LIMIT; null for a body that is not JSON, such as a
 * sign-in page. Read with the stream's reader, not Node's Buffer, since shells and pages read answers too.
 */
export async function readAnswer(response: Response): Promise<unknown> {
  if (Number(response.headers.get('content-length')) > SITE_ANSWER_LIMIT) {
    await response.body?.cancel()
    throw tooLarge()
  }
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength
    if (size > SITE_ANSWER_LIMIT) {
      await reader.cancel()
      throw tooLarge()
    }
    chunks.push(read.value)
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch (error) {
    // Names no model, so the kit gives none for it, as for any answer that is not one.
    if (error instanceof SyntaxError) return null
    throw error
  }
}

/**
 * A site's answer to one request of a page. Only a 404 says the page names no model; any other failure is the site's,
 * thrown as `failure(status)` for the user to see, so the kernel and the shells treat the same answer the same way.
 */
export async function siteAnswer(response: Response, failure: (status: number) => Error): Promise<SiteAnswer> {
  if (response.ok) return { status: response.status, body: await readAnswer(response) }
  await response.body?.cancel()
  if (response.status !== 404) throw failure(response.status)
  return { status: response.status, body: null }
}

/**
 * What a shell needs to keep a site's window on the site and to hand its downloads over, and what a page needs to show
 * the site and where its API token is saved.
 */
export interface SiteShellRule {
  id: string
  name: string
  /** The address of its icon on the kernel (`pluginIconUrl`), when its rule names one. */
  icon?: string
  home: string
  hosts: string[]
  signIn: string[]
  /** URLPattern pathnames on `hosts` whose redirect leads to a file. */
  downloads: string[]
  /**
   * The credential of plugin `plugin` that holds the site's API token, and the site's page that makes one (`help`);
   * absent for a site that signs in only in its window. Names the credential, never its value.
   */
  token?: { plugin: string; credential: string; help?: string }
}

/** A request the shell or extension makes with the site's session, and hands the answer back under `name`. */
export interface SiteRequest {
  name: string
  url: string
}

/** What a site answered: the HTTP status and the JSON body. */
export interface SiteAnswer {
  status: number
  body: unknown
}

export interface SiteFileOffer {
  /** What a download names the file by; the kernel keeps its URL and path. */
  id: string
  name: string
  size?: number
  sha256?: string
  kind?: ModelKind
  /** The library entry's id when the library already has these bytes. */
  have?: string
  /**
   * On a server, what a request of the file carries (`ServerRequest.offered`), by which a page tells its row from the
   * person's requests as they change; and how the person's newest request of it stood when the offer was made, for
   * the browser extension, which hears of no change.
   */
  request?: string
  asked?: 'waiting' | 'declined'
}

/** Files that are one model together, downloaded as one: a diffusers folder, or weights split in parts with their index. */
export interface SiteFileGroup {
  /** What a download names the group by. */
  id: string
  name: string
  /** Its files, as the site names them; configs and parts among them are not offered alone. */
  files: string[]
  /** Bytes of all its files, when the site gives each one's. */
  size?: number
  /** A model folder's identity, which the library gives the folder once downloaded, when the site gives each weight's hash. */
  sha256?: string
}

/** A picture made with the model of an offer, which `reproduceExample` makes again. */
export interface SiteExample {
  /** What `reproduceExample` names it by within its offer. */
  index: number
  /** The picture's address on the site. */
  picture: string
  fields: ImportedSettings
  /** The models it was made with; `have` is the library entry's id when the library has the file by its hash. */
  resources: { name: string; kind: ModelRef['kind']; have?: string }[]
}

/** The model a page shows, as files to pick from. */
export interface SiteOffer {
  id: string
  site: string
  page: string
  card: Partial<ModelCard> & { name: string }
  architecture?: string
  version?: string
  files: SiteFileOffer[]
  groups: SiteFileGroup[]
  /** Pictures the site rates safe that were made with the model, when the rule lists such. */
  examples?: SiteExample[]
}

/**
 * The next step on a page: requests to fetch and answer, the offer, or nothing to offer; or, on a page of a site with
 * no API that describes its models, capture: a download the site itself starts there goes to `captureDownload`.
 */
export type SiteStep<Offer = SiteOffer> = { fetch: SiteRequest[] } | { offer: Offer } | { capture: { page: string } } | { none: true }

/** What `downloadModel` or `captureDownload` did with the files asked for. */
export interface ModelDownloadResult {
  /** The downloads queued. */
  queued: string[]
  /** The library entries that already had the bytes of a file, which took the offer's card and source instead. */
  already: string[]
  /** On a server, the downloads asked of its owner, which start once they approve them (`downloadsApprove`). */
  requested?: string[]
}

/** What a download a member of a server asked for says, which waits for its owner. */
export const REQUESTED = '已请求，等待所有者批准'

/**
 * What came of a `downloadModel`, in the one line every place that sends one shows: the page, the desktop's site
 * window and the browser extension. A request is said first, as nothing was queued for it.
 */
export const downloadSaid = ({ queued, requested = [] }: ModelDownloadResult): string =>
  requested.length ? REQUESTED : queued.length ? '已加入下载队列' : '模型库中已有'
