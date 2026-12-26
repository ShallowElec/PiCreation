import { defaultRecipe, IMAGE, type Result } from '@picreation/kernel/shared/image'
import { studioProblem, studioSize, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioKind } from '@picreation/plugin-api'
import { useState, type ComponentType } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import type { EditorProps } from './fields'
import { LipEditor } from './LipEditor'
import { RetargetEditor } from './RetargetEditor'
import { SpatialEditor } from './SpatialEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const image = (id: string): StudioMedia => ({ kind: 'image', asset: `${id.repeat(64)}.png`, width: 640, height: 320 })
const front = image('a')
const side = image('b')
const back = image('c')
const person = { ...image('d'), width: 320, height: 640 }
const clip: StudioMedia = { kind: 'video', asset: `${'e'.repeat(64)}.mp4`, width: 640, height: 320, fps: 23.976, duration: 4 }
const donor = { ...clip, asset: `${'f'.repeat(64)}.mp4`, duration: 2.08 }
const voice: StudioMedia = { kind: 'audio', asset: `${'1'.repeat(64)}.wav`, width: 400, height: 80, duration: 2.5 }
const lip: EditorProps<'lip'>['spec'] = { kind: 'lip', face: [0.1, 0.2, 0.7, 0.8], offset: 0 }
const shot: EditorProps<'spatial'>['spec'] = { kind: 'spatial', path: 'push', amount: 0.3, seconds: 3 }

function open<K extends StudioKind>(
  Editor: ComponentType<EditorProps<K>>,
  spec: EditorProps<K>['spec'],
  initial: StudioMedia[],
  result?: Result,
) {
  const nodes = Object.fromEntries(
    Object.entries({ front, side, back, person, clip, donor, voice }).map(([id, item]) => [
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
  let draft = { spec, media: initial }
  const tool = { kind: spec.kind, audio: true, video: true, maxInputs: 3 } as const
  function EditorPage() {
    const [current, change] = useState(draft)
    const [prompt, setPrompt] = useState('')
    return (
      <Editor
        {...current}
        store={store}
        tool={tool}
        result={result}
        prompt={prompt}
        setPrompt={setPrompt}
        set={(next, media = current.media) => {
          draft = { spec: next, media }
          change(draft)
        }}
      />
    )
  }
  const page = mount(<EditorPage />)
  const commit = async (label: string, value: number) => {
    await page.type(`${label}数值`, String(value))
    await page.press(`${label}数值`, 'Enter')
  }
  const pick = async (label: string, name: string) => {
    await page.click(label)
    await page.click(`选择素材：${name}`)
  }
  return { page, pick, commit, read: () => draft, problem: () => studioProblem(draft, tool, 'video') }
}

it('keeps donor timing and sound preview when the character switches to portrait, and forgets a failed donor on replacement', async () => {
  const { page, pick, commit, read, problem } = open<'retarget'>(RetargetEditor, { kind: 'retarget', steps: 30 }, [front])
  await pick('选择动作视频', 'donor')
  await commit('采样步数', 42)
  await pick('更换人物全身图', 'person')
  expect(read()).toEqual({ media: [person, donor], spec: { kind: 'retarget', steps: 42 } })
  expect(problem()).toBeNull()
  expect(studioSize(read())).toEqual({ width: 480, height: 832, fps: 16, duration: 33 / 16 })
  expect(page.text()).toContain('33 帧 · 2.0625 秒')
  expect(page.tagged('video')[0]?.src).toContain(donor.asset)
  expect(page.tagged('img')[0]?.src).toContain(person.asset)
  await page.fire('error', '动作视频')
  expect(page.text()).toContain('无法预览')
  await pick('更换动作视频', 'clip')
  expect(page.tagged('video')[0]?.src).toContain(clip.asset)
  await page.click('移除动作视频')
  expect(read().media).toEqual([person])
  expect(problem()).toBeTruthy()
})

it('rejects repeated views, promotes a new starting camera, and samples eased movement at the true output frames', async () => {
  const { page, pick, commit, read, problem } = open<'spatial'>(SpatialEditor, shot, [front])
  await pick('添加视角', 'front')
  expect(page.text()).toContain('这张图已添加')
  await page.click('选择素材：side')
  await pick('添加视角', 'back')
  expect(page.said()).not.toContain('添加视角')
  await page.click('查看视角 2')
  await page.click('设为起始视角')
  await page.click('环绕')
  await commit('运镜幅度', 50)
  await commit('镜头时长', 1)
  expect(read()).toEqual({ media: [side, front, back], spec: { kind: 'spatial', path: 'orbit', amount: 0.5, seconds: 1 } })
  expect(problem()).toBeNull()
  await page.type('运镜进度', '11')
  expect(page.text()).toContain('向右环绕 1.87°')
  await page.type('运镜进度', '23')
  expect(page.text()).toMatch(/24 \/ 24 帧\s*向右环绕 4°/)
  await page.click('移除视角 1')
  expect(read().media).toEqual([front, back])
  await pick('更换视角 1', 'person')
  expect(problem()).toContain('2%')
})

it('keeps the old camera center, depth and image paired after removing that view from the draft', async () => {
  const recipe = defaultRecipe({ model: 'depth', tier: '', width: 640, height: 320, count: 1 }, { models: [], backends: [] })
  const cameras = [
    { intrinsics: [620, 0, 320, 0, 628, 160, 0, 0, 1], extrinsics: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0] },
    { intrinsics: [741, 0, 320, 0, 738, 160, 0, 0, 1], extrinsics: [0, -1, 0, 2, 1, 0, 0, -3, 0, 0, 1, 4] },
  ]
  const result = {
    ...clip,
    studioData: { cameras },
    extras: [image('2'), image('3')],
    made: { recipe: { ...recipe, creation: { studio: { media: [front, side], spec: shot } } }, inputs: [] },
  }
  const { page, read } = open<'spatial'>(SpatialEditor, shot, [front, side], result)
  await page.fire('change', '查看结果机位', {}, { value: '1' })
  await page.click('查看视角 2')
  await page.click('移除视角 2')
  expect(read().media).toEqual([front])
  expect(page.text()).toContain('与当前输入不一致')
  expect(page.text()).toContain('741 / 738 像素')
  expect(page.text()).toContain('3，2，-4')
  expect(page.tagged('img').find((i) => i.alt === '原视角 2')?.src).toContain(side.asset)
  expect(page.tagged('img').find((i) => i.alt === '对应深度图 2')?.src).toContain(image('3').asset)
})

it('commits a reversed face drag only on a decoded frame, supports keyboard corrections and resets the crop for another video', async () => {
  const { page, pick, read } = open<'lip'>(LipEditor, lip, [clip, voice])
  const pointer = (type: string, clientX: number, clientY: number) =>
    page.fire(
      type,
      '配音人脸',
      {
        pointerId: 1,
        isPrimary: true,
        button: 0,
        clientX,
        clientY,
      },
      { getBoundingClientRect: () => ({ left: 20, top: 30, width: 400, height: 200 }) },
    )
  await page.fire('loadeddata', '口型原视频', {}, { readyState: 4, currentTime: 0 })
  await page.type('视频寻帧', '20')
  await pointer('pointerdown', 420, 230)
  await pointer('pointerup', 20, 30)
  expect(read().spec.face).toEqual(lip.face)
  await page.fire('seeked', '口型原视频')
  await pointer('pointerdown', 320, 180)
  await pointer('pointermove', 220, 130)
  await page.key('Escape')
  await pointer('pointerup', 120, 80)
  expect(read().spec.face).toEqual(lip.face)
  await pointer('pointerdown', 320, 180)
  await pointer('pointerup', 120, 80)
  expect(read().spec.face).toEqual([0.25, 0.25, 0.75, 0.75])
  await page.key('ArrowLeft')
  await page.fire('keydown', '配音人脸', { key: 'ArrowDown', shiftKey: true })
  expect(read().spec.face).toEqual([0.25 - 1 / 640, 0.25, 0.75 - 1 / 640, 0.75 + 1 / 320])
  await pick('更换原视频', 'donor')
  expect(read().media).toEqual([donor, voice])
  expect(read().spec.face[0]).not.toBeCloseTo(0.25)
})

it('aligns the first spoken sample to a selected source frame and reports cropped or missing speech at either boundary', async () => {
  const { page, pick, commit, read, problem } = open<'lip'>(LipEditor, lip, [clip])
  await page.fire('loadeddata', '口型原视频', {}, { readyState: 4, currentTime: 0 })
  await pick('选择配音', 'voice')
  await page.fire('loadeddata', '配音音轨')
  await page.type('视频寻帧', '24')
  await page.fire('seeked', '口型原视频')
  await page.click('配音从此帧开始')
  expect(read().spec.offset).toBeCloseTo(24 / 23.976, 8)
  await page.click('提前 1 帧')
  expect(read().spec.offset).toBeCloseTo(23 / 23.976, 8)
  await commit('配音偏移', -0.5)
  expect(page.text()).toContain('画面 0–2 秒')
  expect(page.text()).toContain('使用配音 0.5–2.5 秒')
  expect(problem()).toBeNull()
  await commit('配音偏移', 3.99)
  expect(page.text()).toContain('至少要重叠一帧')
  expect(problem()).toBeTruthy()
  await page.click('归零')
  expect(problem()).toBeNull()
  await page.click('移除配音')
  expect(read().media).toEqual([clip])
})

it('waits through a positive offset, stops the dub while video buffers and seeks to the cropped audio on correction', async () => {
  const { page, commit } = open<'lip'>(LipEditor, { ...lip, offset: 0.5 }, [clip, voice])
  const starts: number[] = []
  const stop = vi.fn(function (this: HTMLAudioElement) {
    Object.assign(this, { paused: true })
  })
  await page.fire('loadeddata', '口型原视频', {}, { readyState: 4, currentTime: 0, paused: false })
  await page.fire(
    'loadeddata',
    '配音音轨',
    {},
    {
      readyState: 4,
      duration: 2.5,
      currentTime: 0,
      paused: true,
      pause: stop,
      play(this: HTMLAudioElement) {
        starts.push(this.currentTime)
        Object.assign(this, { paused: false })
        return Promise.resolve()
      },
    },
  )
  let tick: FrameRequestCallback
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
    tick = callback
    return 1
  })
  await page.click('试听配音')
  expect(starts).toEqual([])
  await page.fire('timeupdate', '口型原视频', {}, { currentTime: 0.75 })
  await page.settle(() => tick(0))
  expect(starts).toEqual([0.25])
  await page.fire('waiting', '口型原视频', {}, { readyState: 2 })
  await page.settle(() => tick(1))
  expect(stop).toHaveBeenCalledOnce()
  await page.fire('canplay', '口型原视频', {}, { readyState: 4 })
  await commit('配音偏移', -0.5)
  expect(starts).toEqual([0.25, 1.25])
  await page.click('暂停配音')
  expect(page.said()).toContain('试听配音')
})
