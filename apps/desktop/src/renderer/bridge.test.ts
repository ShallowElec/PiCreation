import { afterEach, expect, it, vi } from 'vitest'
import { PROTOCOL } from '@picreation/kernel/shared/api'
import { api, start, uploadProject } from './bridge'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('leaves out an optional argument the call was not given, which JSON would send as a refused null', async () => {
  const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json({ ok: true })))
  vi.stubGlobal('fetch', fetch)
  await api.check('n1', undefined)
  expect(fetch.mock.calls[0]?.[1].body).toBe('["n1"]')
})

it('carries a page’s call to a plugin to the kernel’s pluginCall', async () => {
  const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(Response.json(5)))
  vi.stubGlobal('fetch', fetch)
  expect(await api.pluginCall('test.ui', 'add', [2, 3])).toBe(5)
  expect(fetch.mock.calls[0]?.[0]).toBe('rpc/pluginCall')
  expect(fetch.mock.calls[0]?.[1].body).toBe('["test.ui","add",[2,3]]')
})

/** Where a page served at `/p/x/` sends `address`: the browser resolves it against the page's base. */
const underBase = (address: string) => new URL(address, 'http://kernel/p/x/').pathname

it.each([
  ['a call', () => api.session(), '/p/x/rpc/session'],
  ['a picture upload', () => api.importImage(new Uint8Array([1])), '/p/x/assets'],
  ['a project upload', () => uploadProject(new Blob(['zip'])), '/p/x/projects/import'],
])('sends %s to the kernel under the page’s base', async (_, send, path) => {
  const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json({ id: 'a', upload: 'u' })))
  vi.stubGlobal('fetch', fetch)
  await send()
  expect(underBase(fetch.mock.calls[0]?.[0] ?? '')).toBe(path)
})

it('checks the protocol and opens the event stream under the page’s base', async () => {
  const fetch = vi.fn((_url: string) => Promise.resolve(Response.json({ app: 'PiCreation', version: '1', protocol: PROTOCOL })))
  vi.stubGlobal('fetch', fetch)
  const streams: string[] = []
  vi.stubGlobal(
    'EventSource',
    class {
      constructor(url: string) {
        streams.push(url)
      }
      addEventListener(type: string, listener: () => void) {
        if (type === 'open') queueMicrotask(listener)
      }
    },
  )
  await start()
  expect([underBase(fetch.mock.calls[0]?.[0] ?? ''), underBase(streams[0] ?? '')]).toEqual(['/p/x/hello', '/p/x/events'])
})
