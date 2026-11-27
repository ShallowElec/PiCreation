/**
 * A site's code hook: what a site rule with `hook: true` (contributions/sites.ts) lets the plugin's host code do when
 * the rule's mapping cannot say how a page's answers make an offer. The kernel's site kit checks what a hook returns
 * exactly as it checks what a rule maps, so a hook cannot offer a file the rule could not.
 */
import type { ModelCard, ModelKind } from './models'
import type { Json } from './provider'

/** A file of an offer before the kit checks it; one that fails a check is left out of the offer. */
export interface SiteFileDraft {
  /** What the user picks the file by. */
  name: string
  /** Where it is downloaded from: https on the site's hosts. */
  url: string
  /** Where it goes inside the site's folder of the library, which the kernel puts before it: relative, with no `..`. */
  path: string
  /** Exact bytes. */
  size?: number
  sha256?: string
  kind?: ModelKind
  /** Added to the offer's `ref` for this file. */
  ref?: Record<string, string>
}

/** What a page offers before the kit checks it, as a rule's `offer` describes it with the templates filled in. */
export interface SiteOfferDraft {
  /** The model's page on the site; the page that was matched when absent. */
  page?: string
  version?: string
  ref?: Record<string, string>
  card: Pick<ModelCard, 'name' | 'cover' | 'triggerWords' | 'licence' | 'notes'>
  architecture?: string
  files: SiteFileDraft[]
  /** Files that are one model together, offered as one besides; see the rule's `offer.groups`. */
  groups?: ('diffusers' | 'shards')[]
}

/** The page of the site the answers are for. */
export interface SitePageMatch {
  /** The rule's id of the page. */
  id: string
  url: string
  /** The groups the page's pattern captured, decoded. */
  params: Record<string, string>
}

export interface SiteHook {
  /**
   * The offer of a page, once every request of it is answered: `answers` holds each request's JSON by its name, and
   * `draft` is what the rule's `offer` maps them to, or null when the page has no `offer` or the answers name no
   * model. Null offers nothing. The kernel waits 10 s for it, then offers nothing. It never gets the site's cookies
   * or token.
   */
  offer(
    answers: Record<string, Json>,
    page: SitePageMatch,
    draft: SiteOfferDraft | null,
  ): SiteOfferDraft | null | Promise<SiteOfferDraft | null>
}
