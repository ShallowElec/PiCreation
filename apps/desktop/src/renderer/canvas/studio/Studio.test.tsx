import { builtinCommands } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, studioRecipe, type ImageParams, type Result } from '@picreation/kernel/shared/image'
import { studioDefault, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioKind } from '@picreation/plugin-api'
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
const tools = (kinds: StudioKind[], capability: 'studio-image' | 'studio-video' | 'studio-audio'): BackendInfo['models'] =>
  kinds.map((kind) => ({
    id: kind,
    backend: 'here',
    name: kind,
    tiers: [],
    creative: { studio: { kind, ...(kind === 'separate' && { audio: true as const, video: true as const }) } },
    capabilities: [capability],
  }))
const catalog: BackendInfo = {
  ...backend,
  models: [
    ...backend.models,
    ...tools(['ocr', 'retype', 'concept', 'colorize', 'fusion'], 'studio-image'),
    ...tools(['videoEdit', 'remake', 'retarget', 'spatial', 'lip'], 'studio-video'),
    ...tools(['separate'], 'studio-audio'),
  ],
}
const audio: StudioMedia = { kind: 'audio', asset: `${'a'.repeat(64)}.wav`, width: 1024, height: 256, duration: 2.25 }
const video: StudioMedia = { kind: 'video', asset: `${'c'.repeat(64)}.mp4`, width: 512, height: 320, duration: 39 / 24, fps: 24 }
const mask = { ...video, asset: `${'d'.repeat(64)}.mp4` }
const box: [number, number, number, number] = [0.2, 0.15, 0.66, 0.4]
const base = defaultRecipe(settings, backend)
const imported: ImageParams = { name: '窗户', recipe: null, results: [first], current: 0, size: 320, steps: [], outputs: {} }
async function toolbox(params = imported, result?: number, info = backend, admin = false) {
  const card = { id: 'source', type: IMAGE, params, position: { x: 0, y: 0 } }
  const other = { ...card, id: 'other', params: { ...imported, name: '灯塔', results: [second] }, position: { x: 480, y: 0 } }
  const { store, nodes, saves } = openProject(
    builtinCommands,
    { nodes: { source: card, other }, edges: {} },
    {
      settings,
      backend: info,
      envs: [],
      plugins: { plugins: [] },
      principal: { scopes: ['view', 'edit', 'run', ...(admin ? ['admin'] : [])] },
    },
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

it.each([
  [first, ['layered', 'ocr', 'retype', 'concept', 'colorize', 'fusion', 'retarget', 'spatial']],
  [video, ['track', 'videoEdit', 'remake', 'lip', 'separate']],
  [audio, ['separate']],
] as const)('filters by the actual first medium rather than the output type: %o', async (media, kinds) => {
  const { page } = await toolbox({ ...imported, results: [media] }, undefined, catalog)
  const offered = page.tagged('button').flatMap((b) => b['data-studio-tool'] ?? [])
  expect(new Set(offered)).toEqual(new Set(kinds))
})

it('explains which missing tools use CPU, need a CUDA card or require a licence without offering a run', async () => {
  const { page, store } = await toolbox(imported, undefined, { ...backend, models: [] }, true)
  expect(page.text()).toContain('PP-OCRv6 · CPU')
  expect(page.text()).toContain('NVIDIA CUDA')
  expect(page.text()).toContain('仅限非商用科研')
  expect(page.text()).toContain('30.16 GB')
  expect(page.said()).not.toContain('保存并运行')
  await page.click('前往模型库')
  expect(store.state.place).toMatchObject({ place: 'models' })
})

it('lists an audio-only local offer and its conditions without showing cloud offers or downloading it', async () => {
  const library = {
    items: [
      {
        id: 'audio',
        name: '人声提取',
        state: 'available' as const,
        kind: 'model' as const,
        capabilities: ['studio-audio' as const],
        size: 150_000_000,
        licence: { name: 'SAM', commercial: false },
      },
    ],
  }
  const info = {
    ...backend,
    models: [],
    backends: [
      { ...engine, library },
      { ...engine, library, id: 'cloud', cloud: true },
    ],
  }
  const { page, store } = await toolbox({ ...imported, results: [audio] }, undefined, info, true)
  expect(page.said().filter((s) => s === '人声提取')).toHaveLength(1)
  expect(page.text()).toContain('150 MB · SAM（非商用）')
  await page.click('人声提取')
  expect(store.state.place).toMatchObject({ place: 'models', section: 'sites' })
})

it('gets missing sound metadata before editing and preserves the recording and time cues when saving', async () => {
  const probe = vi.spyOn(api, 'studioMediaInfo').mockResolvedValue(audio)
  const { page, added } = await toolbox({ ...imported, results: [{ ...audio, duration: undefined }] }, undefined, catalog)
  await page.click('声音选区')
  expect(probe).toHaveBeenCalledWith(audio.asset)
  await page.click('在此添加标记')
  expect(page.text()).toContain('请填写全局提示词')
  await page.type('全局提示词', 'footsteps')
  await page.click('撤销修改')
  expect(page.valueOf('全局提示词')).toBe('')
  await page.click('重做修改')
  await page.click('另存为新卡')
  expect(added()?.recipe).toMatchObject({
    output: 'audio',
    prompt: 'footsteps',
    duration: audio.duration,
    creation: { studio: { spec: { kind: 'separate', visual: 'none', anchors: [{ start: 0, end: 1, positive: true }] }, media: [audio] } },
  })
})

it.each([
  ['视频局部重绘', { kind: 'videoEdit', mode: 'paint' }],
  ['声音选区', { kind: 'separate', visual: 'video' }],
] as const)('hands the original clip and exact tracked mask of an older result to %s', async (title, spec) => {
  const recipe = studioRecipe(
    base,
    'track',
    {
      media: [video],
      spec: { kind: 'track', effect: 'blur', amount: 0.5, points: [{ frame: 0, x: 0.1, y: 0.5, positive: true }] },
    },
    '',
    catalog,
  )
  const tracked = {
    ...video,
    asset: `${'e'.repeat(64)}.mp4`,
    made: { recipe, inputs: [] },
    tracking: {
      mask,
      points: [
        { t: 0, x: 0, y: 0 },
        { t: 1, x: 1, y: 1 },
      ],
    },
  }
  const { page, added } = await toolbox({ ...imported, results: [tracked, first], current: 1 }, 0, catalog)
  await page.click('查看追踪蒙版')
  await page.click(`用原片和蒙版 · ${title}`)
  await page.type('全局提示词', 'footsteps')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ media: [video, mask], spec })
})

it('seeds OCR from the source text and carries the selected corrected line and its box to a fresh retype recipe', async () => {
  const quoted = { ...first, made: { recipe: { ...base, prompt: '海报上写着“初秋”' }, inputs: [] } }
  const proof = await toolbox({ ...imported, results: [quoted] }, undefined, catalog)
  await proof.page.click('文字校对')
  expect(proof.page.valueOf('预期文字')).toBe('初秋')
  await proof.page.click('另存为新卡')
  const recipe = proof.added()!.recipe!
  const result = { ...second, made: { recipe, inputs: [], note: '文字不符' }, studioData: { lines: [{ box, text: '初狄', score: 0.94 }] } }
  const { page, added } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  expect(page.text()).toContain('结果说明：文字不符')
  await page.click('识别文字 · 1 行')
  await page.click('改写第 1 行')
  expect(page.valueOf('新文字 1')).toBe('初秋')
  await page.type('新文字 1', '早秋')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ media: [second], spec: { kind: 'retype', edits: [{ box, text: '早秋' }] } })
})

function made(studio: Studio) {
  return { recipe: studioRecipe(base, studio.spec.kind, studio, studio.spec.kind === 'separate' ? 'footsteps' : '', catalog), inputs: [] }
}

it('plays all three recordings and saves just the residual as an independent card', async () => {
  const target = { ...audio, asset: `${'b'.repeat(64)}.wav` }
  const residual = { ...audio, asset: `${'c'.repeat(64)}.wav` }
  const result = { ...target, made: made(studioDefault('separate', audio)), extras: [residual] }
  const { page, added } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('试听分离结果')
  expect(page.tagged('audio').map((a) => a.src)).toEqual([audio, target, residual].map((m) => expect.stringContaining(m.asset)))
  expect(page.tagged('div').filter((d) => d['aria-label'] === '声音波形')).toHaveLength(3)
  await page.click('剩余声音另存为新卡')
  expect(added()).toMatchObject({ name: '剩余声音', results: [residual], recipe: null })
})

it('exposes each instance mask by its layer number in the project picker even if masks are identical', async () => {
  const result: Result = {
    ...first,
    made: made({ spec: { kind: 'concept', query: 'car', limit: 2, threshold: 0.5 }, media: [second] }),
    extras: [image('d'), image('d')],
    studioData: {
      instances: [
        { score: 0.7, box },
        { score: 0.8, box },
      ],
    },
  }
  const { page } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('主体蒙版 · 2 个')
  await page.click('预览主体蒙版 2')
  expect(page.text()).toContain('置信度 80%')
  await page.click('返回工具列表')
  await page.click('更换创作素材')
  await page.click('选择素材：窗户 · 主体蒙版 2')
  expect(page.tagged('img').find((i) => i.alt === '创作素材')?.src).toContain(image('d').asset)
})

it('pairs every depth image with the matching camera and saves the selected view, not the video', async () => {
  const camera = (n: number) => ({ intrinsics: [n, 0, 256, 0, n, 160, 0, 0, 1], extrinsics: [1, 0, 0, n, 0, 1, 0, 0, 0, 0, 1, 0] })
  const result = {
    ...video,
    extras: [image('c'), image('d')],
    studioData: { cameras: [camera(500), camera(710)] },
    made: made({ ...studioDefault('spatial', first), media: [first, second] }),
  }
  const { page, added } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('深度图与相机 · 2 个视角')
  await page.click('预览视角 2 深度图')
  expect(page.text()).toContain('710  0  256')
  expect(page.text()).toContain('1  0  0  710')
  await page.click('视角 2 深度图另存为新卡')
  expect(added()?.results).toEqual([image('d')])
})

it('numbers the first colored frame as the main result and refuses to save a removed attachment', async () => {
  const result = {
    ...image('e'),
    extras: [image('f')],
    made: made({ ...studioDefault('colorize', first), media: [first, second, image('c'), image('d')] }),
  }
  const { page, store, saves } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('上色结果 · 2 帧')
  await page.click('预览上色帧 2')
  expect(page.tagged('img').find((i) => i.alt === '上色帧 2')?.src).toContain(image('f').asset)
  const { doc } = store.state
  await page.settle(() => store.set({ doc: { ...doc, nodes: { ...doc.nodes, source: { ...doc.nodes.source!, params: imported } } } }))
  await page.click('上色帧 2另存为新卡')
  expect(saves).not.toHaveBeenCalled()
  expect(page.text()).toContain('原结果已更改')
})
