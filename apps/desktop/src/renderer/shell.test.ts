import { expect, it, vi } from 'vitest'
import { canDragOut, dragOut, prepareDragOut, readClipboard } from './shell'

// A desktop window on a server, whose preload set the server's shell before the page's modules read it at import; the
// page's base is its project's on the server.
const server = vi.hoisted(() => {
  const shell = {
    kernel: 'server',
    prefetch: vi.fn((_path: string, _name: string) => Promise.resolve()),
    dragOut: vi.fn((_path: string) => Promise.resolve()),
    readClipboard: vi.fn(() =>
      Promise.resolve([
        { type: 'image/png', data: new Uint8Array([137, 80, 78, 71]) },
        { type: 'text/html', data: new TextEncoder().encode('<img src="https://example.com/a.png">') },
      ]),
    ),
  }
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: shell })
  vi.stubGlobal('document', { baseURI: 'https://gpu.example.com/p/0123456789abcdef/' })
  vi.stubGlobal('location', { hostname: 'gpu.example.com' })
  return shell
})

const ASSET = `${'a'.repeat(64)}.png`
const PATH = `/p/0123456789abcdef/assets/${ASSET}`

it('a window on a server drags out the picture it fetched once beforehand, by its path on the server', async () => {
  expect(canDragOut(ASSET, '灯塔')).toBe(false)

  await prepareDragOut(ASSET, '灯塔')
  await prepareDragOut(ASSET, '灯塔')
  expect(server.prefetch.mock.calls).toEqual([[PATH, '灯塔']])
  expect(canDragOut(ASSET, '灯塔')).toBe(true)

  await dragOut('/projects/灯塔', ASSET, '灯塔')
  expect(server.dragOut).toHaveBeenCalledWith(PATH)
})

it('a window on a server pastes what the shell reads of this computer’s clipboard, as ⌘V would bring it', async () => {
  const { files, texts } = await readClipboard()
  expect(files.map((f) => [f.type, f.size])).toEqual([['image/png', 4]])
  expect(Object.fromEntries(texts)).toEqual({ 'text/html': '<img src="https://example.com/a.png">' })
})
