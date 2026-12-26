import { builtinCommands } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, studioRecipe, type ImageParams } from '@picreation/kernel/shared/image'
import { studioDefault, type StudioMedia } from '@picreation/kernel/shared/studio'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { StudioButton, StudioShell } from './Studio'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
beforeEach(() => {
  vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const image = (letter: string): StudioMedia => ({ kind: 'image', asset: letter.repeat(64) + '.png', width: 512, height: 320 })
const first = image('a'),
  second = image('b')
const settings = { model: '', tier: '', width: 512, height: 512, count: 1 }
const engine = {
  id: 'here',
  name: '本机',
  plugin: 'tools',
  local: true as const,
  ready: true,
  offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
}
const backend: BackendInfo = {
  backends: [engine, { ...engine, id: 'away', cloud: true }],
  runsOn: {},
  models: [
    {
      id: 'split',
      name: '本地拆层',
      backend: 'here',
      tiers: [],
      creative: { studio: { kind: 'layered' } },
      capabilities: ['studio-image'],
    },
    { id: 'other', name: '其他', backend: 'away', tiers: [], creative: { studio: { kind: 'annotate' } }, capabilities: ['references'] },
    { id: 'track', name: '追踪', backend: 'here', tiers: [], creative: { studio: { kind: 'track' } }, capabilities: ['studio-video'] },
  ],
}
const base = defaultRecipe(settings, backend)
const imported: ImageParams = { name: '窗户', recipe: null, results: [first], current: 0, size: 320, steps: [], outputs: {} }
async function toolbox(params = imported, result?: number) {
  const card = { id: 'source', type: IMAGE, params, position: { x: 0, y: 0 } }
  const other = { ...card, id: 'other', params: { ...imported, name: '灯塔', results: [second] }, position: { x: 480, y: 0 } }
  const { store, nodes, saves } = openProject(
    builtinCommands,
    { nodes: { source: card, other }, edges: {} },
    { settings, backend, envs: [], plugins: { plugins: [] }, principal: { scopes: ['view', 'edit', 'run'] } },
  )
  const page = mount(
    <>
      <StudioButton store={store} id="source" {...(result !== undefined && { result })} />
      <StudioShell store={store} />
    </>,
  )
  await page.click('创作工具箱')
  const added = () => readImage(Object.values(nodes()).find((n) => n.id !== 'source' && n.id !== 'other'))
  return { page, store, added, saves }
}

it('offers only local tools for the displayed medium and saves the chosen canvas input on its own card', async () => {
  const { page, store, added } = await toolbox()
  expect(page.said().filter((name) => ['批注改图', '生成式拆层', '视频追踪'].includes(name))).toEqual(['生成式拆层'])
  await page.click('生成式拆层')
  await page.fire('change', '目标图层数', {}, { value: '7' })
  await page.click('更换拆层原图')
  await page.click('选择素材：灯塔')
  await page.click('撤销修改')
  const preview = () => page.tagged('img').find((i) => i.alt === '拆层原图')?.src
  expect(preview()).toContain(first.asset)
  await page.click('重做修改')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toEqual({ spec: { kind: 'layered', layers: 7, resolution: 640 }, media: [second] })
  expect(store.state.doc.edges).toEqual({})
  expect(readImage(store.state.doc.nodes.source)?.recipe).toBeNull()
})

it('reuses the selected historical result’s original inputs, not its composite or the current recipe', async () => {
  const original = studioRecipe(base, 'split', studioDefault('layered', first), '傍晚', backend)
  const current = studioRecipe(base, 'split', studioDefault('layered', second), '清晨', backend)
  const composite = image('d')
  const results = [original, current].map((recipe) => ({ ...composite, made: { recipe, inputs: [] } }))
  const { page, added } = await toolbox({ ...imported, recipe: current, results, current: 1 }, 0)
  await page.click('复用结果配方')
  expect(page.valueOf('全局提示词')).toBe('傍晚')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio?.media).toEqual([first])
})

it('does not overwrite a recipe before edits, after undo, or after another editor changes it', async () => {
  const recipe = studioRecipe(base, 'split', studioDefault('layered', first), '傍晚', backend)
  const { page, store, saves } = await toolbox({ ...imported, recipe, results: [] })
  await page.click('编辑当前配方')
  const disabled = () => 'disabled' in page.tagged('button')[page.said().indexOf('更新配方')]!
  expect(disabled()).toBe(true)
  await page.type('全局提示词', '光线柔和')
  expect(disabled()).toBe(false)
  await page.click('撤销修改')
  expect(disabled()).toBe(true)
  await page.click('重做修改')
  const { doc } = store.state
  const source = doc.nodes.source!
  await page.settle(() =>
    store.set({
      doc: {
        ...doc,
        nodes: { ...doc.nodes, source: { ...source, params: { ...source.params, recipe: { ...recipe, prompt: '另一处的编辑' } } } },
      },
    }),
  )
  expect(disabled()).toBe(true)
  await page.click('更新配方')
  expect(saves).not.toHaveBeenCalled()
})

it('never enables running from a stale successful preflight after the new plan failed', async () => {
  vi.useFakeTimers()
  const pending = Promise.withResolvers<{ ok: true }>()
  vi.mocked(api.checkNew).mockReturnValueOnce(pending.promise).mockResolvedValue({ ok: false, reason: '显存不足' })
  const { page } = await toolbox()
  await page.click('生成式拆层')
  await page.settle(() => {
    vi.runAllTimers()
  })
  await page.type('全局提示词', '日落')
  await page.settle(() => {
    vi.runAllTimers()
    pending.resolve({ ok: true })
  })
  expect(page.text()).toContain('显存不足')
  expect(page.tagged('button')[page.said().indexOf('保存并运行')]).toHaveProperty('disabled')
})
