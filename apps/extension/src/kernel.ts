/**
 * The kernel the extension is paired with: its address and the token a pairing code got, kept in the extension's own
 * storage, and the calls of the `sites` scope, the only ones that token may make. The token is the extension's only
 * credential there; a site's login goes along with a download only as the user agreed for that site (`consent.ts`).
 */
import type { feedbackCalls } from '@picreation/kernel/shared/calls/feedback'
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

export class LookupFailure extends Error {}

type SiteCalls = Pick<ClientCalls<typeof sitesCalls>, 'siteRules' | 'siteStep' | 'downloadModel' | 'captureDownload'> &
  ClientCalls<typeof feedbackCalls>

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
    throw new Error('地址格式应为 http://192.168.1.5:47600')
  return url.origin
}

export const UNREACHABLE = '确认 PiCreation 已打开；地址有变时按「连接浏览器扩展」里的新地址重新配对'

/** The name the app lists the extension under among the paired devices. */
const deviceName = () =>
  /\bFirefox\//.test(navigator.userAgent) ? 'Firefox 扩展' : /\bEdg\//.test(navigator.userAgent) ? 'Edge 扩展' : 'Chrome 扩展'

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
    // The app's kernel keeps its port across launches, so the usual reasons are that it is closed or that its port was
    // taken at this launch and it listens on the next free one.
    const why = error instanceof Error ? error.message : String(error)
    throw new LookupFailure(`连不上 ${origin}（${why}）。${UNREACHABLE}`, { cause: error })
  }
  if (response.status === 401 && token) throw new Unpaired(origin)
  let answer: unknown
  try {
    answer = await response.json()
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${origin} 不是 PiCreation`, { cause: error })
    throw error
  }
  const why = (answer as { error?: unknown } | null)?.error
  if (response.status >= 500) throw new LookupFailure(typeof why === 'string' ? why : `PiCreation 出错（状态码 ${response.status}）`)
  if (!response.ok) throw new Error(typeof why === 'string' ? why : `PiCreation 出错（状态码 ${response.status}）`)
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
    feedback: (command) => call('feedback', [command]),
    siteRules: () => call('siteRules', []),
    siteStep: (...args) => call('siteStep', args),
    downloadModel: (...args) => call('downloadModel', args),
    captureDownload: (...args) => call('captureDownload', args),
  }
}

/** The sites of the kernel of `paired` as kept, unless older than an hour or kept for another kernel. */
async function keptRules(paired: Pairing): Promise<SiteShellRule[] | undefined> {
  const kept = (await chrome.storage.local.get(RULES))[RULES] as { address: string; at: number; rules: SiteShellRule[] } | undefined
  return kept?.address === paired.address && Date.now() - kept.at < RULES_TTL_MS ? kept.rules : undefined
}

async function askRules(paired: Pairing): Promise<SiteShellRule[]> {
  const rules = await kernel(paired).siteRules()
  await chrome.storage.local.set({ [RULES]: { address: paired.address, at: Date.now(), rules } })
  return rules
}

/** The sites of the kernel of `paired`, asked for at most once an hour, as for every download the browser starts. */
export async function siteRules(paired: Pairing): Promise<SiteShellRule[]> {
  return (await keptRules(paired)) ?? askRules(paired)
}

/**
 * The site whose hosts `page` is on, or undefined. A page of no site in the kept list asks again, so a site whose
 * plugin was just turned on is found at once.
 */
export async function siteOf(paired: Pairing, page: string): Promise<SiteShellRule | undefined> {
  const found = (await keptRules(paired))?.find((r) => onHosts(page, r.hosts))
  return found ?? (await askRules(paired)).find((r) => onHosts(page, r.hosts))
}
