import { pictureLabel } from '@picreation/kernel/shared/aiLabel'
import type { BackendInfo, PictureInfo, Session } from '@picreation/kernel/shared/api'
import { SOURCE_BYTES } from '@picreation/kernel/shared/calls/assets'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { TEXT } from '@picreation/kernel/shared/text'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { toast } from '../toast'
import { undo } from './commands'
import * as files from './files'
import { applyMap, giveUp, importPictures, pngOf, replacePicture } from './incoming'
import { createText } from './text'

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
const session = {
  document: { nodes: {}, edges: {} },
  rev: 0,
  history: {},
  runs: [],
  backend,
  project: { dir: '/a' },
  principal: { id: 'me' },
}
const page = () => new Store(session as unknown as Session, { state: 'idle' })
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

it('a dropped file no importer reads adds nothing, and its card says so with nothing to try again', async () => {
  vi.spyOn(api, 'jsonRecipe').mockResolvedValue(null)
  const execute = vi.spyOn(api, 'execute')
  const store = page()

  expect(await importPictures(store, dropped('{"notes":[]}'), { at: { x: 0, y: 0 } })).toEqual([])
  expect([execute.mock.calls, store.state.arriving.map((a) => a.notMade)]).toEqual([[], [{ message: '不是 ComfyUI 工作流' }]])
})

const picture = (name: string) => ({ file: new File([name], `${name}.png`, { type: 'image/png' }) })
/** A page that finds each picture 640 × 320, and a kernel that stores each, as its asset names it. */
function importing() {
  vi.stubGlobal(
    'Image',
    class {
      onload?: () => void
      naturalWidth = 640
      naturalHeight = 320
      set src(_: string) {
        queueMicrotask(() => this.onload?.())
      }
    },
  )
  const stored = vi.spyOn(api, 'importImage').mockImplementation(async (bytes) => new TextDecoder().decode(bytes))
  vi.spyOn(api, 'pictureInfo').mockResolvedValue({ width: 640, height: 320, recipe: null } as PictureInfo)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['n'] } })
  const store = page()
  // The page has what the kernel answers with.
  store.set({ rev: 1 })
  /** The files each command puts on the canvas. */
  const pasted = () =>
    execute.mock.calls.map(([{ args }]) => (args as { nodes: { params: { name: string } }[] }).nodes.map((n) => n.params.name))
  return { store, stored, execute, pasted }
}
it('keeps the editable source on the new PNG and replaces only the target’s control line in one undoable edit', async () => {
  const { store, stored, execute } = importing()
  const recipe = defaultRecipe({ model: '', tier: '', width: 768, height: 512, count: 1 }, backend)
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const to = { id: 'to', type: IMAGE, position: { x: 0, y: 0 }, params }
  const still = 'a'.repeat(64) + '.png'
  const from = { ...to, id: 'from', params: { ...params, recipe: null, results: [{ asset: still, width: 512, height: 512 }] } }
  const line = { id: 'line', from: { node: 'from', port: 'image' }, to: { node: 'to', port: 'control' } }
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit'] }, doc: { nodes: { to, from }, edges: { line } } })
  const asset = 'b'.repeat(64) + '.png'
  stored.mockResolvedValueOnce(asset)
  const control = { ...recipe.control, kind: 'lineart' }
  const drawing = {
    kind: 'lineart' as const,
    base: 'c'.repeat(64) + '.png',
    strokes: [{ points: [{ x: 0.4, y: 0.1 }], diameter: 0.1, erase: true }],
  }
  await applyMap(store, 'to', recipe, { key: 'line', still }, picture('线稿').file, control, drawing)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'canvas.paste',
    args: {
      nodes: [{ params: { recipe: null, results: [{ asset, width: 768, height: 512, drawing }] } }],
      edges: [{ to: 'to', port: 'control', replace: 'line', control }],
    },
  })
})

it('does not attach a map to another document if the project switches during import', async () => {
  const { store, stored, execute } = importing()
  const recipe = defaultRecipe({ model: '', tier: '', width: 768, height: 512, count: 1 }, backend)
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const to = { id: 'to', type: IMAGE, position: { x: 0, y: 0 }, params }
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit'] }, doc: { nodes: { to }, edges: {} } })
  stored.mockImplementationOnce(async () => {
    store.set({ documentId: 'another' })
    return 'b'.repeat(64) + '.png'
  })
  await expect(applyMap(store, 'to', recipe, undefined, picture('轮廓').file, recipe.control)).rejects.toThrow('未应用构图')
  expect(execute).not.toHaveBeenCalled()
})

it('never replaces another person’s control map when an upload finishes late', async () => {
  const { store, stored, execute } = importing()
  const recipe = defaultRecipe({ model: '', tier: '', width: 768, height: 512, count: 1 }, backend)
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const card = { id: 'to', type: IMAGE, position: { x: 0, y: 0 }, params }
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit'] }, doc: { nodes: { to: card }, edges: {} } })
  stored.mockImplementationOnce(async () => {
    const mine = { id: 'line', from: { node: 'other', port: 'image' }, to: { node: 'to', port: 'control' } }
    store.set({ doc: { nodes: { to: card, other: { ...card, id: 'other' } }, edges: { line: mine } } })
    return '0'.repeat(64) + '.png'
  })
  await expect(applyMap(store, 'to', recipe, undefined, picture('轮廓').file, recipe.control)).rejects.toThrow('构图已更改')
  expect(execute).not.toHaveBeenCalled()
})
const at = { at: { x: 0, y: 0 } }
it('imports a local clip with its measured frame rate, without sending it through picture decoding', async () => {
  const { store, execute, stored } = importing()
  const video = { kind: 'video' as const, asset: 'c'.repeat(64) + '.mp4', width: 640, height: 352, fps: 29.97, duration: 3.23 }
  vi.spyOn(api, 'importMedia').mockResolvedValue(video.asset)
  vi.spyOn(api, 'studioMediaInfo').mockResolvedValue(video)
  await importPictures(store, [{ file: new File(['clip'], '灯塔.mp4', { type: 'video/mp4' }) }], at)
  expect(stored).not.toHaveBeenCalled()
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'canvas.paste',
    args: { nodes: [{ params: { name: '灯塔', recipe: null, results: [video] } }] },
  })
})
it.each([
  ['wav', 'audio/wav'],
  ['mp3', ''],
])('imports .%s into a sound card, never into an image port', async (ext, type) => {
  const { store, execute, stored } = importing()
  const audio = { kind: 'audio' as const, asset: `${'d'.repeat(64)}.${ext}`, width: 1024, height: 256, duration: 2.75 }
  const upload = vi.spyOn(api, 'importMedia').mockResolvedValue(audio.asset)
  vi.spyOn(api, 'studioMediaInfo').mockResolvedValue(audio)
  const sources = [{ file: new File(['sound'], `脚步.${ext}`, { type }) }]
  expect(await importPictures(store, sources, { into: 'p', role: 'reference' })).toEqual([])
  expect(upload).not.toHaveBeenCalled()
  await importPictures(store, sources, at)
  expect(stored).not.toHaveBeenCalled()
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'canvas.paste',
    args: { nodes: [{ params: { name: '脚步', recipe: null, results: [audio] } }], edges: [] },
  })
})

/** Has the canvas of `store` show the pictures `ids`, as made of files. */
function stands(store: Store, ids: string[]) {
  const { doc } = store.state
  const params = { name: '雨夜', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const nodes = Object.fromEntries(ids.map((id) => [id, { id, type: IMAGE, position: { x: 0, y: 0 }, params }]))
  store.set({ doc: { ...doc, nodes: { ...doc.nodes, ...nodes } } })
}

it('a dropped picture stands on a card in its own shape while it is stored, and the picture then goes just there', async () => {
  const { store, stored, execute } = importing()
  const answer = Promise.withResolvers<string>()
  stored.mockReturnValue(answer.promise)
  const made = importPictures(store, [picture('雨夜')], at)
  const first = store.state.arriving.map((a) => [a.name, a.src?.startsWith('blob:')])
  await vi.waitFor(() => expect(store.state.arriving[0]?.shape).toEqual({ width: 640, height: 320 }))
  const { rect } = store.state.arriving[0]!
  answer.resolve('a')
  await made
  expect([first, rect.w / rect.h]).toEqual([[['雨夜', true]], 2])
  expect(execute.mock.calls[0]?.[0].args).toMatchObject({ nodes: [{ position: { x: rect.x, y: rect.y } }] })
  await vi.waitFor(() => expect(store.state.arriving).toEqual([]))
})

it('one of several files that cannot be stored says why on its card, without the others, and comes in once asked for again', async () => {
  const { store, stored, pasted } = importing()
  stored.mockRejectedValueOnce(new KernelError('unavailable', '磁盘空间不足'))
  const again = vi.fn()
  await importPictures(store, [picture('雨夜'), picture('海边')], at, undefined, again)
  await vi.waitFor(() => expect(store.state.arriving.map((a) => [a.name, a.notMade?.message])).toEqual([['雨夜', '磁盘空间不足']]))
  store.state.arriving[0]!.notMade!.retry!()
  await again.mock.calls[0]![0]
  expect(pasted()).toEqual([['海边'], ['雨夜']])
})

it('files whose answer was lost are asked for again in the same words, so that none comes in twice', async () => {
  const { store, execute } = importing()
  execute.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch'))
  const again = vi.fn()
  await importPictures(store, [picture('雨夜'), picture('海边')], at, undefined, again)
  store.state.arriving[0]!.notMade!.retry!()
  await again.mock.calls[0]![0]
  const [first, ...rest] = execute.mock.calls.map(([request]) => request)
  expect(rest).toEqual([first, first])
})

it('a file closed since the answer for it and another was lost is taken off again, if the retry finds it had come in', async () => {
  const { store, execute } = importing()
  execute.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch'))
  execute.mockResolvedValue({ ok: true, rev: 1, result: { ids: ['n', 'm'] } })
  await importPictures(store, [picture('雨夜'), picture('海边')], at)
  giveUp(store, store.state.arriving[0]!.key)
  stands(store, ['n', 'm'])
  store.state.arriving[0]!.notMade!.retry!()
  await vi.waitFor(() => expect(execute.mock.calls[3]?.[0]).toMatchObject({ command: 'node.delete', args: { ids: ['n'] } }))
  expect(execute.mock.calls[2]).toEqual(execute.mock.calls[0])
})

it('files refused are asked for again without the one closed since', async () => {
  const { store, execute, pasted } = importing()
  execute.mockResolvedValueOnce({ ok: false, code: 'denied', message: '', rev: 1 })
  await importPictures(store, [picture('雨夜'), picture('海边')], at)
  giveUp(store, store.state.arriving[0]!.key)
  store.state.arriving[0]!.notMade!.retry!()
  await vi.waitFor(() => expect(pasted()).toEqual([['雨夜', '海边'], ['海边']]))
})

it('files whose answer was lost, and which were deleted before the retry, stay on their cards, which say so', async () => {
  const { store, execute } = importing()
  execute.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new TypeError('Failed to fetch'))
  await importPictures(store, [picture('雨夜')], at)
  store.state.arriving[0]!.notMade!.retry!()
  await vi.waitFor(() => expect(store.state.arriving[0]?.notMade?.message).toBe('图片已被删除，请重试'))
  store.state.arriving[0]!.notMade!.retry!()
  const [first, , , another] = execute.mock.calls.map(([request]) => request)
  expect([another?.args, another?.id === first?.id]).toEqual([first?.args, false])
})

it('a file goes on coming in, line and all, over a restart of the kernel, which gives the project a new document id', async () => {
  const { store, stored, execute } = importing()
  const recipe = { ...defaultRecipe({ model: '', tier: '', width: 64, height: 64, count: 1 }, backend, '灯塔'), model: 'm' }
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const into = { id: 'p', type: IMAGE, position: { x: 900, y: 0 }, params }
  const takes = { id: 'm', name: 'm', backend: 'b', tiers: [''], capabilities: ['text-to-image', 'references'] }
  store.set({ doc: { nodes: { p: into }, edges: {} }, backend: { ...backend, models: [takes] } as unknown as BackendInfo })
  const answer = Promise.withResolvers<string>()
  stored.mockReturnValue(answer.promise)
  const made = importPictures(store, [picture('雨夜')], { into: 'p', role: 'reference' })
  store.set({ documentId: 'anew' })
  stands(store, ['n'])
  execute.mockImplementationOnce(async () => {
    // And once more as it answers.
    store.set({ documentId: 'once more' })
    return { ok: true, rev: 1, result: { ids: ['n'] } }
  })
  answer.resolve('a')
  expect(await made).toEqual(['n'])
  expect(execute.mock.calls.map(([request]) => request)).toMatchObject([
    { command: 'canvas.paste', args: { nodes: [{ params: { name: '雨夜' } }] } },
    { command: 'edge.connect', args: { from: { node: 'n' }, to: { node: 'p', port: 'reference' } } },
  ])
})

const text = { id: 't', type: TEXT, position: { x: 0, y: 900 }, params: { name: '提示词片段 1', text: '' } }
/** Whether 撤销, pressed now, undoes at once, rather than wait for what is on its way. */
async function undoesAtOnce(store: Store): Promise<boolean> {
  const undoing = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'nothing_to_undo', message: '', rev: 0 })
  const pressed = undo(store)
  // All it does by itself, it has done by the next task.
  await new Promise((resolve) => setTimeout(resolve))
  const { length } = undoing.mock.calls
  store.set({ arriving: [], added: [] })
  await pressed
  return length > 0
}

it.each<[string, (store: Store) => unknown]>([
  ['a file', (store) => importPictures(store, [picture('雨夜')], at)],
  ['a text', (store) => createText(store, { x: 0, y: 900 })],
])('撤销 waits for a file dropped after %s that has come meanwhile', async (_, first) => {
  const { store, stored, execute } = importing()
  const answer = Promise.withResolvers<void>()
  execute.mockImplementationOnce(() =>
    answer.promise.then(() => {
      store.set({ doc: { nodes: { n: { ...text, id: 'n' } }, edges: {} }, history: { undoRev: 1 } })
      return { ok: true, rev: 1, result: { ids: ['n'] } }
    }),
  )
  first(store)
  await vi.waitFor(() => expect(execute).toHaveBeenCalled())
  stored.mockReturnValue(new Promise(() => undefined))
  void importPictures(store, [picture('海边')], at)
  answer.resolve()
  await vi.waitFor(() => expect(store.state.history.undoRev).toBe(1))
  await vi.waitFor(() => expect(store.state.arriving.map((a) => a.name)).toEqual(['海边']))
  expect(await undoesAtOnce(store)).toBe(false)
})

it('撤销 does not wait for a file still being read once a text added after it stands', async () => {
  const { store, stored, execute } = importing()
  stored.mockReturnValue(new Promise(() => undefined))
  void importPictures(store, [picture('海边')], at)
  execute.mockImplementationOnce(async () => {
    store.set({ history: { undoRev: 1 } })
    return { ok: true, rev: 1, result: { id: 't' } }
  })
  store.set({ doc: { nodes: { t: text }, edges: {} } })
  createText(store, { x: 0, y: 900 })
  await vi.waitFor(() => expect(store.state.added[0]?.id).toBe('t'))
  expect(await undoesAtOnce(store)).toBe(true)
})

it('撤销 waits for a file asked for again after a later step', async () => {
  const { store, stored } = importing()
  stored.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockReturnValue(new Promise(() => undefined))
  await importPictures(store, [picture('海边')], at)
  store.set({ history: { undoRev: 4 } })
  store.state.arriving[0]!.notMade!.retry!()
  expect(await undoesAtOnce(store)).toBe(false)
})

it('files dropped by one person do not come in for the next who signs in', async () => {
  const { store, stored, pasted } = importing()
  const answer = Promise.withResolvers<string>()
  stored.mockReturnValue(answer.promise)
  const made = importPictures(store, [picture('雨夜')], at)
  // As the store does then.
  store.set({ arriving: [] })
  answer.resolve('a')
  expect([await made, pasted()]).toEqual([[], []])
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
