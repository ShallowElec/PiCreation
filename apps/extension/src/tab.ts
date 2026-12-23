/**
 * What the page in the active tab offers. The kernel names the site's API requests that describe the model there
 * (`siteStep`); each runs inside the tab, so it goes with the user's session on the site as the page's own requests do,
 * Cloudflare's clearance and the login among them, and the extension never reads a cookie. The answers go back to the
 * kernel until it answers with the offer.
 */
import { onHosts, SITE_ANSWER_LIMIT, siteAnswer, type SiteAnswer, type SiteShellRule, type SiteStep } from '@picreation/kernel/shared/sites'
import { statusProblem } from '@picreation/kernel/shared/http'
import type { Pairing } from './kernel'
import { kernel, LookupFailure } from './kernel'

/** The rounds of requests a page may take, as many as a site rule may ask for, so a rule cannot keep the popup busy. */
const ROUNDS = 4

type TabRead = { status: number; text: string | null } | { error: string }

/**
 * Fetches `url` in the tab and reads the body up to just past `limit` bytes, so a site cannot make the tab hold an
 * unbounded answer and one too large is still seen as such. The browser sends this function to the tab as source, so it
 * uses nothing from outside it; it runs in the extension's isolated world, where the page's scripts cannot replace
 * `fetch`. It does not throw: what went wrong comes back as `error`, since a thrown error may not reach the popup.
 */
async function fetchInTab(url: string, limit: number): Promise<TabRead> {
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' } })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      return { status: response.status, text: null }
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      chunks.push(read.value)
      size += read.value.byteLength
      if (size > limit) {
        await reader.cancel()
        break
      }
    }
    return { status: response.status, text: await new Blob(chunks as BlobPart[]).text() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The answer of the site to `url`, read in tab `tabId` and judged as the kernel and the desktop's site window judge one:
 * only a 404 means no model, any other failure is an error that names the host, and one over the limit is refused.
 */
async function answerInTab(tabId: number, rule: SiteShellRule, url: string): Promise<SiteAnswer> {
  const host = URL.parse(url)?.host ?? url
  // The kernel names only the site's own addresses; checked again here, since the user's login goes with the request.
  if (!onHosts(url, rule.hosts)) throw new Error(`${host} 不是 ${rule.name} 的地址`)
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: fetchInTab, args: [url, SITE_ANSWER_LIMIT] })
  const read = injection?.result
  if (!read) throw new LookupFailure(`无法读取 ${host}`)
  if ('error' in read) throw new LookupFailure(`无法读取 ${host}：${read.error}`)
  return siteAnswer(new Response(read.text, { status: read.status }), (status) =>
    status >= 500 ? new LookupFailure(statusProblem(host, status)) : new Error(statusProblem(host, status, '：可能需要先登录')),
  )
}

/** The kernel's last step on `page`, the address of tab `tabId` on the site of `rule`, its requests run in the tab. */
export async function lookUp(paired: Pairing, tabId: number, rule: SiteShellRule, page: string): Promise<SiteStep> {
  const { siteStep } = kernel(paired)
  let answers: Record<string, SiteAnswer> = {}
  for (let round = 0; ; round++) {
    const next = await siteStep(rule.id, page, answers)
    if (!('fetch' in next)) return next
    if (round === ROUNDS) return { none: true }
    const fetched = await Promise.all(next.fetch.map(async ({ name, url }) => [name, await answerInTab(tabId, rule, url)] as const))
    answers = { ...answers, ...Object.fromEntries(fetched) }
  }
}
