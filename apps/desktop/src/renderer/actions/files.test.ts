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
  await copyImage(store, 'p', { text: '', html: '' })
  await copyImage(store, 'p', { text: '', html: '' })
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

  await copyImage(new Store(session as unknown as Session, { state: 'idle' }), 'p', { text: '', html: '' })
  const image = await write.mock.calls[0]?.[0][0]?.items['image/png']
  expect(new Uint8Array(await image!.arrayBuffer())).toEqual(stored)
  expect(createImageBitmap).not.toHaveBeenCalled()
})

it.each(['the desktop app', 'a browser'])(
  'in %s, a copy overtaken by a later one leaves the later picture on the clipboard',
  async (where) => {
    const picture = (id: string, hash: string) => ({
      id,
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: {
        name: id,
        recipe: null,
        results: [{ asset: `${hash.repeat(64)}.png`, width: 64, height: 64 }],
        current: 0,
        size: 256,
        steps: [],
        outputs: {},
      },
    })
    const session = { document: { nodes: { a: picture('a', 'c'), b: picture('b', 'd') }, edges: {} }, rev: 0, runs: [] }
    // The first picture is slow to arrive, as a JPEG drawn again in a busy page is; the second comes at once.
    let arriveA = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const slow = url.includes('c'.repeat(64))
        const res = new Response(new Uint8Array([slow ? 1 : 2]), { headers: { 'content-type': 'image/png' } })
        return slow ? new Promise((resolve) => (arriveA = () => resolve(res))) : Promise.resolve(res)
      }),
    )
    const written: number[][] = []
    let copy = copyImage
    if (where === 'the desktop app') {
      vi.stubGlobal('window', { picreationShell: { copyImage: async (png: Uint8Array) => void written.push([...png]) } })
      vi.stubGlobal('navigator', { platform: 'Linux' })
      vi.resetModules()
      copy = (await import('./files')).copyImage
    } else {
      vi.stubGlobal(
        'ClipboardItem',
        class {
          items: Record<string, Promise<Blob> | Blob>
          constructor(items: Record<string, Promise<Blob> | Blob>) {
            this.items = items
          }
        },
      )
      // As a browser does, the write takes place only once every part of the item has arrived, and fails if one fails.
      const write = async ([item]: { items: Record<string, Promise<Blob>> }[]) => {
        written.push([...new Uint8Array(await (await item!.items['image/png']!).arrayBuffer())])
      }
      vi.stubGlobal('navigator', { clipboard: { write } })
    }
    const store = new Store(session as unknown as Session, { state: 'idle' })

    const first = copy(store, 'a', { text: 'a', html: '' })
    await copy(store, 'b', { text: 'b', html: '' })
    arriveA()
    await first
    expect(written).toEqual([[2]])
  },
)

/** A page's state with one picture, 灯塔, made from a recipe. */
function withRecipe() {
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
    preferences: {},
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it('exporting a recipe file says nothing it has not seen: the save dialog may yet be cancelled', async () => {
  const link = { click: vi.fn() }
  vi.stubGlobal('document', { createElement: () => link })
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:recipe', revokeObjectURL: () => undefined })
  vi.mocked(toast).mockClear()

  await exportRecipeFile(withRecipe(), ['p'])
  expect(link.click).toHaveBeenCalledOnce()
  expect(toast).not.toHaveBeenCalled()
})

/** The desktop app's window saving 灯塔's recipe file into the folder chosen, with what it called, said and showed. */
async function savedInDesktop() {
  // The modules load anew for the desktop app's window, with the globals a test before this one replaced given back.
  vi.unstubAllGlobals()
  const link = { click: vi.fn() }
  const reveal = vi.fn(() => Promise.resolve())
  vi.stubGlobal('document', { createElement: () => link })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('window', { picreationShell: { kernel: 'local', pickPath: () => Promise.resolve('/home/阿明/参数'), reveal } })
  vi.resetModules()
  const [{ exportRecipeFile: save }, { api }, notices] = await Promise.all([import('./files'), import('../bridge'), import('../toast')])
  const saved = vi.spyOn(api, 'saveRecipes').mockResolvedValue({ files: 1, bytes: 10, folder: '/home/阿明/参数' })
  const kept = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const store = withRecipe()
  await save(store, ['p'])
  return { store, link, reveal, saved, kept, told: vi.mocked(notices.toast) }
}

it('exporting a recipe file in the desktop app saves it into the folder chosen, downloading nothing', async () => {
  const { saved, link } = await savedInDesktop()
  expect([saved.mock.calls, link.click.mock.calls.length]).toEqual([[[['p'], '/home/阿明/参数']], 0])
})

it('exporting a recipe file in the desktop app ends with 在文件夹中显示, which shows the folder it went into', async () => {
  const { told, reveal } = await savedInDesktop()
  const [said, , action] = told.mock.calls.at(-1) ?? []
  action?.run()
  expect([said, action?.label, reveal.mock.calls]).toEqual(['已保存参数', '在文件夹中显示', [['/home/阿明/参数']]])
})

it('the folder a recipe file went into in the desktop app is kept as the one saved to last', async () => {
  const { store, kept } = await savedInDesktop()
  expect([store.state.preferences.exportFolder, kept.mock.calls.at(-1)?.[0].exportFolder]).toEqual(['/home/阿明/参数', '/home/阿明/参数'])
})
