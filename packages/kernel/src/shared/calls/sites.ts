/** Calls on the model sites the plugins turned on describe: their pages, what a page offers, and downloading it. */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'
import type { ModelDownloadResult, SiteShellRule, SiteStep } from '../sites'

/** A site's answers by request name, as the shell or extension fetched them with the site's session. */
const answersSchema = z.record(z.string(), z.strictObject({ status: z.int(), body: z.unknown() }))

export const sitesCalls = {
  /** The sites of the plugins turned on, as a shell needs them to keep a site's window on the site. */
  siteRules: call('view').returns<SiteShellRule[]>(),
  /**
   * The next step on the page `url` of the site `site`, from the answers so far (none at first): requests to fetch with
   * the site's session, the offer once all are answered, or none. With the site's token saved, the kernel fetches the
   * requests itself and answers with the offer. `manage`, as the two calls below: the kernel fetches with the token
   * the owner saved for the site, and `downloadModel` fills the download queue and the library.
   */
  siteStep: call('manage', z.string(), z.string(), answersSchema).returns<SiteStep>(),
  /** What the page `url` offers, the kernel fetching the site's API itself, as for a pasted link. */
  siteOffer: call('manage', z.string()).returns<SiteStep>(),
  /**
   * Downloads files of an offer into the library, by their ids, or one of its groups whole: never an address or a path
   * a caller names. `cookie` is the site's session cookies, sent only to the site when no token is saved for it.
   */
  downloadModel: call(
    'manage',
    z
      .strictObject({
        offer: z.string(),
        files: z.array(z.string()).min(1).optional(),
        group: z.string().optional(),
        cookie: z
          .string()
          .regex(/^[^\r\n\0]+$/, 'a cookie header is one line')
          .optional(),
      })
      .refine((r) => (r.files === undefined) !== (r.group === undefined), 'name either files or a group'),
  ).returns<ModelDownloadResult>(),
} satisfies CallTable
