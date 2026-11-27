/**
 * Handing the user's login on a site to the kernel, which the user decides site by site, for the kernel's address the
 * question names. The kernel may run on another machine, so the cookies leave the browser only after the user said 交给 for that site, and only the cookies of the
 * site's own hosts: never those of the hosts it signs in through, nor any other site's. The extension holds the
 * `cookies` permission and the site's hosts only while a decision to give is remembered, or for the one download the
 * user agreed to.
 */
import type { SiteShellRule } from '@picreation/kernel/shared/sites'

export type Site = Pick<SiteShellRule, 'id' | 'name' | 'hosts'>

/**
 * What the user said about handing over the login on a site to the kernel at `kernel`, the address the question named,
 * kept until taken back on the options page.
 */
export interface Decision {
  site: string
  name: string
  hosts: string[]
  kernel: string
  give: boolean
}

const DECISIONS = 'loginDecisions'

/** The site's hosts and their subdomains, https only, as the site's own cookies are set for them. */
const origins = (hosts: readonly string[]) => hosts.map((h) => `https://*.${h}/*`)

/** The decisions remembered, by site id. */
export async function decisions(): Promise<Record<string, Decision>> {
  return ((await chrome.storage.local.get(DECISIONS))[DECISIONS] ?? {}) as Record<string, Decision>
}

/**
 * The decision remembered for `site` and the kernel at `kernel`. One made for another kernel counts as none, as the
 * user agreed to hand the login to the address the question named, not to whichever kernel the extension pairs with
 * later. A decision to give whose permission the user took away in the browser's own settings counts as none too, so
 * the question comes again rather than a download going without the login it was meant to.
 */
export async function remembered(site: Site, kernel: string): Promise<Decision | undefined> {
  const decision = (await decisions())[site.id]
  if (decision?.kernel !== kernel) return undefined
  if (!decision.give) return decision
  return (await chrome.permissions.contains({ permissions: ['cookies'], origins: origins(decision.hosts) })) ? decision : undefined
}

export async function remember(site: Site, kernel: string, give: boolean): Promise<void> {
  const kept = await decisions()
  const decision: Decision = { site: site.id, name: site.name, hosts: site.hosts, kernel, give }
  await chrome.storage.local.set({ [DECISIONS]: { ...kept, [site.id]: decision } })
}

/**
 * What reading the login on `site` takes from the browser, along with `more` permissions, such as watching downloads.
 * Called in the click's handler before any await: the browser asks only during the click.
 */
export function askForLogin(site: Site, more: string[] = []): Promise<boolean> {
  return chrome.permissions.request({ permissions: [...more, 'cookies'], origins: origins(site.hosts) })
}

/**
 * The user's session on the site as one Cookie header, undefined when there is none: the cookies the browser would send
 * to each of the site's own hosts, which may share a parent domain's cookies, taken once each.
 */
export async function loginOn(site: Site): Promise<string | undefined> {
  const found = (await Promise.all(site.hosts.map((h) => chrome.cookies.getAll({ url: `https://${h}/` })))).flat()
  const once = new Map(found.map((c) => [`${c.domain}\n${c.path}\n${c.name}`, c]))
  return once.size ? [...once.values()].map((c) => `${c.name}=${c.value}`).join('; ') : undefined
}

/**
 * Gives back the browser's access to the cookies of `hosts`, and the `cookies` permission once no site's decision to
 * give is left, so the extension keeps no more than what the user's remembered choices need.
 */
export async function release(hosts: readonly string[]): Promise<void> {
  await chrome.permissions.remove({ origins: origins(hosts) })
  if (!Object.values(await decisions()).some((d) => d.give)) await chrome.permissions.remove({ permissions: ['cookies'] })
}

/** Forgets the decision on the site `id` and gives back the access to its cookies. */
export async function revoke(id: string): Promise<void> {
  const { [id]: decision, ...rest } = await decisions()
  if (!decision) return
  await chrome.storage.local.set({ [DECISIONS]: rest })
  await release(decision.hosts)
}
