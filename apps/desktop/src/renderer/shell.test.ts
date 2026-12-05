import { expect, it, vi } from 'vitest'
import { canDragOut, dragOut, prepareDragOut } from './shell'

// A desktop window on a server, whose preload set the server's shell before the page's modules read it at import; the
// page's base is its project's on the server.
const server = vi.hoisted(() => {
  const shell = {
    kernel: 'server',
    prefetch: vi.fn((_path: string, _name: string) => Promise.resolve()),
    dragOut: vi.fn((_path: string) => Promise.resolve()),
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
