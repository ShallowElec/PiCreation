import { IMAGE } from '@picreation/kernel/shared/image'
import { defaultRig, newScene, sceneObject, sceneProblem, type SceneSpec } from '@picreation/kernel/shared/scene3d'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { ObjectSurface } from './ObjectSurface'
import { packScene, sceneEntries } from './sceneMedia'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

type Draft = { spec: SceneSpec; media: StudioMedia[] }
const picture = (id: string): StudioMedia => ({ kind: 'image', asset: id.repeat(64) + '.png', width: 640, height: 640 })
const video = (id: string): StudioMedia => ({ kind: 'video', asset: id.repeat(64) + '.mp4', width: 640, height: 480, fps: 24, duration: 2 })
const model = { ...picture('a'), mesh: '1'.repeat(64) + '.glb' }
const animated = { ...video('b'), mesh: '2'.repeat(64) + '.glb' }
const fabric = picture('c')
const dance = video('d')
const fit = { height: 1.6, width: 0.8, bound: false }

function pair(): Draft {
  const actor = sceneObject('演员')
  actor.material.texture = 2
  actor.rig = { ...defaultRig(), motion: 3 }
  return { spec: { ...newScene(), objects: [sceneObject('背景'), actor] }, media: [animated, model, fabric, dance] }
}

function open(initial: Draft = { spec: newScene(), media: [model] }, bounds = fit) {
  const sources = { model, animated, fabric, dance, long: { ...video('e'), duration: 61 }, huge: { ...picture('f'), width: 8193 } }
  const nodes = Object.fromEntries(
    Object.entries(sources).map(([id, item]) => [
      id,
      {
        id,
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: { name: id, recipe: null, results: [item], current: 0, size: 320 },
      },
    ]),
  )
  const { store } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  let draft = initial
  let selected: number | undefined
  let fromView: (joint: number | undefined) => void
  function Desk() {
    const [current, update] = useState(initial)
    const [joint, select] = useState<number>()
    fromView = select
    selected = joint
    return (
      <ObjectSurface
        {...current}
        store={store}
        tool={{ kind: 'scene3d', video: true, maxInputs: 13 }}
        prompt=""
        setPrompt={vi.fn()}
        index={0}
        fit={bounds}
        joint={joint}
        selectJoint={select}
        set={(spec, media = current.media) => {
          draft = { spec, media }
          update(draft)
        }}
      />
    )
  }
  const page = mount(<Desk />)
  const pick = async (label: string, id: string) => {
    await page.click(label)
    await page.click(`选择素材：${id}`)
  }
  const commit = async (name: string, value: number) => {
    await page.type(name, String(value))
    await page.press(name, 'Enter')
  }
  return {
    page,
    pick,
    commit,
    read: () => draft,
    rig: () => draft.spec.objects[0]!.rig,
    selected: () => selected,
    point: (joint?: number) => page.settle(() => fromView(joint)),
  }
}

it('keeps paint and motion on the right copy of a model through a reorder, then drops only the removed copy’s inputs', () => {
  const { spec, media } = pair()
  const entries = sceneEntries(spec, media)
  entries.unshift({ model, object: sceneObject('道具'), texture: picture('e') })
  entries.splice(1, 0, ...entries.splice(2, 1))
  const [scene, files] = packScene(spec, entries)
  expect(files).toEqual([model, model, animated, picture('e'), fabric, dance])
  expect(scene.objects[1]).toMatchObject({ name: '演员', material: { texture: 4 }, rig: { motion: 5 } })
  expect(sceneProblem(scene, files)).toBeNull()
  const [rest, kept] = packScene(scene, sceneEntries(scene, files).toSpliced(1, 1))
  expect(kept).toEqual([model, animated, picture('e')])
  expect(rest.objects[0]!.material.texture).toBe(2)
  expect(sceneProblem(rest, kept)).toBeNull()
  expect({ spec, media }).toEqual(pair())
})

it('paints with a preview without adding its model and restores the old map independently of the finish', async () => {
  const { page, pick, commit, read } = open(pair())
  await pick('选择贴图', 'model')
  expect(read().media).toEqual([animated, model, picture('a'), fabric, dance])
  expect(read().spec.objects[1]).toMatchObject({ material: { texture: 3 }, rig: { motion: 4 } })
  await page.type('材质染色', '#fca302')
  await page.click('自定义粗糙度')
  await commit('粗糙度数值', 24)
  await page.click('自定义金属度')
  await commit('金属度数值', 88)
  await commit('凹凸强度数值', 147)
  await pick('更换贴图', 'fabric')
  expect(read().media).toEqual([animated, model, fabric, fabric, dance])
  expect(read().spec.objects[0]!.material.texture).toBe(2)
  await page.click('移除贴图')
  expect(read().media).toEqual(pair().media)
  expect(read().spec.objects[0]!.material).toEqual({ color: '#FCA302', roughness: 0.24, metalness: 0.88, relief: 1.47 })
  await pick('选择贴图', 'model')
  await page.click('重置材质')
  expect(read()).toEqual(pair())
})

it.each(['更换贴图', '移除贴图', '恢复原金属度', '重置材质'])('leaves legacy whole-surface replacement on %s', async (action) => {
  const spec = newScene()
  spec.objects[0]!.material = { color: '#FFFFFF', relief: 0, texture: 1, replaceSurface: true, metalness: 0, roughness: 0.6 }
  const { page, pick, read } = open({ spec, media: [model, fabric] })
  expect(page.valueOf('金属度数值')).toBe('0%')
  if (action === '更换贴图') await pick(action, 'model')
  else await page.click(action)
  const scene = read()
  const material = scene.spec.objects[0]!.material
  expect(material.replaceSurface).toBeUndefined()
  expect(material.roughness).toBe(action === '重置材质' ? undefined : 0.6)
  expect(material.metalness).toBe(action === '重置材质' || action === '恢复原金属度' ? undefined : 0)
  expect(sceneProblem(scene.spec, scene.media)).toBeNull()
})

it('uses actual fitted dimensions for manual corrections and follows joint selection in both directions', async () => {
  const { page, rig, point, selected, commit } = open()
  await page.click('自动绑定')
  expect(rig()?.joints).toEqual([])
  await page.click('手动校准')
  expect(selected()).toBe(0)
  expect(rig()?.joints).toHaveLength(18)
  expect(rig()?.joints[6]).toEqual([0.4, 0.98 * 0.8, 0])
  await page.fire('change', '选择关节', {}, { value: '17' })
  expect(selected()).toBe(17)
  await commit('右脚尖 X', -0.35)
  expect(rig()?.joints[17]).toEqual([-0.35, 0.03 * 0.8, 0.17 * 0.8])
  await point(1)
  await page.type('胸部 Y', '0.8')
  await page.fire('focusout', '胸部 Y')
  expect(page.text()).toContain('请拉开胸部与骨盆的距离')
  await page.press('胸部 Y', 'ArrowUp')
  expect(rig()?.joints[1]).toEqual([0, 0.81, 0])
  await page.click('恢复自动拟合')
  expect(rig()?.joints).toEqual([])
  await page.type('胸部 Y', '0.3')
  await page.press('胸部 Y', 'Escape')
  expect(rig()?.joints).toEqual([])
  await commit('胸部 Z', -4)
  expect(rig()?.joints[1]).toEqual([0, 1.44 * 0.8, -3])
  expect(rig()?.joints[17]?.[0]).toBeCloseTo(-0.128)
  await page.fire('change', '选择关节', {}, { value: '' })
  expect(selected()).toBeUndefined()
})

it('refuses a second binding while keeping the existing actor and donor intact', async () => {
  const { page, read } = open(pair())
  expect(page.text()).toContain('请先解除「演员」的绑定')
  await page.click('自动绑定')
  expect(read()).toEqual(pair())
})

it('does not offer rebinding on a model that already contains an animated skeleton', async () => {
  const { page, rig } = open({ spec: newScene(), media: [animated] }, { ...fit, bound: true })
  expect(page.text()).toContain('不能重复绑定')
  await page.click('自动绑定')
  expect(rig()).toBeUndefined()
  expect(page.said()).not.toContain('选择动作视频')
})

it('keeps the prior source on rejected picks, and removes motion without losing the edited pose or texture', async () => {
  const { page, pick, commit, read, rig, point, selected } = open()
  await pick('选择贴图', 'huge')
  expect(page.text()).toContain('8192')
  await page.click('选择素材：fabric')
  await page.click('自动绑定')
  await point(4)
  await commit('左肩 Y', 1.25)
  await pick('选择动作视频', 'animated')
  expect(read().media).toEqual([model, fabric, video('b')])
  await commit('动作强度数值', 165)
  await page.fire('click', '跟随位移', {}, { type: 'checkbox', checked: true })
  await page.fire('click', '镜像动作', {}, { type: 'checkbox', checked: true })
  await page.fire('error', '动作视频')
  expect(page.text()).toContain('无法预览')
  await pick('更换动作视频', 'long')
  expect(page.text()).toContain('60 秒以内')
  expect(read().media[2]).toEqual(video('b'))
  await page.click('选择素材：dance')
  expect(page.tagged('video')[0]?.src).toContain(dance.asset)
  expect(rig()).toMatchObject({ motion: 2, strength: 1.65, travel: true, mirror: true })
  await page.click('移除动作视频')
  expect(read().media).toEqual([model, fabric])
  expect(rig()?.motion).toBeUndefined()
  expect(rig()?.joints[4]?.[1]).toBe(1.25)
  await pick('选择动作视频', 'dance')
  await page.click('解除绑定')
  expect(selected()).toBeUndefined()
  expect(rig()).toBeUndefined()
  expect(read().media).toEqual([model, fabric])
  expect(read().spec.objects[0]!.material.texture).toBe(1)
})
