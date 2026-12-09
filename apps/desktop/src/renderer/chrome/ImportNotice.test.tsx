import type { BackendInfo, ImportReport, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type Recipe } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { ImportNotice } from './ImportNotice'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const SDXL = `sha256:${'a'.repeat(64)}`

/** This machine runs `models`, on one backend, or nothing. */
const offering = (models: string[]): BackendInfo =>
  ({
    models: models.map((id) => ({ id, name: id.toUpperCase(), backend: 'local', tiers: [], capabilities: ['text-to-image'] })),
    backends: [
      {
        id: 'local',
        name: '本机',
        plugin: 'local',
        ready: true,
        offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
      },
    ],
    runsOn: {},
  }) as unknown as BackendInfo

const recipe = (model: string): Recipe => ({
  ...defaultRecipe({ model, tier: '', width: 512, height: 512, count: 1 }, offering([]), '灯塔'),
  model,
})

/** The sample board's three pictures, two of them of the model this machine lacks, on a machine that runs `runs`. */
function sample(runs: string[]) {
  const picture = (id: string, model: string) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe: recipe(model), results: [], current: 0, size: 320 },
  })
  const nodes = [picture('a', SDXL), picture('b', SDXL), picture('c', 'other')]
  return new Store(
    {
      project: { name: '示例项目', dir: '/projects/sample' },
      document: { nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: {} },
      rev: 0,
      runs: [],
      backend: offering(runs),
      settings: { model: 'mine', tier: '', width: 512, height: 512, count: 1 },
      models: { models: [] },
      preferences: {},
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
}

const report: ImportReport = {
  dir: '/projects/sample',
  name: '示例项目',
  pictures: 3,
  models: [
    { ref: SDXL, name: 'SDXL base', kind: 'model', sources: ['https://huggingface.co/stabilityai/sdxl'], present: false },
    { ref: 'other', name: 'Other', kind: 'model', sources: [], present: true },
  ],
  plugins: [],
}

it('names each missing model on one line with one action, which puts the default model in its place in one step', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(<ImportNotice store={sample(['mine'])} report={report} close={() => undefined} />)
  await page.settle()
  expect(page.text()).toContain('缺 1 项')
  expect(page.text()).toContain('SDXL base')
  expect(page.said()).toEqual(['关闭', '换成默认模型'])
  await page.click('换成默认模型')
  const swapped = (id: string) => ({ id, recipe: expect.objectContaining({ model: 'mine' }) })
  expect(execute.mock.calls).toEqual([[{ command: 'image.setRecipes', args: { items: [swapped('a'), swapped('b')] } }]])
})

it('leads to the 模型库 for a missing model when nothing here can run a picture', async () => {
  const page = mount(<ImportNotice store={sample([])} report={report} close={() => undefined} />)
  await page.settle()
  expect(page.said()).toEqual(['关闭', '在模型库中查看'])
})
