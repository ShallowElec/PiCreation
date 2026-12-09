import type { LibraryModel } from '@picreation/kernel/shared/models'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { toast, type ToastAction } from '../toast'
import { models } from './library'

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

// The bridge reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(toast).mockClear()
})

const model = (id: string, path: string): LibraryModel => ({
  id,
  name: id,
  kind: 'model',
  state: 'ready',
  source: 'imported',
  locations: [path],
  machines: [],
  size: 1,
  runsOn: [],
  capabilities: [],
  favourite: false,
})

/** The text of the toast said last, and its action. */
const told = () => {
  const [text, , action] = vi.mocked(toast).mock.lastCall ?? []
  return { text, action: action as ToastAction | undefined }
}

it('moving models says so, and 撤销 moves each back to the folder it came from', async () => {
  const move = vi.spyOn(api, 'moveModels').mockResolvedValue(undefined)
  const moved = [model('sha256:a', '/sd/models/a.safetensors'), model('sha256:b', '/comfy/models/b.safetensors')]
  await models.move(moved, '/data/models', ['/data/models', '/sd/models', '/comfy/models'])
  expect(move).toHaveBeenLastCalledWith(['sha256:a', 'sha256:b'], '/data/models')
  const { text, action } = told()
  expect(text).toBe('已移动 2 个模型')
  action?.run()
  await vi.waitFor(() => expect(move).toHaveBeenCalledTimes(3))
  expect(move.mock.calls.slice(1)).toEqual([
    [['sha256:a'], '/sd/models'],
    [['sha256:b'], '/comfy/models'],
  ])
})

it.each([
  ['known only by its path, which the move changes', model('path:/sd/models/a', '/sd/models/a.safetensors')],
  ['from a folder of its own inside a library folder', model('sha256:a', '/sd/models/flux/a.safetensors')],
])('moving a model %s offers no 撤销, as it could not be put back', async (_, moved) => {
  vi.spyOn(api, 'moveModels').mockResolvedValue(undefined)
  await models.move([moved], '/data/models', ['/data/models', '/sd/models'])
  expect(told()).toEqual({ text: '已移动 1 个模型', action: undefined })
})

it.each<[string, string, boolean, string, boolean]>([
  ['in another tool’s folder, kept on disk', '/sd/models/a.safetensors', false, '已从模型库移除 1 个模型', true],
  ['in another tool’s folder, its file deleted too', '/sd/models/a.safetensors', true, '已删除 1 个模型', false],
  ['the app downloaded, whose file is always deleted', '/data/models/a.safetensors', false, '已删除 1 个模型', false],
])('removing a model %s says what was done, with 撤销 only while no file was deleted', async (_, path, files, said, undoable) => {
  vi.spyOn(api, 'removeModels').mockResolvedValue(undefined)
  const bring = vi.spyOn(api, 'importModels').mockResolvedValue(undefined)
  await models.remove([model('sha256:a', path)], files, '/data/models')
  const { text, action } = told()
  expect({ text, undoable: !!action }).toEqual({ text: said, undoable })
  action?.run()
  // Importing the path again lists what removing it hid.
  await vi.waitFor(() => expect(bring.mock.calls).toEqual(undoable ? [[[path]]] : []))
})

it.each([
  ['an imported folder offers 撤销, which imports it again', { path: '/sd/models' }, true],
  [
    'a folder downloads went to before offers none, as importing it would not make it that again',
    { path: '/old', former: true as const },
    false,
  ],
])('removing %s', async (_, folder, undoable) => {
  vi.spyOn(api, 'forgetModels').mockResolvedValue(undefined)
  const bring = vi.spyOn(api, 'importModels').mockResolvedValue(undefined)
  await models.forget(folder)
  const { text, action } = told()
  expect({ text, undoable: !!action }).toEqual({ text: '已移除文件夹', undoable })
  action?.run()
  await vi.waitFor(() => expect(bring.mock.calls).toEqual(undoable ? [[['/sd/models']]] : []))
})
