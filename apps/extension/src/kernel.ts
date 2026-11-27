/**
 * The kernel the extension is paired with: its address and the token a pairing code got, kept in the extension's own
 * storage, and the calls of the `sites` scope, the only ones that token may make. No cookie goes to the kernel: the
 * token is the extension's only credential there, and the site's login stays in the browser.
 */
import type { sitesCalls } from '@picreation/kernel/shared/calls/sites'
import type { ClientCalls } from '@picreation/kernel/shared/rpc'
import { onHosts, type SiteShellRule } from '@picreation/kernel/shared/sites'

export interface Pairing {
  /** The kernel's origin, such as `http://192.168.1.5:47600`. */
  address: string
  token: string
}

/** The kernel no longer takes the token, which was disconnected in the app or has expired: only pairing again helps. */
export class Unpaired extends Error {
  readonly address: string

  constructor(address: string) {
    super('需要重新配对')
    this.name = 'Unpaired'
    this.address = address
  }
}

type SiteCalls = Pick<ClientCalls<typeof sitesCalls>, 'siteRules' | 'siteStep' | 'downloadModel'>

const PAIRING = 'pairing'
const RULES = 'siteRules'
/** The sites change only when a plugin is turned on or off, and the popup starts anew at every click. */
const RULES_TTL_MS = 60 * 60 * 1000

/** The kernel the extension is paired with, or undefined before pairing and once the kernel refused its token. */
export async function pairing(): Promise<Pairing | undefined> {
  return (await chrome.storage.local.get(PAIRING))[PAIRING] as Pairing | undefined
}

/** The origin of the kernel at `address` as the user typed it, `http` when it names no scheme, as the app shows it. */
function kernelOrigin(address: string): string {
  const typed = address.trim()
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname)
    throw new Error('内核地址应当像 http://192.168.1.5:47600 这样')
  return url.origin
}

/** The name the app lists the extension under among the paired devices. */
const deviceName = () => (/\bEdg\//.test(navigator.userAgent) ? 'Edge 扩展' : 'Chrome 扩展')

/** Posts `body` as JSON to the kernel at `origin`; the answer, or an error that says why the kernel refused it. */
async function post(origin: string, path: string, body: unknown, token?: string): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`${origin}${path}`, {
      method: 'POST',
      // A browser that also opens the kernel's page keeps the owner's token for it as a cookie, which must not go along.
      credentials: 'omit',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw new Error(`连不上 ${origin}：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (response.status === 401 && token) throw new Unpaired(origin)
  let answer: unknown
  try {
    answer = await response.json()
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${origin} 回答的不是 PiCreation 内核的消息`, { cause: error })
    throw error
  }
  const why = (answer as { error?: unknown } | null)?.error
  if (!response.ok) throw new Error(typeof why === 'string' ? why : `内核回答 HTTP ${response.status}`)
  return answer
}

/**
 * Pairs with the kernel at `address` by the code its app shows, and keeps the token. Called in the click's handler:
 * the browser asks the user for the kernel's origin only, and only during that click.
 */
export async function pair(address: string, code: string): Promise<Pairing> {
  const origin = kernelOrigin(address)
  // With the permission the browser lets the popup read the kernel's answers. Refused, the kernel's CORS headers for
  // extensions still do, so pairing goes on either way.
  await chrome.permissions.request({ origins: [`${origin}/*`] })
  const { token } = (await post(origin, '/pair', { code: code.trim(), name: deviceName() })) as { token: string }
  const paired = { address: origin, token }
  await chrome.storage.local.remove(RULES)
  await chrome.storage.local.set({ [PAIRING]: paired })
  return paired
}

/** The calls the extension makes on the kernel of `paired`. A refused token is forgotten, so the popup pairs again. */
export function kernel(paired: Pairing): SiteCalls {
  async function call<R>(name: keyof SiteCalls, args: unknown[]): Promise<R> {
    try {
      return (await post(paired.address, `/rpc/${name}`, args, paired.token)) as R
    } catch (error) {
      if (error instanceof Unpaired) await chrome.storage.local.remove([PAIRING, RULES])
      throw error
    }
  }
  return {
    siteRules: () => call('siteRules', []),
    siteStep: (...args) => call('siteStep', args),
    downloadModel: (...args) => call('downloadModel', args),
  }
}

/**
 * The site whose hosts `page` is on, or undefined. The kernel's list is kept for an hour; a page of no site in it asks
 * again, so a site whose plugin was just turned on is found at once.
 */
export async function siteOf(paired: Pairing, page: string): Promise<SiteShellRule | undefined> {
  const kept = (await chrome.storage.local.get(RULES))[RULES] as { address: string; at: number; rules: SiteShellRule[] } | undefined
  const fresh = kept?.address === paired.address && Date.now() - kept.at < RULES_TTL_MS
  const found = fresh ? kept.rules.find((r) => onHosts(page, r.hosts)) : undefined
  if (found) return found
  const rules = await kernel(paired).siteRules()
  await chrome.storage.local.set({ [RULES]: { address: paired.address, at: Date.now(), rules } })
  return rules.find((r) => onHosts(page, r.hosts))
}
