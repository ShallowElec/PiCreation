import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { browse } from '../chrome/FileBrowser'
import { projects } from './projects'

// A desktop window on a server, whose preload set the server's shell before the page's modules read it at import; the
// page's base is its project's on the server.
const server = vi.hoisted(() => {
  const shell = {
    kernel: 'server',
    pickAndUpload: vi.fn((_target: string, _title: string, _extensions?: string[]) => Promise.resolve([{ upload: 'u-1' }])),
  }
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: shell })
  vi.stubGlobal('document', { baseURI: 'https://gpu.example.com/p/0123456789abcdef/' })
  vi.stubGlobal('location', { hostname: 'gpu.example.com', assign: () => undefined })
  vi.stubGlobal('sessionStorage', { setItem: () => undefined })
  return shell
})

vi.mock('../bridge', () => ({ api: { importProject: vi.fn(() => Promise.resolve({ navigate: '/p/fedcba9876543210/' })) } }))
vi.mock('../chrome/FileBrowser', () => ({ browse: vi.fn(() => Promise.resolve(['/srv/projects/灯塔.picreation'])) }))

it('a project file picked in a window on a server is uploaded from this computer, never sent as a path', async () => {
  await projects.importPicked()

  expect(server.pickAndUpload).toHaveBeenCalledWith('/p/0123456789abcdef/projects/import', '导入项目文件', ['picreation'])
  expect(vi.mocked(api.importProject).mock.calls).toEqual([[{ upload: 'u-1' }]])
  expect(browse).not.toHaveBeenCalled()
})
