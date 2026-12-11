import type { Session } from '@picreation/kernel/shared/api'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { Store } from '../store'
import { toast } from '../toast'
import { copyImage, exportRecipeFile } from './files'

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

it('copying a picture stored as PNG puts its own bytes on the clipboard, without drawing it again', async () => {
  const params = {
    name: '灯塔',
    recipe: null,
    results: [{ asset: `${'b'.repeat(64)}.png`, width: 64, height: 64 }],
    current: 0,
    size: 256,
    steps: [],
    outputs: {},
  }
  const session = { document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }, rev: 0, runs: [] }
  const stored = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(stored, { headers: { 'content-type': 'image/png' } })),
  )
  const createImageBitmap = vi.fn()
  vi.stubGlobal('createImageBitmap', createImageBitmap)
  class Item {
    items: Record<string, Promise<Blob> | Blob>
    constructor(items: Record<string, Promise<Blob> | Blob>) {
      this.items = items
    }
  }
  vi.stubGlobal('ClipboardItem', Item)
  const write = vi.fn<(items: Item[]) => Promise<void>>(async () => undefined)
  vi.stubGlobal('navigator', { clipboard: { write } })

  await copyImage(new Store(session as unknown as Session, { state: 'idle' }), 'p', '{}')
  const image = await write.mock.calls[0]?.[0][0]?.items['image/png']
  expect(new Uint8Array(await image!.arrayBuffer())).toEqual(stored)
  expect(createImageBitmap).not.toHaveBeenCalled()
})

it('exporting a recipe file says nothing it has not seen: the save dialog may yet be cancelled', () => {
  const backend = { models: [], backends: [], runsOn: {} } as unknown as BackendInfo
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, backend, '灯塔')
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    project: { name: '海', dir: '/projects/sea' },
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 0,
    runs: [],
    backend,
    contributions: { entries: [] },
  }
  const link = { click: vi.fn() }
  vi.stubGlobal('document', { createElement: () => link })
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:recipe', revokeObjectURL: () => undefined })
  vi.mocked(toast).mockClear()

  exportRecipeFile(new Store(session as unknown as Session, { state: 'idle' }), ['p'])
  expect(link.click).toHaveBeenCalledOnce()
  expect(toast).not.toHaveBeenCalled()
})
