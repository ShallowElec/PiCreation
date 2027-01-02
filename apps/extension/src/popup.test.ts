import type { SiteOffer, SiteShellRule, SiteStep } from '@picreation/kernel/shared/sites'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { remember } from './consent'
import { UNREACHABLE } from './kernel'
import { mount, opened, pairWith, pick } from './popup'

const KERNEL = 'http://192.168.1.5:47600'
const PAGE = 'https://huggingface.co/stabilityai/sdxl'
const RULE: SiteShellRule = {
  id: 'huggingface',
  name: 'Hugging Face',
  home: 'https://huggingface.co/',
  hosts: ['huggingface.co'],
  signIn: [],
  downloads: [],
}
const OFFER: SiteOffer = {
  id: 'offer-1',
  site: 'huggingface',
  page: PAGE,
  card: { name: 'SDXL' },
  files: [{ id: 'f1', name: 'sd_xl_base_1.0.safetensors', size: 6_938_078_334 }],
  groups: [],
}

/** The extension's storage, and the requests the extension made: to the kernel, and inside the tab. */
let stored: Record<string, unknown>
let asked: { origins: string[] }[]
let kernelCalls: { path: string; init: RequestInit; body: unknown }[]
let injected: { tabId: number }[]
/** How the fake kernel answers each call, by path. */
let answers: Record<string, (body: unknown) => Response | Promise<Response>>
/** What the site answers in the tab, by URL. */
let site: Record<string, unknown>

const json = (body: unknown, status = 200) => Response.json(body, { status })

beforeEach(() => {
  stored = {}
  asked = []
  kernelCalls = []
  injected = []
  answers = {}
  site = {}
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => (key in stored ? { [key]: structuredClone(stored[key]) } : {}),
        set: async (items: Record<string, unknown>) => void Object.assign(stored, structuredClone(items)),
        remove: async (keys: string | string[]) => [keys].flat().forEach((k) => delete stored[k]),
      },
    },
    permissions: { request: async (p: { origins: string[] }) => (asked.push(p), true) },
    tabs: { query: async () => [{ id: 7, url: PAGE }] },
    scripting: {
      // Runs the function as the tab would, its fetch being the tab's.
      executeScript: async ({ target, func, args }: { target: { tabId: number }; func: (...a: unknown[]) => unknown; args: unknown[] }) => {
        injected.push(target)
        return [{ result: await func(...args) }]
      },
    },
  })
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input)
    if (url.origin === KERNEL) {
      const body: unknown = JSON.parse(String(init.body))
      kernelCalls.push({ path: url.pathname, init, body })
      const answer = answers[url.pathname]
      return answer ? answer(body) : json({ error: 'not found', code: 'not-found' }, 404)
    }
    return input in site ? json(site[input]) : new Response(null, { status: 404 })
  })
})

const paired = () => {
  stored.pairing = { address: KERNEL, token: 'pc_ext_secret' }
}

it('pairs and stores the token', async () => {
  answers['/pair'] = () => json({ token: 'pc_ext_secret', expiresAt: null })
  answers['/rpc/siteRules'] = () => json([])

  await pairWith(' 192.168.1.5:47600/ ', '123456')

  expect(asked).toEqual([{ origins: [`${KERNEL}/*`] }])
  expect(kernelCalls[0]).toMatchObject({ path: '/pair', body: { code: '123456' }, init: { credentials: 'omit' } })
  expect(stored.pairing).toEqual({ address: KERNEL, token: 'pc_ext_secret' })
})

it('runs the site step loop through the tab', async () => {
  paired()
  const api = 'https://huggingface.co/api/models/stabilityai/sdxl?blobs=true'
  site[api] = { id: 'stabilityai/sdxl', siblings: [] }
  answers['/rpc/siteRules'] = () => json([RULE])
  answers['/rpc/siteStep'] = (body) => {
    const [, , got] = body as [string, string, Record<string, unknown>]
    const step: SiteStep = 'model' in got ? { offer: OFFER } : { fetch: [{ name: 'model', url: api }] }
    return json(step)
  }

  const view = await opened()

  expect(injected).toEqual([{ tabId: 7 }])
  expect(kernelCalls.filter((c) => c.path === '/rpc/siteStep').map((c) => c.body)).toEqual([
    ['huggingface', PAGE, {}],
    ['huggingface', PAGE, { model: { status: 200, body: { id: 'stabilityai/sdxl', siblings: [] } } }],
  ])
  expect(view).toEqual({ kind: 'offer', offer: OFFER, site: RULE, kernel: KERNEL })
})

it('queues the picked file', async () => {
  paired()
  answers['/rpc/downloadModel'] = () => json({ queued: ['d1'], already: [] })
  // The user said 不交给 for the site and had it remembered.
  const shown = { kind: 'offer', offer: OFFER, site: RULE, kernel: KERNEL, login: false } as const

  const view = await pick(shown, { file: 'f1' })

  const [queued] = kernelCalls
  expect(queued?.body).toEqual([{ offer: 'offer-1', files: ['f1'] }])
  expect(queued?.init).toMatchObject({ credentials: 'omit', headers: { authorization: 'Bearer pc_ext_secret' } })
  expect(view).toEqual({ ...shown, note: '已加入下载队列' })
})

it('says a download on a server was requested of its owner', async () => {
  paired()
  answers['/rpc/downloadModel'] = () => json({ queued: [], already: [], requested: ['d1'] })
  const shown = { kind: 'offer', offer: OFFER, site: RULE, kernel: KERNEL, login: false } as const

  // Its row reads 等待批准 from then on, as a second click asks for nothing new.
  const files = [{ ...OFFER.files[0]!, asked: 'waiting' }]
  expect(await pick(shown, { file: 'f1' })).toEqual({ ...shown, offer: { ...OFFER, files }, note: '已请求，等待所有者批准' })
})

it('keeps both files marked as waiting when the server answers two clicks in reverse order', async () => {
  paired()
  await remember(RULE, KERNEL, false)
  const files = ['first', 'second'].map((id) => ({ id, name: `${id}.safetensors` }))
  answers['/rpc/siteRules'] = () => json([RULE])
  answers['/rpc/siteStep'] = () => json({ offer: { ...OFFER, files } })
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  const replies = [first, second]
  answers['/rpc/downloadModel'] = () => replies.shift()!.promise

  class Part extends EventTarget {
    className = ''
    textContent = ''
    children: Part[] = []
    append(...parts: Part[]) {
      this.children.push(...parts)
    }
    replaceChildren(...parts: (Part | string)[]) {
      this.children = parts.filter((part) => typeof part !== 'string')
      const rows = this.children.filter((part) => part.className === 'item')
      if (rows.length) drawn.resolve(rows)
    }
    querySelector(selector: string) {
      return this.children.find((part) => `.${part.className}` === selector)
    }
  }
  vi.stubGlobal('document', { createElement: () => new Part() })
  onTestFinished(() => void vi.unstubAllGlobals())
  let drawn = Promise.withResolvers<Part[]>()
  mount(document.createElement('main'))
  const rows = await drawn.promise
  const details = (rows: Part[]) => rows.map((row) => row.children[1]?.textContent)
  drawn = Promise.withResolvers<Part[]>()
  for (const row of rows) row.dispatchEvent(new Event('click'))
  second.resolve(json({ queued: [], already: [], requested: ['r2'] }))
  expect(details(await drawn.promise)).toEqual(['', '等待批准'])
  drawn = Promise.withResolvers<Part[]>()
  first.resolve(json({ queued: [], already: [], requested: ['r1'] }))
  expect(details(await drawn.promise)).toEqual(['等待批准', '等待批准'])
})

it('asks to pair again after a 401', async () => {
  paired()
  answers['/rpc/siteRules'] = () => json({ error: '访问链接已过期或无效' }, 401)

  const view = await opened()

  expect(view).toEqual({ kind: 'pair', address: KERNEL, note: '需要重新配对' })
  expect(stored.pairing).toBeUndefined()
})

it('offers to pair again at the kept address when the kernel cannot be reached', async () => {
  paired()
  answers['/rpc/siteRules'] = () => {
    throw new TypeError('Failed to fetch')
  }

  const view = await opened()

  expect(view).toEqual({ kind: 'note', text: `连不上 ${KERNEL}（Failed to fetch）。${UNREACHABLE}`, repair: KERNEL })
  expect(stored.pairing).toEqual({ address: KERNEL, token: 'pc_ext_secret' })
})
