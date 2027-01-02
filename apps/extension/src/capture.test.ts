import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import { beforeEach, expect, it, vi } from 'vitest'
import { watch } from './capture'
import { remember } from './consent'

const KERNEL = 'http://192.168.1.5:47600'
const LIBLIB: SiteShellRule = {
  id: 'liblib',
  name: 'LiblibAI',
  home: 'https://www.liblib.art/',
  hosts: ['liblib.art'],
  signIn: [],
  downloads: ['/web/model/*'],
}
const PAGE = 'https://www.liblib.art/modelinfo/abc'
const START = 'https://www.liblib.art/web/model/abc/download'

type Item = chrome.downloads.DownloadItem
const download = (over: Partial<Item> = {}): Item => ({
  id: 3,
  url: START,
  referrer: PAGE,
  filename: '/home/u/Downloads/style.safetensors',
  state: 'in_progress',
  ...over,
})

let stored: Record<string, unknown>
let items: Item[]
let notes: { id: string; title: string }[]
let cancelled: number[]
let captured: { cookie?: string }[]
let refuse: boolean
const on: {
  created?: (item: Item) => void
  changed?: (delta: { id: number; filename?: { current?: string } }) => void
  clicked?: (id: string) => void
} = {}

/** Lets the listeners' work, all on promises the fakes resolve at once, run to its end. */
const settled = () => new Promise((resolve) => setTimeout(resolve))

beforeEach(() => {
  stored = { pairing: { address: KERNEL, token: 'pc_ext_secret' } }
  items = []
  notes = []
  cancelled = []
  captured = []
  refuse = false
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => (key in stored ? { [key]: structuredClone(stored[key]) } : {}),
        set: async (items: Record<string, unknown>) => void Object.assign(stored, structuredClone(items)),
      },
    },
    runtime: { getURL: (path: string) => `chrome-extension://picreation/${path}` },
    permissions: { contains: async () => true, onAdded: { addListener: () => undefined } },
    cookies: { getAll: async () => [{ name: 'session', value: 'l1', domain: '.liblib.art', path: '/' }] },
    downloads: {
      search: async ({ id }: { id: number }) => items.filter((i) => i.id === id),
      cancel: async (id: number) => void cancelled.push(id),
      onCreated: { addListener: (listener: typeof on.created) => (on.created = listener) },
      onChanged: { addListener: (listener: typeof on.changed) => (on.changed = listener) },
    },
    notifications: {
      create: async (id: string, options: { title: string }) => (notes.push({ id, title: options.title }), id),
      clear: async () => true,
      onClicked: { addListener: (listener: typeof on.clicked) => (on.clicked = listener) },
    },
  })
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const args = JSON.parse(String(init.body)) as unknown[]
    const path = new URL(input).pathname
    if (path === '/rpc/siteRules') return Response.json([LIBLIB])
    if (path === '/rpc/siteStep') return Response.json(args[1] === PAGE ? { capture: { page: PAGE } } : { none: true })
    captured.push(args[0] as { cookie?: string })
    return refuse
      ? Response.json({ error: '模型库中已有同名文件，没有覆盖' }, { status: 409 })
      : Response.json({ queued: ['d1'], already: [] })
  })
  watch()
})

it.each([
  { name: 'a model file from a download path', item: download(), offered: true },
  { name: 'a file Chrome names after creating it', item: download({ filename: '' }), named: '/tmp/style.safetensors', offered: true },
  { name: 'a file off the download paths', item: download({ url: 'https://www.liblib.art/web/image/abc.safetensors' }), offered: false },
  { name: 'a picture from a download path', item: download({ filename: '/home/u/Downloads/cover.png' }), offered: false },
  {
    name: 'a download started on a page that is not a capture page',
    item: download({ referrer: 'https://www.liblib.art/' }),
    offered: false,
  },
])('offers to take over a download that starts on a declared path: $name', async ({ item, named, offered }) => {
  items = [named ? { ...item, filename: named } : item]

  on.created?.(item)
  if (named) on.changed?.({ id: item.id, filename: { current: named } })
  await settled()

  expect(notes).toEqual(offered ? [{ id: 'take-over:3', title: '改用 PiCreation 下载' }] : [])
})

it.each([
  { name: 'queued, with the login the user gave the site', give: true, to: KERNEL, refuse: false, cookie: 'session=l1', cancelled: [3] },
  {
    name: 'queued, with no login the user gave another kernel',
    give: true,
    to: 'http://192.168.1.9:47600',
    refuse: false,
    cookie: undefined,
    cancelled: [3],
  },
  { name: 'refused, with no login the user did not give', give: undefined, to: KERNEL, refuse: true, cookie: undefined, cancelled: [] },
])('hands a taken-over download to the kernel and cancels it in the browser once $name', async (row) => {
  items = [download()]
  if (row.give) await remember(LIBLIB, row.to, row.give)
  refuse = row.refuse

  on.clicked?.('take-over:3')
  await settled()

  expect(captured).toEqual([
    { site: 'liblib', page: PAGE, url: START, filename: 'style.safetensors', ...(row.cookie ? { cookie: row.cookie } : {}) },
  ])
  expect(cancelled).toEqual(row.cancelled)
  expect(notes).toEqual([{ id: 'taken-over:3', title: row.refuse ? '加入下载队列失败' : '已加入下载队列' }])
})

it.each([
  ['checking the page again', (error: Error) => vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(error)],
  ['checking the remembered permission', (error: Error) => vi.spyOn(chrome.permissions, 'contains').mockRejectedValueOnce(error)],
  ['reading the login', (error: Error) => vi.spyOn(chrome.cookies, 'getAll').mockRejectedValueOnce(error)],
] as const)('reports the failure and leaves the browser downloading when %s fails after the offer', async (_, fail) => {
  const item = download()
  items = [item]
  await remember(LIBLIB, KERNEL, true)
  on.created?.(item)
  await settled()
  expect(notes).toEqual([{ id: 'take-over:3', title: '改用 PiCreation 下载' }])

  const tell = vi.spyOn(chrome.notifications, 'create')
  fail(new Error('服务不可用'))
  on.clicked?.(notes[0]!.id)
  await settled()

  expect(tell).toHaveBeenCalledExactlyOnceWith(
    'taken-over:3',
    expect.objectContaining({ title: '加入下载队列失败', message: expect.stringContaining('服务不可用') }),
  )
  expect([captured, cancelled]).toEqual([[], []])
})

it('reports a browser cancellation failure without calling a queued download a failure', async () => {
  items = [download()]
  vi.spyOn(chrome.downloads, 'cancel').mockRejectedValueOnce(new Error('下载已结束'))
  const tell = vi.spyOn(chrome.notifications, 'create')
  on.clicked?.('take-over:3')
  await settled()

  expect(captured).toHaveLength(1)
  expect(tell).toHaveBeenCalledExactlyOnceWith(
    'taken-over:3',
    expect.objectContaining({ title: '已加入下载队列', message: expect.stringContaining('未能取消浏览器下载：下载已结束') }),
  )
})
