/**
 * What a model site's window may do, decided from the rule the kernel gives the shell alone: where it may go, which
 * redirect may leave the site, which download it hands over, and which cookies go with one. No Electron here, so each
 * decision is tested on its own.
 */
import { isDownloadStart, onHosts, type SiteOffer, type SiteShellRule } from '@picreation/kernel/shared/sites'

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
