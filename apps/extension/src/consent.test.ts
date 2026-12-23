import type { SiteOffer, SiteShellRule } from '@picreation/kernel/shared/sites'
import { beforeEach, expect, it, vi } from 'vitest'
import { decisions, remember, revoke } from './consent'
import { answer, type CaptureView, type ConsentView, type OfferView, opened, pairWith, pick, takeOver, type View } from './popup'

const KERNEL = 'http://192.168.1.5:47600'
const CIVITAI: SiteShellRule = {
  id: 'civitai',
  name: 'Civitai',
  home: 'https://civitai.com/',
  hosts: ['civitai.com'],
  signIn: ['accounts.google.com'],
  downloads: ['/api/download/*'],
}
const HF: SiteShellRule = {
  id: 'huggingface',
  name: 'Hugging Face',
  home: 'https://huggingface.co/',
  hosts: ['huggingface.co'],
  signIn: [],
  downloads: [],
}
const offerOn = (rule: SiteShellRule, page: string): SiteOffer => ({
  id: `offer-${rule.id}`,
  site: rule.id,
  page,
  card: { name: 'A model' },
  files: [{ id: 'f1', name: 'model.safetensors' }],
  groups: [],
})
const FILE = { file: 'f1' }

/** The browser's cookies: the site's own, those of the provider it signs in through, and another site's. */
const JAR = [
  { name: 'session', value: 's1', domain: '.civitai.com', path: '/' },
  { name: 'cf_clearance', value: 'c1', domain: 'civitai.com', path: '/' },
  { name: 'SID', value: 'g1', domain: '.google.com', path: '/' },
  { name: 'hf', value: 'h1', domain: 'huggingface.co', path: '/' },
]

let stored: Record<string, unknown>
/** The permissions and origins the extension holds, and each request for more. */
let granted: Set<string>
let requested: chrome.permissions.Permissions[]
let tabUrl: string
/** Whether the popup closes before the browser's answer comes back, as it does in Firefox to reach the question. */
let closes: boolean
/** What each downloadModel call sent the kernel. */
let downloads: { offer: string; cookie?: string }[]

const listed = (p: chrome.permissions.Permissions) => [...(p.permissions ?? []), ...(p.origins ?? [])]
const domainOf = (host: string, domain: string) => {
  const d = domain.replace(/^\./, '')
  return host === d || host.endsWith(`.${d}`)
}

beforeEach(() => {
  stored = { pairing: { address: KERNEL, token: 'pc_ext_secret' } }
  granted = new Set()
  requested = []
  tabUrl = 'https://civitai.com/models/1'
  closes = false
  downloads = []
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => (key in stored ? { [key]: structuredClone(stored[key]) } : {}),
        set: async (items: Record<string, unknown>) => void Object.assign(stored, structuredClone(items)),
        remove: async (keys: string | string[]) => [keys].flat().forEach((k) => delete stored[k]),
      },
    },
    permissions: {
      request: async (p: chrome.permissions.Permissions) => {
        requested.push(p)
        listed(p).forEach((x) => granted.add(x))
        return closes ? new Promise<boolean>(() => undefined) : true
      },
      contains: async (p: chrome.permissions.Permissions) => listed(p).every((x) => granted.has(x)),
      remove: async (p: chrome.permissions.Permissions) => (listed(p).forEach((x) => granted.delete(x)), true),
    },
    tabs: { query: async () => [{ id: 7, url: tabUrl }] },
    // As the browser does: only with the permission for cookies and for the address asked about.
    cookies: {
      getAll: async ({ url }: { url: string }) => {
        const { hostname } = new URL(url)
        const origin = [...granted].some((o) => o.startsWith('https://*.') && domainOf(hostname, o.slice(10, -2)))
        if (!granted.has('cookies') || !origin) throw new Error('no permission')
        return JAR.filter((c) => domainOf(hostname, c.domain))
      },
    },
  })
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname
    if (path === '/pair') return Response.json({ token: 'pc_ext_other', expiresAt: null })
    const [first] = JSON.parse(String(init.body)) as [unknown]
    if (path === '/rpc/feedback') return Response.json({ configured: false, enabled: null, receipts: [] })
    if (path === '/rpc/siteRules') return Response.json([CIVITAI, HF])
    if (path === '/rpc/siteStep') {
      const rule = tabUrl.includes('civitai') ? CIVITAI : HF
      return Response.json(tabUrl.endsWith('/capture') ? { capture: { page: tabUrl } } : { offer: offerOn(rule, tabUrl) })
    }
    downloads.push(first as { offer: string; cookie?: string })
    return Response.json({ queued: ['d1'], already: [] })
  })
})

const asOffer = (view: View) => view as OfferView
/** Lets the work a closed popup started run as far as it gets. */
const settled = () => new Promise((resolve) => setTimeout(resolve))

it('asks before sending cookies and remembers the choice per site', async () => {
  const first = asOffer(await opened())
  const question = await pick(first, FILE)

  expect(question).toEqual({ kind: 'consent', offer: first, choice: FILE })
  expect(downloads).toEqual([])

  await answer(question as ConsentView, true, true)
  const again = asOffer(await opened())
  await pick(again, FILE)

  expect(again.login).toBe(true)
  expect(downloads.map((d) => d.cookie)).toEqual(['session=s1; cf_clearance=c1', 'session=s1; cf_clearance=c1'])
  expect(requested).toHaveLength(1)

  tabUrl = 'https://huggingface.co/stabilityai/sdxl'
  expect(await pick(asOffer(await opened()), FILE)).toMatchObject({ kind: 'consent' })
})

it('asks again, and sends no cookie, once paired with another kernel', async () => {
  await answer((await pick(asOffer(await opened()), FILE)) as ConsentView, true, true)

  const other = asOffer(await pairWith('http://192.168.1.9:47600', '123456'))

  expect(other.login).toBeUndefined()
  expect(await pick(other, FILE)).toMatchObject({ kind: 'consent', offer: { kernel: 'http://192.168.1.9:47600' } })
  expect(downloads.map((d) => d.cookie)).toEqual(['session=s1; cf_clearance=c1'])
})

it.each([
  { name: 'given for that download alone, then given back', keep: false, held: [], login: undefined },
  { name: 'remembered', keep: true, held: ['cookies', 'https://*.civitai.com/*'], login: true },
])('finishes at the next opening an answer the popup closed on: $name', async ({ keep, held, login }) => {
  const question = (await pick(asOffer(await opened()), FILE)) as ConsentView
  closes = true

  void answer(question, true, keep)
  await settled()
  const reopened = asOffer(await opened())

  expect(reopened.note).toBe('已加入下载队列')
  expect(downloads.map((d) => d.cookie)).toEqual(['session=s1; cf_clearance=c1'])
  expect([...granted]).toEqual(held)
  expect(asOffer(await opened()).login).toBe(login)
})

it('remembers at the next opening a takeover the popup closed on', async () => {
  tabUrl = 'https://civitai.com/capture'
  const offered = (await opened()) as CaptureView
  closes = true

  void takeOver(offered, true)
  await settled()

  expect(await opened()).toEqual({ kind: 'note', text: expect.stringContaining('改用 PiCreation 下载') })
  expect(await decisions()).toMatchObject({ civitai: { kernel: KERNEL, give: true } })
})

it('sends only cookies of the site’s own hosts', async () => {
  const question = (await pick(asOffer(await opened()), FILE)) as ConsentView

  await answer(question, true, false)

  expect(requested).toEqual([{ permissions: ['cookies'], origins: ['https://*.civitai.com/*'] }])
  expect(downloads).toEqual([{ offer: 'offer-civitai', files: ['f1'], cookie: 'session=s1; cf_clearance=c1' }])
})

it('gives the cookies back after the one download they were handed over for', async () => {
  const question = (await pick(asOffer(await opened()), FILE)) as ConsentView

  await answer(question, true, false)

  expect([...granted]).toEqual([])
  expect(asOffer(await opened()).login).toBeUndefined()
})

it('sends no cookie when the user refuses, and asks no permission for it', async () => {
  const question = (await pick(asOffer(await opened()), FILE)) as ConsentView

  await answer(question, false, true)
  await pick(asOffer(await opened()), FILE)

  expect(requested).toEqual([])
  expect(downloads.map((d) => d.cookie)).toEqual([undefined, undefined])
})

it('revoking removes the permission', async () => {
  granted = new Set(['cookies', 'https://*.civitai.com/*', 'https://*.huggingface.co/*'])
  await remember(CIVITAI, KERNEL, true)
  await remember(HF, KERNEL, true)

  await revoke('civitai')
  expect([...granted]).toEqual(['cookies', 'https://*.huggingface.co/*'])

  await revoke('huggingface')
  expect([...granted]).toEqual([])
  expect(await decisions()).toEqual({})
})
