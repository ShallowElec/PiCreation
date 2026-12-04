import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { Store } from '../store'
import { toast } from '../toast'
import { copyImage } from './files'

// A page in a browser, without a shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '192.168.1.20' })
})

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

it('copying pictures where the browser keeps the clipboard to text says once per page that they were not copied', async () => {
  const params = {
    name: '灯塔',
    recipe: null,
    results: [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }],
    current: 0,
    size: 256,
    steps: [],
    outputs: {},
  }
  const session = { document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }, rev: 0, runs: [] }
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  // Reached by its address, which is not a secure origin, the page has no clipboard to write pictures to.
  vi.stubGlobal('navigator', {})

  const store = new Store(session as unknown as Session, { state: 'idle' })
  await copyImage(store, 'p', '{}')
  await copyImage(store, 'p', '{}')
  expect(vi.mocked(toast).mock.calls).toEqual([['浏览器只允许 https 或 localhost 页面复制图片']])
  expect(fetch).not.toHaveBeenCalled()
})
