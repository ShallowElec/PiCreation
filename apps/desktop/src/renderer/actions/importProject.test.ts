import { expect, it, vi } from 'vitest'
import { api, uploadProject } from '../bridge'
import { browse } from '../chrome/FileBrowser'
import { projects } from './projects'

// A page in a browser, without a shell: the page's modules read the window and location at import. The file input the
// page makes is chosen at once, as the person picking a project file on their own computer.
const chosen = vi.hoisted(() => {
  const file = { name: '灯塔.picreation', size: 3 }
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: 'gpu.example.com', assign: () => undefined })
  vi.stubGlobal('sessionStorage', { setItem: () => undefined })
  const inputs: { accept: string }[] = []
  vi.stubGlobal('document', {
    baseURI: 'https://gpu.example.com/p/0123456789abcdef/',
    createElement: () => {
      const listeners = new Map<string, () => void>()
      const input = {
        type: '',
        accept: '',
        files: [file],
        addEventListener: (event: string, listener: () => void) => listeners.set(event, listener),
        click: () => listeners.get('change')?.(),
      }
      inputs.push(input)
      return input
    },
  })
  return { file, inputs }
})

vi.mock('../bridge', () => ({
  api: { importProject: vi.fn(() => Promise.resolve({ navigate: '/p/fedcba9876543210/' })) },
  uploadProject: vi.fn(() => Promise.resolve('u-1')),
}))
vi.mock('../chrome/FileBrowser', () => ({ browse: vi.fn(() => Promise.resolve(['/srv/projects/灯塔.picreation'])) }))

it('a project file imported in a browser is picked on the person’s own computer and uploaded, not looked for on the server', async () => {
  await projects.importPicked()

  expect(chosen.inputs.map((i) => i.accept)).toEqual(['.picreation'])
  expect(vi.mocked(uploadProject).mock.calls).toEqual([[chosen.file]])
  expect(vi.mocked(api.importProject).mock.calls).toEqual([[{ upload: 'u-1' }]])
  expect(browse).not.toHaveBeenCalled()
})
