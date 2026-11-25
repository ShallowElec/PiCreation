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
