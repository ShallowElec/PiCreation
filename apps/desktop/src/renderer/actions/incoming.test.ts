import { pictureLabel } from '@picreation/kernel/shared/aiLabel'
import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { SOURCE_BYTES } from '@picreation/kernel/shared/calls/assets'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { toast } from '../toast'
import * as files from './files'
import { importPictures, pngOf, replacePicture } from './incoming'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(toast).mockClear()
})

const backend = { models: [], backends: [], runsOn: {} } as unknown as BackendInfo
const page = () => new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [], backend } as unknown as Session, { state: 'idle' })
const dropped = (text: string) => [{ file: new File([text], '雨夜.json', { type: 'application/json' }) }]

it('a dropped JSON workflow becomes a card on the model its importer names, with nothing made yet', async () => {
  const recipe = { ...defaultRecipe({ model: '', tier: '', width: 768, height: 512, count: 1 }, backend, '雨夜'), model: 'fake-flow' }
  const read = vi.spyOn(api, 'jsonRecipe').mockResolvedValue({ importer: '演示工作流', recipe })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['n'] } })

  expect(await importPictures(page(), dropped('{"kind":"fake-workflow"}'), { at: { x: 0, y: 0 } })).toEqual(['n'])
  expect(read.mock.calls).toEqual([['雨夜.json', '{"kind":"fake-workflow"}']])
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'canvas.paste',
    args: { nodes: [{ params: { name: '雨夜', recipe: { model: 'fake-flow' }, results: [] } }] },
  })
})

it('a dropped file no importer reads adds nothing and says so', async () => {
  vi.spyOn(api, 'jsonRecipe').mockResolvedValue(null)
  const execute = vi.spyOn(api, 'execute')

  expect(await importPictures(page(), dropped('{"notes":[]}'), { at: { x: 0, y: 0 } })).toEqual([])
  expect({ sent: execute.mock.calls, said: vi.mocked(toast).mock.calls }).toEqual({ sent: [], said: [['不是 ComfyUI 工作流']] })
})

it('a workflow file over 16 MB adds nothing and says it is too large, without sending it', async () => {
  const read = vi.spyOn(api, 'jsonRecipe')
  const [source] = dropped('{"kind":"fake-workflow"}')
  Object.defineProperty(source!.file, 'size', { value: SOURCE_BYTES + 1 })

  expect(await importPictures(page(), [source!], { at: { x: 0, y: 0 } })).toEqual([])
  expect({ sent: read.mock.calls, said: vi.mocked(toast).mock.calls }).toEqual({ sent: [], said: [['无法导入：工作流文件超过 16 MB']] })
})

it.each([
  ['the one setting', ['Clip skip'], '已读取参数（A1111 / Forge 参数），未读取 Clip skip，缺 1 个模型'],
  [
    'the first three settings, and how many in all',
    ['Clip skip', 'ENSD', 'Hires upscale', 'Denoising strength'],
    '已读取参数（A1111 / Forge 参数），未读取 Clip skip、ENSD、Hires upscale 等 4 项，缺 1 个模型',
  ],
])('the import notice names %s the file set that no recipe took', async (_, unread, said) => {
  const recipe = { ...defaultRecipe({ model: '', tier: '', width: 768, height: 512, count: 1 }, backend, '雨夜'), model: 'fake-flow' }
  vi.spyOn(api, 'jsonRecipe').mockResolvedValue({ importer: 'A1111 / Forge 参数', recipe, unread })
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['n'] } })

  await importPictures(page(), dropped('{"kind":"fake-workflow"}'), { at: { x: 0, y: 0 } })
  expect(vi.mocked(toast).mock.calls).toEqual([[said]])
})

it('replaces an imported original while preserving earlier results and edit steps', async () => {
  const store = page()
  const old = `${'a'.repeat(64)}.png`
  const replacement = `${'b'.repeat(64)}.png`
  store.set({
    documentId: 'project',
    principal: { id: 'user', name: 'User', kind: 'person', scopes: ['view', 'edit'] },
    doc: {
      nodes: {
        p: {
          id: 'p',
          type: IMAGE,
          position: { x: 0, y: 0 },
          params: {
            name: '导入的图',
            recipe: null,
            results: [{ asset: old, width: 10, height: 8 }],
            current: 0,
            size: 260,
            steps: [{ id: 'crop', kind: 'test.steps:crop', version: 1, on: true, settings: {} }],
            outputs: {},
          },
        },
      },
      edges: {},
    },
  })
  vi.spyOn(files, 'chooseFile').mockResolvedValue(new File(['new'], 'new.png', { type: 'image/png' }))
  vi.spyOn(api, 'importImage').mockResolvedValue(replacement)
  vi.spyOn(api, 'pictureInfo').mockResolvedValue({ width: 12, height: 9, recipe: null })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })

  await replacePicture(store, 'p')

  expect(execute).toHaveBeenCalledWith({
    command: 'image.replace',
    args: { id: 'p', asset: replacement, width: 12, height: 9 },
    documentId: store.state.documentId,
  })
})

it('a picture drawn as a PNG keeps the AI label its file carries', async () => {
  // As much of a PNG as the label goes by: how it starts, and its header chunk's type.
  const drawn = new Uint8Array(33)
  drawn.set([0x89, 0x50, 0x4e, 0x47])
  drawn.set([0x49, 0x48, 0x44, 0x52], 12)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => undefined }))
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = () => ({ drawImage: () => undefined })
      convertToBlob = async () => new Blob([drawn])
    },
  )
  const label = '{"Label":"1","ContentProducer":"acme.cloud"}'
  expect(await pictureLabel(await pngOf(new Blob([`<x:AIGC>${label}</x:AIGC>`])))).toBe(label)
  expect(await pngOf(new Blob(['a photo']))).toEqual(drawn)
})
