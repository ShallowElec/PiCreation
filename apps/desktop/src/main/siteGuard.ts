/**
 * What a model site's window may do, decided from the rule the kernel gives the shell alone: where it may go, which
 * redirect may leave the site, which download it hands over, from an offer or a capture page, which cookies go with
 * one, and which answer of the site fails a lookup. No Electron here, so each decision is tested on its own.
 */
import { MODEL_FORMATS } from '@picreation/kernel/shared/models'
import { isDownloadStart, onHosts, siteAnswer, type SiteAnswer, type SiteOffer, type SiteShellRule } from '@picreation/kernel/shared/sites'

type Rule = Pick<SiteShellRule, 'hosts' | 'signIn' | 'downloads'>

/** Whether the window may show `url`: an https address on the site's hosts or those it signs in through. */
export const mayNavigate = (rule: Rule, url: string): boolean => onHosts(url, [...rule.hosts, ...rule.signIn])

/**
 * Whether a redirect to `url` stays in the window. Off the site only when the navigation `started` on one of the
 * site's download addresses: that redirect leads to where the file is stored, and will-download decides what to take.
 */
export const mayRedirect = (rule: Rule, url: string, started: string): boolean => mayNavigate(rule, url) || isDownloadStart(rule, started)

/**
 * The id of the offer's file that a download named `filename` is, by the last segment of its name; undefined when none
 * or more than one has that name, since the download could then be another file than the one handed over.
 */
export function listedFile(offer: Pick<SiteOffer, 'files'> | undefined, filename: string): string | undefined {
  const [listed, ...others] = offer?.files.filter((f) => f.name.split('/').pop() === filename) ?? []
  return listed && !others.length ? listed.id : undefined
}

/**
 * The address a download the site started on a capture page is handed over from: the first of its URL chain, when that
 * is one of the site's download paths and the site names a model file. Undefined for any other download, such as a
 * picture, or a file whose link leads straight to where it is stored, which is saved where the user says.
 */
export function capturedDownload(rule: Rule, chain: readonly string[], filename: string): string | undefined {
  const [first] = chain
  const extension = /\.[^./\\]+$/.exec(filename)?.[0].toLowerCase() ?? ''
  return first !== undefined && isDownloadStart(rule, first) && Object.hasOwn(MODEL_FORMATS, extension) ? first : undefined
}

/**
 * The Cookie header of the session's cookies set for the site's own hosts or their subdomains, undefined when there
 * are none. A sign-in provider's cookies never leave the session, nor does any other site's.
 */
export function cookieHeader(
  rule: Pick<SiteShellRule, 'hosts'>,
  cookies: readonly { name: string; value: string; domain?: string }[],
): string | undefined {
  const own = cookies.filter(({ domain = '' }) => {
    const host = domain.replace(/^\./, '')
    return rule.hosts.some((h) => host === h || host.endsWith(`.${h}`))
  })
  return own.length ? own.map((c) => `${c.name}=${c.value}`).join('; ') : undefined
}

/**
 * The answer of the site to `url` as the window's lookup takes it: a failure other than a 404 fails the lookup, naming
 * the host and, for a refusal, that signing in on the site may let it in, since the window's session is the login.
 */
export const windowAnswer = (response: Response, url: string): Promise<SiteAnswer> =>
  siteAnswer(response, (status) => {
    const { host } = new URL(url)
    return new Error(status === 401 || status === 403 ? `${host} 拒绝访问，可能需要先登录` : `${host} 出错（状态码 ${status}）`)
  })
