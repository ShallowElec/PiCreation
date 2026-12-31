import { builtinCommands } from '@picreation/core'
import { assetUrl, type BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, studioRecipe, type ImageParams, type Result } from '@picreation/kernel/shared/image'
import { newScene } from '@picreation/kernel/shared/scene3d'
import { studioDefault, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioKind } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as files from '../../actions/files'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { Starters } from '../Starters'
import { MediaPicker } from './fields'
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
    creative: { studio: { kind, ...((kind === 'separate' || kind === 'align') && { audio: true as const, video: true as const }) } },
    capabilities: kind === 'grade' ? ['studio-image', 'studio-video'] : [capability],
  }))
const catalog: BackendInfo = {
  ...backend,
  models: [
    ...backend.models,
    ...tools(['ocr', 'retype', 'concept', 'colorize', 'fusion', 'ink', 'vector', 'grade', 'tryon', 'manga'], 'studio-image'),
    ...tools(['videoEdit', 'remake', 'retarget', 'spatial', 'lip', 'pins', 'matte', 'clean', 'tween', 'keyer'], 'studio-video'),
    ...tools(['separate', 'align', 'voice'], 'studio-audio'),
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
  await page.click('复用结果参数')
  expect(page.valueOf('全局提示词')).toBe('傍晚')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio?.media).toEqual([first])
})

const models3d: BackendInfo = {
  ...backend,
  models: [
    ...backend.models,
    ...tools(['model3d'], 'studio-image'),
    { ...tools(['scene3d'], 'studio-image')[0]!, capabilities: ['studio-image', 'studio-video'] },
  ],
}
const model = { ...image('3'), width: 768, height: 768, mesh: `${'c'.repeat(64)}.glb` }
const movie = { ...video, asset: `${'d'.repeat(64)}.webm`, width: 768, height: 768, duration: 3, fps: 12 }
const assembled = { ...movie, poster: image('e').asset, mesh: `${'d'.repeat(64)}.glb` }

function stage() {
  const spec = newScene()
  spec.output = 'video'
  spec.camera.orbit = 130
  spec.objects[0]!.name = '木船'
  spec.objects[0]!.material.texture = 1
  const studio = { spec, media: [model, first] }
  const previous = studioRecipe(base, 'scene3d', studio, '', models3d)
  const current = studioRecipe(base, 'model3d', studioDefault('model3d', second), '', models3d)
  const results = [
    { ...assembled, made: { recipe: previous, inputs: [] } },
    { ...model, made: { recipe: current, inputs: [] } },
  ]
  return { studio, picture: { ...imported, recipe: current, results, current: 1 } }
}

it('offers modeling, not a scene, on an ordinary image and keeps the original picture in the recipe', async () => {
  const { page, added } = await toolbox(imported, undefined, models3d)
  expect(page.said()).not.toContain('三维场景')
  await page.click('图片建模')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ spec: { kind: 'model3d' }, media: [first] })
})

it('distinguishes local engines offering the same model without repeating an identical name', async () => {
  const model = { ...tools(['model3d'], 'studio-image')[0]!, name: 'TripoSR 图片建模' }
  const { page } = await toolbox(imported, undefined, {
    backends: [
      { ...engine, name: model.name },
      { ...engine, id: 'other', name: '另一引擎' },
    ],
    models: [model, { ...model, backend: 'other' }],
    runsOn: { [model.id]: engine.id },
  })
  await page.click('图片建模')
  expect(page.text()).not.toContain('TripoSR 图片建模 · TripoSR 图片建模')
  expect(page.text()).toContain('TripoSR 图片建模 · 另一引擎')
  await page.fire('change', '本地模型', {}, { value: page.tagged('option')[1]!.value })
  expect(page.said()).toContain('设为本机运行')
})

function reconstructionCatalog(missing: string[] = []): BackendInfo {
  const models = (['pixal3d', 'trellis2'] as const).map((reconstruction) => ({
    ...tools(['model3d'], 'studio-image')[0]!,
    id: `studio:${reconstruction}`,
    name: reconstruction === 'trellis2' ? 'TRELLIS.2' : 'Pixal3D',
    creative: { studio: { kind: 'model3d' as const, reconstruction } },
    ...(missing.includes(reconstruction) && { lacking: ['模型权重'] }),
  }))
  return { ...models3d, models: [...models3d.models, ...models] }
}

it.each([
  { missing: [], expected: 'studio:trellis2' },
  { missing: ['trellis2'], expected: 'studio:pixal3d' },
  { missing: ['trellis2', 'pixal3d'], expected: 'model3d' },
])('offers one modeling tool and starts with $expected when $missing are unavailable', async ({ missing, expected }) => {
  const { page, added } = await toolbox(imported, undefined, reconstructionCatalog(missing))
  expect(page.said().filter((name) => name === '图片建模')).toEqual(['图片建模'])
  await page.click('图片建模')
  await page.click('另存为新卡')
  const recipe = added()?.recipe
  expect(recipe?.model).toBe(expected)
  expect(recipe?.creation?.studio?.spec).toMatchObject(expected === 'model3d' ? { resolution: 128 } : { texture: 2048, fill: 1 / 1.1 })
})

it('undoes incompatible model changes in one step and keeps crop and texture when moving between PBR models', async () => {
  const { page, added } = await toolbox(imported, undefined, reconstructionCatalog())
  await page.click('图片建模')
  const choose = (index: number) => page.fire('change', '本地模型', {}, { value: page.tagged('option')[index]!.value })
  await choose(2)
  await page.click('保留背景')
  await page.click('顶点色')
  await choose(0)
  expect(page.said()).not.toContain('保留背景')
  expect(page.said()).not.toContain('512')
  expect(page.said()).not.toContain('顶点色')
  await page.click('撤销修改')
  expect(String(page.tagged('button')[page.said().indexOf('顶点色')]?.['aria-checked'])).toBe('true')
  await page.click('重做修改')
  await page.type('主体占比数值', '72')
  await page.press('主体占比数值', 'Enter')
  await page.click('1024')
  await choose(1)
  await page.click('另存为新卡')
  expect(added()?.recipe).toMatchObject({
    model: 'studio:pixal3d',
    creation: { studio: { media: [first], spec: { kind: 'model3d', background: 'remove', resolution: 1024, texture: 1024, fill: 0.72 } } },
  })
})

it.each(['编辑原场景', '用模型新建场景'])('uses the selected historical movie for %s, not the current model or recipe', async (action) => {
  const { studio, picture } = stage()
  const { page, added } = await toolbox(picture, 0, models3d)
  expect(page.said()).toContain('三维场景')
  expect(page.said()).not.toContain('图片建模')
  await page.click('查看 3D 模型')
  await page.click(action)
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toEqual(action === '编辑原场景' ? studio : { spec: newScene(), media: [assembled] })
})

it('reopens a historical model on its source photo rather than the mesh preview', async () => {
  const { picture } = stage()
  const { page, added } = await toolbox({ ...picture, recipe: picture.results[0]!.made.recipe, current: 0 }, 1, models3d)
  await page.click('查看 3D 模型')
  await page.click('重新建模')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ spec: { kind: 'model3d' }, media: [second] })
})

it('uses the active local engine for a model even when a cloud copy comes first in the catalog', async () => {
  const cloud = { ...models3d.models.find((m) => m.id === 'scene3d')!, backend: 'away' }
  const info = { ...models3d, models: [cloud, ...models3d.models], runsOn: { scene3d: 'here' } }
  const { page, added } = await toolbox(stage().picture, 1, info)
  await page.click('三维场景')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ spec: { kind: 'scene3d' }, media: [model] })
})

it('resets the draft when another history entry opens the same editor on this visit', async () => {
  const { studio, picture } = stage()
  const { page, store, added } = await toolbox(picture, 1, models3d)
  await page.click('三维场景')
  await page.settle(() => store.set({ studio: { id: 'source', result: 0, reuse: true } }))
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toEqual(studio)
})

it('exports the historical GLB and keeps its video, poster and model together on an independent card', async () => {
  const download = vi.spyOn(files, 'download').mockImplementation(() => undefined)
  const { page, added } = await toolbox(stage().picture, 0, models3d)
  await page.click('查看 3D 模型')
  await page.click('导出 GLB')
  expect(download).toHaveBeenCalledExactlyOnceWith(assetUrl(assembled.mesh), expect.stringMatching(/\.glb$/))
  await page.click('模型另存为新卡')
  expect(added()?.recipe).toBeNull()
  expect(added()?.results).toEqual([assembled])
})

it('does not save a scene if the model is replaced underneath an identical preview', async () => {
  const { page, store, saves } = await toolbox({ ...imported, results: [model] }, undefined, models3d)
  await page.click('三维场景')
  const { doc } = store.state
  const params = { ...imported, results: [{ ...model, mesh: assembled.mesh }] }
  await page.settle(() => store.set({ doc: { ...doc, nodes: { ...doc.nodes, source: { ...doc.nodes.source!, params } } } }))
  expect(page.text()).toContain('原结果已更改')
  await page.click('另存为新卡')
  expect(saves).not.toHaveBeenCalled()
})

it.each(['断线重连', '只读', '切换页面'])('blocks export and reuse after %s while inspecting a model', async (reason) => {
  const download = vi.spyOn(files, 'download').mockImplementation(() => undefined)
  const { page, store, saves } = await toolbox(stage().picture, 0, models3d)
  await page.click('查看 3D 模型')
  expect(page.said()).toContain('导出 GLB')
  await page.settle(() => {
    if (reason === '只读') store.set({ principal: { ...store.state.principal, scopes: ['view'] } })
    else if (reason === '切换页面') store.set({ workspace: 'board' })
    else {
      store.set({ online: false })
      store.set({ online: true })
    }
  })
  await page.click('导出 GLB')
  await page.click('模型另存为新卡')
  expect(download).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
})

it('picks only canvas model results, including a video whose metadata needs probing, never files or recipe inputs', async () => {
  const input = { ...image('7'), mesh: `${'7'.repeat(64)}.glb` }
  const recipe = studioRecipe(base, 'scene3d', studioDefault('scene3d', input), '', models3d)
  const params = {
    ...imported,
    recipe,
    results: [model, { ...model, mesh: `${'f'.repeat(64)}.glb` }, { ...assembled, duration: undefined }, first],
    current: 3,
  }
  const card = { id: 'card', type: IMAGE, position: { x: 0, y: 0 }, params }
  const { store } = openProject([], { nodes: { card }, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  const pick = vi.fn()
  vi.spyOn(api, 'studioMediaInfo').mockResolvedValue(movie)
  const page = mount(<MediaPicker store={store} meshOnly kinds={['image', 'video']} label="选择模型" onPick={pick} />)
  await page.click('选择模型')
  expect(page.said().filter((name) => name.startsWith('选择素材：'))).toEqual([
    '选择素材：窗户 · 结果 1',
    '选择素材：窗户 · 结果 2',
    '选择素材：窗户 · 结果 3',
  ])
  expect(page.said()).not.toContain('从本地导入')
  expect(page.tagged('input').some((input) => input.type === 'file')).toBe(false)
  await page.click('选择素材：窗户 · 结果 3')
  expect(pick).toHaveBeenCalledExactlyOnceWith(assembled)
})

it('rejects a model replaced while the picker was reading its video metadata', async () => {
  const card = { id: 'card', type: IMAGE, position: { x: 0, y: 0 }, params: { ...imported, results: [{ ...assembled, fps: undefined }] } }
  const { store } = openProject([], { nodes: { card }, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  const pick = vi.fn()
  const metadata = Promise.withResolvers<StudioMedia>()
  vi.spyOn(api, 'studioMediaInfo').mockReturnValue(metadata.promise)
  const page = mount(<MediaPicker store={store} meshOnly kinds={['image', 'video']} label="选择模型" onPick={pick} />)
  await page.click('选择模型')
  await page.click('选择素材：窗户')
  await page.settle(() => {
    const params = { ...imported, results: [{ ...assembled, mesh: model.mesh }] }
    store.set({ doc: { nodes: { card: { ...card, params } }, edges: {} } })
    metadata.resolve(movie)
  })
  expect(page.text()).toContain('原模型已更改')
  expect(pick).not.toHaveBeenCalled()
})

it('does not overwrite a recipe before edits, after undo, or after another editor changes it', async () => {
  const recipe = studioRecipe(base, 'split', studioDefault('layered', first), '傍晚', backend)
  const { page, store, saves } = await toolbox({ ...imported, recipe, results: [] })
  await page.click('编辑当前参数')
  const disabled = () => 'disabled' in page.tagged('button')[page.said().indexOf('更新参数')]!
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
  await page.click('更新参数')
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
  [
    first,
    [
      'layered',
      'ocr',
      'retype',
      'concept',
      'colorize',
      'fusion',
      'retarget',
      'spatial',
      'ink',
      'vector',
      'grade',
      'tryon',
      'manga',
      'tween',
      'voice',
    ],
  ],
  [video, ['track', 'videoEdit', 'remake', 'lip', 'separate', 'pins', 'grade', 'matte', 'clean', 'keyer', 'align', 'voice']],
  [audio, ['separate', 'align', 'voice']],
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
  ['人像精抠', { kind: 'matte' }],
  ['视频消除', { kind: 'clean' }],
  ['绿幕抠像', { kind: 'keyer', hint: 'video' }],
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
  if (spec.kind === 'videoEdit' || spec.kind === 'separate') await page.type('全局提示词', 'footsteps')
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

it('starts voice design on an empty canvas without creating a source card, even if cancelled', async () => {
  const { store, nodes } = openProject(builtinCommands, undefined, {
    settings,
    backend: catalog,
    envs: [],
    plugins: { plugins: [] },
    principal: { scopes: ['view', 'edit', 'run'] },
    contributions: { entries: [] },
    models: { models: [], found: [], folders: [] },
    preferences: { keys: {} },
  })
  const page = mount(
    <>
      <Starters
        store={store}
        able
        fresh
        runKey={{ current: null }}
        make={vi.fn()}
        wait={vi.fn()}
        script={vi.fn()}
        board={vi.fn()}
        add={vi.fn()}
        paste={vi.fn()}
      />
      <StudioShell store={store} />
    </>,
  )
  await page.click('声音设计')
  await page.type('配音台词', '下次再见')
  await page.click('关闭创作工具箱')
  await page.click('放弃修改')
  expect(nodes()).toEqual({})
  await page.click('声音设计')
  expect(page.valueOf('配音台词')).toBe('')
  await page.type('配音台词', '出发吧')
  await page.type('声音描述', '温和，语速舒缓')
  await page.click('另存为新卡')
  expect(Object.values(nodes()).map(readImage)).toMatchObject([
    {
      recipe: {
        output: 'audio',
        prompt: '出发吧',
        creation: { studio: { media: [], spec: { kind: 'voice', description: '温和，语速舒缓' } } },
      },
    },
  ])
})

it.each([{ results: [] }, { results: [{ ...video, duration: undefined }] }])(
  'never probes or passes an unrelated card to voice design: %o',
  async ({ results }) => {
    const probe = vi.spyOn(api, 'studioMediaInfo')
    const { page, added } = await toolbox({ ...imported, recipe: base, results }, undefined, catalog)
    await page.click('声音设计')
    expect(page.tagged('textarea').map((a) => a['aria-label'])).not.toContain('全局提示词')
    await page.type('配音台词', 'Hello')
    await page.type('声音描述', '清晰的低声旁白')
    await page.fire('change', '配音语言', {}, { value: 'en' })
    await page.click('另存为新卡')
    expect(probe).not.toHaveBeenCalled()
    expect(added()?.recipe?.creation?.studio).toEqual({ media: [], spec: { kind: 'voice', language: 'en', description: '清晰的低声旁白' } })
  },
)

it('keeps the edited tool through installation and submits the installed model, not its catalog id', async () => {
  const { page, store, added } = await toolbox(imported, undefined, catalog)
  await page.type('搜索创作工具', 'ink')
  expect(page.said()).not.toContain('线稿补间')
  await page.click('智能提线')
  await page.click('细节')
  const models = catalog.models.map((m) => (m.id === 'ink' ? { ...m, offer: 'ink', id: 'installed-ink' } : m))
  await page.settle(() => store.set({ backend: { ...catalog, models } }))
  await page.click('另存为新卡')
  expect(added()?.recipe).toMatchObject({
    model: 'installed-ink',
    creation: { studio: { media: [first], spec: { kind: 'ink', style: 1 } } },
  })
})

it('auditions a different voice take and passes that exact recording, language and script to alignment', async () => {
  const recording = (text: string, asset: string): Result => ({
    ...audio,
    asset,
    made: {
      recipe: studioRecipe(base, 'voice', { media: [], spec: { kind: 'voice', description: '温柔', language: 'ja' } }, text, catalog),
      inputs: [],
    },
  })
  const results = [recording('おはよう', audio.asset), recording('こんにちは', `${'b'.repeat(64)}.wav`)]
  const { page, added } = await toolbox({ ...imported, results, current: 1 }, undefined, catalog)
  await page.click('试听声音方案')
  await page.click('选择声音方案 1')
  expect(page.tagged('audio').map((p) => p.src)).toEqual([expect.stringContaining(audio.asset)])
  await page.click('用配音对齐台词')
  expect(page.valueOf('对齐台词')).toBe('おはよう')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toEqual({ media: [audio], spec: { kind: 'align', transcript: 'おはよう', language: 'ja' } })
})

it.each([
  ['首尾线稿补间', 'tween', [image('c'), image('e')]],
  ['按首张原画为其余线稿上色', 'colorize', [first, image('c'), image('d'), image('e')]],
] as const)('reuses the ordered ink results for %s', async (action, kind, media) => {
  const result = {
    ...image('c'),
    made: made({ spec: { kind: 'ink', style: 1 }, media: [first, second, image('f')] }),
    extras: [image('d'), image('e')],
  }
  const { page, added } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('提线结果 · 3 张')
  await page.click(action)
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ spec: { kind }, media })
})

const sequence = {
  ...video,
  made: made({ spec: { kind: 'tween', count: 2, fps: 12 }, media: [first, image('f')] }),
  extras: [image('c'), image('d')],
}

it('hands colorization only the intermediate drawings, with the matching first line and its color sample', async () => {
  const { page, added } = await toolbox({ ...imported, results: [sequence] }, undefined, catalog)
  await page.click('线稿补间 · 2 帧')
  await page.click('选择首帧彩稿并上色')
  await page.click('选择素材：灯塔')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ spec: { kind: 'colorize' }, media: [second, first, ...sequence.extras] })
})

it('makes just the selected in-between available as a stroke-free editable control map', async () => {
  const { page, added } = await toolbox({ ...imported, results: [sequence] }, undefined, catalog)
  await page.click('线稿补间 · 2 帧')
  expect(page.said()).not.toContain('存为可编辑线稿')
  await page.click('预览补间帧 2')
  await page.click('存为可编辑线稿')
  const frame = image('d')
  expect(added()?.results).toEqual([{ ...frame, drawing: { kind: 'lineart', base: frame.asset, strokes: [] } }])
})

it('passes the source and alpha from an older cutout, never its foreground or preview', async () => {
  const result = {
    ...video,
    asset: `${'e'.repeat(64)}.webm`,
    made: made({ spec: { kind: 'keyer', hint: 'none', lowMemory: true }, media: [video] }),
    extras: [mask, { ...video, asset: `${'f'.repeat(64)}.mp4` }],
  }
  const { page, added } = await toolbox({ ...imported, results: [result, second], current: 1 }, 0, catalog)
  await page.click('抠像、蒙版与前景')
  await page.click('预览前景原色')
  expect(page.tagged('video')[0]?.src).toContain(result.extras[1]!.asset)
  await page.click('用原片和蒙版 · 视频消除')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toMatchObject({ spec: { kind: 'clean' }, media: [video, mask] })
})

async function exported(page: ReturnType<typeof mount>, extension: string) {
  const download = vi.spyOn(files, 'download').mockImplementation(() => undefined)
  const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export')
  await page.click(`导出 ${extension.toUpperCase()}`)
  expect(download).toHaveBeenLastCalledWith('blob:export', expect.stringMatching(`\\.${extension}$`))
  const blob = url.mock.calls.at(-1)?.[0]
  if (!(blob instanceof Blob)) throw new Error('No exported file')
  return blob.text()
}

it('exports a historical SVG and edits its paths on the original input instead of retracing the composite', async () => {
  const path = { d: 'M 5 10 L 20 10 L 15 25 Z', fill: '#123456', stroke: 'none', weight: 0, opacity: 1, rule: 'evenodd' as const }
  const art = { width: first.width, height: first.height, paths: [path] }
  const result = { ...second, made: made(studioDefault('vector', first)), studioData: { art } }
  const { page, added } = await toolbox({ ...imported, results: [result, image('f')], current: 1 }, 0, catalog)
  await page.click('矢量路径 · 1 条')
  expect(await exported(page, 'svg')).toContain(`d="${path.d}"`)
  await page.click('编辑矢量路径')
  await page.type('填充颜色', '#ff4400')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toEqual({
    media: [first],
    spec: { kind: 'vector', art: { ...art, paths: [{ ...path, fill: '#FF4400' }] } },
  })
})

it('pairs the selected annotated page with its dialogue while exporting the whole reading order', async () => {
  const pages = ['先从这里出发', '上船吧'].map((text) => ({
    panels: [box],
    characters: [],
    dialogue: [{ box, text, speaker: '守塔人', panel: 0 }],
  }))
  const result = {
    ...image('d'),
    extras: [image('e')],
    studioData: { pages },
    made: made({ spec: { kind: 'manga', names: [], ocr: true }, media: [first, second] }),
  }
  const { page } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('漫画标注 · 2 页')
  await page.click('预览标注页 2')
  expect(page.text()).toContain('守塔人：上船吧')
  expect(page.text()).not.toContain('先从这里出发')
  expect(JSON.parse(await exported(page, 'json'))).toEqual({ pages })
  await page.click('编辑漫画拆解')
  expect(page.said()).toContain('追加到分镜')
  await page.click('第 2 页')
  await page.type('说话人', '船长')
  expect(JSON.parse(await exported(page, 'json'))).toMatchObject({ pages: [pages[0], { dialogue: [{ speaker: '船长', text: '上船吧' }] }] })
})

it('reuses the original strength and exported LUT without submitting the reference image again', async () => {
  const lut = 'A'.repeat(39304)
  const result = { ...image('d'), studioData: { lut }, made: made({ spec: { kind: 'grade', strength: 0.8 }, media: [first, second] }) }
  const { page, added } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('查看调色表')
  expect(await exported(page, 'cube')).toContain('LUT_3D_SIZE 17')
  await page.click('复用调色表')
  await page.click('另存为新卡')
  expect(added()?.recipe?.creation?.studio).toEqual({ media: [first], spec: { kind: 'grade', strength: 0.8, lut } })
})

it('protects unsaved timing edits, including after redo, and exports the correction without mutating the take', async () => {
  const words = [{ text: '初狄', start: 0.25, end: 1.5, uncertain: true }]
  const result = {
    ...audio,
    studioData: { words },
    made: made({ media: [video], spec: { kind: 'align', language: 'zh', transcript: '初秋' } }),
  }
  const { page, saves } = await toolbox({ ...imported, results: [result] }, undefined, catalog)
  await page.click('台词时码 · 1 个字词')
  expect(page.tagged('button')[page.said().indexOf('导出 SRT')]).toHaveProperty('disabled')
  await page.click('校对台词')
  await page.type('词语', '初秋')
  await page.click('撤销修改')
  expect(page.valueOf('词语')).toBe('初狄')
  await page.click('重做修改')
  await page.click('确认时间')
  await page.click('另存为新卡')
  expect(saves).not.toHaveBeenCalled()
  await page.click('返回工具列表')
  await page.click('继续编辑')
  expect(await exported(page, 'srt')).toContain('初秋')
  expect(words[0]).toMatchObject({ text: '初狄', uncertain: true })
})
