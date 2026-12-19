import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { SOURCE_BYTES } from '@picreation/kernel/shared/calls/assets'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { toast } from '../toast'
import { importPictures } from './incoming'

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
