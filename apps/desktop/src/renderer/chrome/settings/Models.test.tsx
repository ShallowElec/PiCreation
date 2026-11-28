import type { Session } from '@picreation/kernel/shared/api'
import type { LibraryState } from '@picreation/plugin-api'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Models } from './Models'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A backend `id` whose library has its engine build and one model file, `model`, to download. */
const backend = (id: string, model: string) => {
  const library: LibraryState = {
    items: [
      { id: `engine:${id}`, kind: 'engine', name: `${model} 引擎`, state: 'installed', active: true },
      { id: model, kind: 'model', name: model, state: 'available' },
    ],
  }
  return { id, name: id, plugin: id, ready: true, offers: {}, library }
}

it('offers the model files of every backend, not only the one that runs pictures, and fetches each from its own', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const session = {
    runs: [],
    backend: { id: 'moss', backends: [backend('comfyui', 'Wan 2.2'), backend('moss', 'MOSS-Image')] },
    models: { models: [], folders: [], found: [], busy: false },
  }
  const shown = mount(<Models store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect(shown.text()).toContain('MOSS-Image')
  expect(shown.text()).toContain('Wan 2.2')
  expect(shown.text()).not.toContain('Wan 2.2 引擎')
  await shown.click('下载')
  expect(call).toHaveBeenCalledWith('download', ['Wan 2.2'], 'comfyui')
})
