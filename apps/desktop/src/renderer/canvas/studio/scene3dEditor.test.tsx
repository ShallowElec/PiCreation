import { builtinCommands, type NodeRecord } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, studioRecipe, type Result } from '@picreation/kernel/shared/image'
import { defaultRig, newScene, sceneObject } from '@picreation/kernel/shared/scene3d'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { StudioButton, StudioShell } from './Studio'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const settings = { model: '', tier: '', width: 512, height: 512, count: 1 }
const backend: BackendInfo = {
  runsOn: {},
  backends: [
    {
      id: 'here',
      name: '本机',
      plugin: 'tools',
      local: true,
      ready: true,
      offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
    },
  ],
  models: [
    { id: 'model', name: 'TripoSR', backend: 'here', tiers: [], capabilities: ['studio-image'], creative: { studio: { kind: 'model3d' } } },
    {
      id: 'stage',
      name: '场景',
      backend: 'here',
      tiers: [],
      capabilities: ['studio-image', 'studio-video'],
      creative: { studio: { kind: 'scene3d' } },
    },
  ],
}
const image = (id: string): StudioMedia => ({ kind: 'image', asset: `${id.repeat(64)}.png`, width: 512, height: 512 })
const actor = { ...image('a'), mesh: `${'b'.repeat(64)}.glb` }
const prop: StudioMedia = {
  kind: 'video',
  asset: `${'c'.repeat(64)}.webm`,
  poster: image('d').asset,
  mesh: `${'e'.repeat(64)}.glb`,
  width: 512,
  height: 512,
  fps: 12,
  duration: 2,
}
const paint = image('f')
const card = (id: string, name: string, result: Result): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name, recipe: null, results: [result], current: 0, size: 320 },
})

async function open(source: Result, action: string) {
  const initial = { source: card('source', '主体', source), prop: card('prop', '道具', prop), paint: card('paint', '花纹', paint) }
  const { store, nodes } = openProject(
    builtinCommands,
    { nodes: initial, edges: {} },
    {
      settings,
      backend,
      envs: [],
      plugins: { plugins: [] },
      principal: { scopes: ['view', 'edit'] },
    },
  )
  const page = mount(
    <>
      <StudioButton store={store} id="source" />
      <StudioShell store={store} />
    </>,
  )
  await page.click('创作工具箱')
  await page.click(action)
  const commit = async (name: string, value: string | number) => {
    await page.type(name, String(value))
    await page.press(name, 'Enter')
  }
  const save = async () => {
    await page.click('另存为新卡')
    return readImage(Object.values(nodes()).find((node) => !(node.id in initial)))?.recipe
  }
  return { ...page, commit, save }
}

it('uses the chosen raster, not its attached model, when rebuilding a mesh with different extraction settings', async () => {
  const page = await open(actor, '图片建模')
  await page.click('使用透明度')
  await page.click('192')
  await page.click('顶点色')
  await page.commit('主体占比数值', 68)
  await page.click('更换建模原图')
  await page.click('选择素材：花纹')
  expect(page.tagged('img').find((i) => i.alt === '建模原图')?.src).toContain(paint.asset)
  await page.click('撤销修改')
  const recipe = await page.save()
  expect(recipe?.creation?.studio).toEqual({
    media: [image('a')],
    spec: { kind: 'model3d', background: 'alpha', fill: 0.68, resolution: 192, texture: 0 },
  })
})

it('keeps a moved object selected across undo and redo while its neighbor keeps the right texture', async () => {
  const page = await open(actor, '三维场景')
  await page.click('材质与绑定')
  await page.click('选择贴图')
  await page.click('选择素材：花纹')
  await page.click('对象')
  await page.click('添加对象')
  expect(page.said()).not.toContain('选择素材：花纹')
  await page.click('选择素材：道具')
  await page.commit('对象名称', '  花瓶  ')
  await page.commit('位置 X', -1.25)
  await page.commit('旋转 Y', -45)
  await page.commit('缩放数值', 1.5)
  await page.click('前移对象 2')
  await page.click('撤销修改')
  expect(page.valueOf('对象名称')).toBe('花瓶')
  await page.click('重做修改')
  expect(page.valueOf('位置 X')).toBe('-1.25')
  const studio = (await page.save())?.creation?.studio
  expect(studio?.media).toEqual([prop, actor, paint])
  expect(studio?.spec).toMatchObject({
    objects: [{ name: '花瓶', position: [-1.25, 0, 0], rotation: [0, -45, 0], scale: 1.5 }, { material: { texture: 2 } }],
  })
})

it('keeps a zero metalness override on the right copy through undo, redo and a change of model', async () => {
  const page = await open(actor, '三维场景')
  await page.click('添加对象')
  await page.click('选择素材：主体')
  await page.click('材质与绑定')
  expect(page.text()).toContain('原材质')
  await page.click('自定义金属度')
  await page.click('自定义粗糙度')
  await page.commit('粗糙度数值', 35)
  await page.click('恢复原粗糙度')
  await page.click('撤销修改')
  expect(page.valueOf('粗糙度数值')).toBe('35%')
  await page.click('重做修改')
  expect(page.said()).toContain('自定义粗糙度')
  expect(page.valueOf('金属度数值')).toBe('0%')
  await page.click('选择对象 1')
  expect(page.said()).toContain('自定义金属度')
  await page.click('选择对象 2')
  await page.click('对象')
  await page.click('更换对象模型')
  await page.click('选择素材：道具')
  const studio = (await page.save())?.creation?.studio
  expect(studio?.media).toEqual([actor, prop])
  if (studio?.spec.kind !== 'scene3d') throw new Error('Missing scene')
  expect(studio.spec.objects.map((object) => object.material)).toEqual([
    { color: '#FFFFFF', relief: 0 },
    { color: '#FFFFFF', relief: 0, metalness: 0 },
  ])
})

it('opts an older object in and a new object out of levelling without resetting manual transforms', async () => {
  const spec = newScene()
  delete spec.objects[0]!.autoLevel
  spec.objects[0]!.rotation = [0, 37, -5]
  const recipe = studioRecipe(defaultRecipe(settings, backend), 'stage', { spec, media: [actor] }, '', backend)
  const page = await open({ ...actor, made: { recipe, inputs: [] } }, '复用结果参数')
  const level = (checked: boolean) => page.fire('click', '自动扶正并接地', {}, { type: 'checkbox', checked })
  await level(true)
  await page.click('添加对象')
  await page.click('选择素材：道具')
  await page.commit('位置 Y', 0.42)
  await level(false)
  expect((await page.save())?.creation?.studio?.spec).toMatchObject({
    objects: [
      { autoLevel: true, rotation: [0, 37, -5] },
      { autoLevel: false, position: [1, 0.42, 0] },
    ],
  })
})

it('removes the binding, donor and paint of a deleted object when reusing a rendered scene', async () => {
  const spec = newScene()
  spec.objects.push(sceneObject('道具'))
  spec.objects[0]!.material.texture = 2
  spec.objects[1]!.material.texture = 3
  spec.objects[0]!.rig = { ...defaultRig(), motion: 4 }
  const motion: StudioMedia = { kind: 'video', asset: `${'2'.repeat(64)}.mp4`, width: 640, height: 480, duration: 2, fps: 24 }
  const media = [actor, prop, image('1'), paint, motion]
  const recipe = studioRecipe(defaultRecipe(settings, backend), 'stage', { spec, media }, '', backend)
  const result = { ...image('3'), mesh: `${'4'.repeat(64)}.glb`, made: { recipe, inputs: [] } }
  const page = await open(result, '复用结果参数')
  await page.click('移除对象 1')
  const saved = (await page.save())?.creation?.studio
  expect(saved?.media).toEqual([prop, paint])
  expect(saved?.spec).toMatchObject({ objects: [{ name: '道具', material: { texture: 1 } }] })
})

it('clamps the selected still when shortening the orbit and stores the full silent clip at even dimensions', async () => {
  const page = await open(actor, '三维场景')
  await page.click('镜头')
  await page.commit('环绕角度数值', -270)
  await page.type('场景寻帧', '35')
  await page.click('输出')
  await page.commit('时长', 2)
  await page.commit('帧率', 4)
  expect(page.valueOf('帧号')).toBe('7')
  expect(page.text()).toContain('环绕 -270°')
  await page.click('视频')
  await page.commit('宽度', 641)
  await page.commit('高度', 359)
  const recipe = await page.save()
  expect(recipe).toMatchObject({ output: 'video', width: 640, height: 358, duration: 2, fps: 4 })
  expect(recipe?.creation?.studio?.spec).toMatchObject({ output: 'video', frame: 7, camera: { orbit: -270 } })
})

it('blocks a vertical camera until corrected and preserves the remaining directional light after deleting the first', async () => {
  const page = await open(actor, '三维场景')
  await page.click('镜头')
  await page.commit('相机位置 Z', 0)
  expect(page.tagged('button')[page.said().indexOf('另存为新卡')]).toHaveProperty('disabled')
  await page.commit('相机位置 X', -4)
  await page.click('灯光')
  await page.type('背景色', '#abcdef')
  await page.click('添加灯光')
  await page.commit('灯光 2 位置 Y', 2.75)
  await page.commit('灯光 2 强度数值', 3.75)
  await page.click('移除灯光 1')
  expect((await page.save())?.creation?.studio?.spec).toMatchObject({
    camera: { position: [-4, expect.any(Number), 0] },
    background: '#ABCDEF',
    lights: [{ position: [expect.any(Number), 2.75, expect.any(Number)], power: 3.75 }],
  })
})
