/**
 * Model sites as shells, pages and the browser extension see them. A shell fetches the requests the kernel names with
 * the site's own session and hands back the answers; the kernel turns them into an offer of files to download.
 */
import type { ModelCard, ModelKind } from '@picreation/plugin-api'

/** Whether `url` is an https address on one of `hosts` or a subdomain of one. */
export function onHosts(url: string, hosts: readonly string[]): boolean {
  const { protocol, hostname } = URL.parse(url) ?? {}
  return protocol === 'https:' && hosts.some((h) => hostname === h || hostname?.endsWith(`.${h}`))
}

/** The largest answer the kernel reads, so a site cannot make it hold an unbounded document. */
export const SITE_ANSWER_LIMIT = 8 * 1024 * 1024

/** What a shell needs to keep a site's window on the site and to hand its downloads over. */
export interface SiteShellRule {
  id: string
  name: string
  home: string
  hosts: string[]
  signIn: string[]
  /** URLPattern pathnames on `hosts` whose redirect leads to a file. */
  downloads: string[]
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
}

/** The next step on a page: requests to fetch and answer, the offer, or nothing to offer. */
export type SiteStep<Offer extends SiteOffer = SiteOffer> = { fetch: SiteRequest[] } | { offer: Offer } | { none: true }

/** What `downloadModel` did with the files asked for. */
export interface ModelDownloadResult {
  /** The downloads queued. */
  queued: string[]
  /** The library entries that already had the bytes of a file, which took the offer's card and source instead. */
  already: string[]
}
