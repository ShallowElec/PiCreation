import { afterEach, expect, it, vi } from 'vitest'
import { api } from './bridge'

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
  expect(fetch.mock.calls[0]?.[0]).toBe('/rpc/pluginCall')
  expect(fetch.mock.calls[0]?.[1].body).toBe('["test.ui","add",[2,3]]')
})
