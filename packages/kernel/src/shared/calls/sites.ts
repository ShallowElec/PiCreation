/** Calls on the model sites the plugins turned on describe: their pages, what a page offers, and downloading it. */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'
import type { ModelDownloadResult, SiteOffer, SiteShellRule, SiteStep } from '../sites'

/** A site's answers by request name, as the shell or extension fetched them with the site's session. */
const answersSchema = z.record(z.string(), z.strictObject({ status: z.int(), body: z.unknown() }))
/** A site's session cookies as one Cookie header. */
const cookieSchema = z
  .string()
  .regex(/^[^\r\n\0]+$/, 'a cookie header is one line')
  .optional()

export const sitesCalls = {
  /** The sites of the plugins turned on, as a shell needs them to keep a site's window on the site. */
  siteRules: call(['view', 'sites']).returns<SiteShellRule[]>(),
  /**
   * The next step on the page `url` of the site `site`, from the answers so far (none at first): requests to fetch with
   * the site's session, the offer once all are answered, or none. With the site's token saved, the kernel fetches the
   * requests itself and answers with the offer. `admin`, as the two calls below: the kernel fetches with the token
   * the owner saved for the site, and `downloadModel` fills the download queue and the library. Or `sites`, as for
   * `siteRules`, `siteOffer`, `downloadModel` and `captureDownload`: the browser extension's token holds that scope
   * only, and these five, which send a site's model page to the library, are all it may call. On a kernel that runs on
   * a server's worker, `own` may too, as for `downloadModel`: a person finds a model there to ask for, with their own
   * login of the site; elsewhere the handler requires `admin` or `sites`.
   */
  siteStep: call(['admin', 'own', 'sites'], z.string(), z.string(), answersSchema).returns<SiteStep>(),
  /** What the page `url` offers, the kernel fetching the site's API itself, as for a pasted link; who may, as for `siteStep`. */
  siteOffer: call(['admin', 'own', 'sites'], z.string()).returns<SiteStep>(),
  /**
   * Downloads files of an offer into the library, by their ids, or one of its groups whole: never an address or a path
   * a caller names. `cookie` is the site's session cookies, sent only to the site when no token is saved for it. On a
   * kernel that runs on a server's worker, `own` may too: the files go to the worker's library, a person's as a request
   * its owner approves (`requested`); elsewhere the handler requires `admin` or `sites`.
   */
  downloadModel: call(
    ['admin', 'own', 'sites'],
    z
      .strictObject({
        offer: z.string(),
        files: z.array(z.string()).min(1).optional(),
        group: z.string().optional(),
        cookie: cookieSchema,
      })
      .refine((r) => (r.files === undefined) !== (r.group === undefined), 'name either files or a group'),
  ).returns<ModelDownloadResult>(),
  /**
   * Downloads the library's file `id` again from where the app downloaded it, over the one there, as for one that is no
   * longer whole; refused for a file whose address the library does not know (`againFrom`).
   */
  downloadModelAgain: call('admin', z.string()).returns(),
  /**
   * Downloads into the library the file the site `site` itself started downloading from `url` on its capture page
   * `page`, which the site names `filename`: only from one of the site's download paths, only a model file, into the
   * page's model's folder under the site's, and never over a file already there. `cookie` as for `downloadModel`.
   */
  captureDownload: call(
    ['admin', 'sites'],
    z.strictObject({ site: z.string(), page: z.string(), url: z.string(), filename: z.string(), cookie: cookieSchema }),
  ).returns<ModelDownloadResult>(),
  /**
   * The offer of the model a file with these hashes is, as the first site that knows it describes it; null when none
   * does. For a model a recipe names that the library does not have. Only this call and `identifyModel` send a hash.
   * `own` on a kernel that runs on a server's worker, where a person asks for the download; `admin` elsewhere.
   */
  lookupModel: call(
    ['admin', 'own'],
    z
      .strictObject({
        sha256: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .optional(),
        autov2: z
          .string()
          .regex(/^[0-9a-fA-F]{10}$/)
          .optional(),
      })
      .refine((h) => h.sha256 !== undefined || h.autov2 !== undefined, 'name a SHA-256 or an AutoV2 hash'),
  ).returns<SiteOffer | null>(),
  /**
   * Adds a picture whose recipe is example `index` of offer `offer`, as one step that undo takes back, and queues the
   * models it was made with that the library lacks, from their sites; answers the picture's id and the downloads queued.
   * `cookie` is the site window's session cookies, sent as for `downloadModel` and only with a model from the example's
   * own site. `admin`, as it fills the download queue, and `edit` too, as it changes the project.
   */
  reproduceExample: call('admin', z.string(), z.int().nonnegative(), cookieSchema).returns<{ node: string; queued: string[] }>(),
  /** `lookupModel` for the library's model `id`, by its hash. */
  identifyModel: call('admin', z.string()).returns<SiteOffer | null>(),
  /**
   * Records that the library's model `id` is the model of offer `offer`, as the user confirmed what `identifyModel`
   * found: the offer's card merged into the model's, and its site, page, version and what the site names it by, so it is
   * checked for newer versions as a model downloaded from there is. Refused, changing nothing, once the offer expired.
   */
  adoptSiteSource: call('admin', z.string(), z.string()).returns(),
  /** Asks the sites the library's models came from for newer versions; what they have shows in `ModelsState.updates`. */
  checkModelUpdates: call('admin').returns(),
  /**
   * Signs the kernel out of the site `site`: removes the API token saved for it, and only that credential of its plugin.
   * A shell clears the site window's own session itself (`clearSiteSession`).
   */
  clearSiteLogin: call('own', z.string()).returns(),
} satisfies CallTable
