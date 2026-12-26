import type { ProjectDocument } from '@picreation/core'
import { defaultRecipe, IMAGE, type Recipe, type Result } from '@picreation/kernel/shared/image'
import { studioProblem, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioKind } from '@picreation/plugin-api'
import { useState, type ComponentType } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import type { EditorProps } from './fields'
import { MoveEditor } from './MoveEditor'
import { PortraitEditor } from './PortraitEditor'
import { TrackEditor } from './TrackEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const image: StudioMedia = { kind: 'image', asset: `${'a'.repeat(64)}.png`, width: 640, height: 640 }
const video: StudioMedia = { kind: 'video', asset: `${'b'.repeat(64)}.mp4`, width: 640, height: 640, duration: 30, fps: 23.976 }
const pose: EditorProps<'portrait'>['spec'] = {
  kind: 'portrait',
  face: [0.3, 0.2, 0.7, 0.6],
  yaw: 0,
  pitch: 0,
  roll: 0,
  smile: 0,
  eyes: 0,
  mouth: 0,
  motion: 1,
}
const recipe = defaultRecipe({ model: 'm', tier: '', width: 832, height: 480, count: 1 }, { models: [], backends: [] })
function card(id: string, creation?: Recipe['creation'], result?: Result) {
  return {
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe: creation ? { ...recipe, creation } : null, results: result ? [result] : [], current: 0, size: 320 },
  }
}

function open<K extends StudioKind>(
  Editor: ComponentType<EditorProps<K>>,
  spec: EditorProps<K>['spec'],
  source: StudioMedia,
  nodes: ProjectDocument['nodes'] = {},
) {
  const { store } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  let current = { spec, media: [source] }
  function Shell() {
    const [draft, change] = useState(current)
    const [prompt, setPrompt] = useState('')
    return (
      <Editor
        {...draft}
        store={store}
        tool={{ kind: spec.kind }}
        prompt={prompt}
        setPrompt={setPrompt}
        set={(next, media = draft.media) => {
          current = { spec: next, media }
          change(current)
        }}
      />
    )
  }
  const page = mount(<Shell />)
  const draw = async (label: string, ...positions: [number, number][]) => {
    const fire = (kind: string, [clientX, clientY]: [number, number]) =>
      page.fire(
        kind,
        label,
        { pointerId: 1, isPrimary: true, button: 0, clientX, clientY },
        { getBoundingClientRect: () => ({ left: 20, top: 30, width: 400, height: 200 }) },
      )
    await fire('pointerdown', positions[0]!)
    for (const point of positions.slice(1, -1)) await fire('pointermove', point)
    await fire('pointerup', positions.at(-1)!)
  }
  const loaded = () => page.fire('loadeddata', '视频画面', {}, { readyState: 4, currentTime: 0 })
  return { page, draw, loaded, read: () => current }
}

it('places a correction on the decoded source frame, not the stale picture or a rounded recipe clock', async () => {
  const { page, draw, loaded, read } = open<'track'>(TrackEditor, { kind: 'track', effect: 'mask', amount: 0.7, points: [] }, video)
  await loaded()
  await draw('追踪画板', [120, 80])
  await page.click('排除')
  await page.type('视频寻帧', '718')
  await draw('追踪画板', [120, 180])
  await page.fire('seeked', '视频画面')
  await draw('追踪画板', [320, 130])
  await page.click('背景模糊')
  await page.type('模糊强度数值', '42')
  await page.press('模糊强度数值', 'Enter')
  expect(page.text()).toContain('/ 718 帧')
  expect(read().spec).toEqual({
    kind: 'track',
    effect: 'blur',
    amount: 0.42,
    points: [
      { frame: 0, x: 0.25, y: 0.25, positive: true },
      { frame: 718, x: 0.75, y: 0.5, positive: false },
    ],
  })
})

it('keeps the caption draft for switching back but never sends it with a subject effect', async () => {
  const { page, read } = open<'track'>(
    TrackEditor,
    { kind: 'track', effect: 'mask', amount: 0.7, points: [{ x: 0.2, y: 0.1, frame: 0, positive: true }] },
    video,
  )
  await page.click('文字跟随')
  await page.type('跟随文字', '红色纸船')
  await page.type('文字颜色', '#ee3322')
  await page.click('主体调色')
  expect(read().spec).toMatchObject({ effect: 'tintSubject', color: '#EE3322' })
  expect(read().spec.caption).toBeUndefined()
  await page.click('主体模糊')
  expect(read().spec.color).toBeUndefined()
  await page.click('文字跟随')
  expect(read().spec).toMatchObject({ caption: '红色纸船', color: '#EE3322' })
  expect(studioProblem(read(), { kind: 'track' }, 'video')).toBeNull()
})

it('retains a positive first-frame anchor when earlier marks are removed out of order', async () => {
  const { page, draw, loaded, read } = open<'track'>(
    TrackEditor,
    {
      kind: 'track',
      effect: 'spotlight',
      amount: 0.6,
      points: [
        { frame: 0, x: 0.1, y: 0.1, positive: true },
        { frame: 4, x: 0.1, y: 0.1, positive: false },
      ],
    },
    video,
  )
  await loaded()
  await draw('追踪画板', [320, 180])
  await page.click('删除标记 1')
  expect(read().spec.points).toEqual([
    { frame: 0, x: 0.75, y: 0.75, positive: true },
    { frame: 4, x: 0.1, y: 0.1, positive: false },
  ])
  expect(studioProblem(read(), { kind: 'track' }, 'video')).toBeNull()
})

it('previews the retimed turn of one subject and leaves the second brush stroke independent', async () => {
  const { page, draw, read } = open<'move'>(MoveEditor, { kind: 'move', steps: 15, tracks: [] }, image)
  await page.fire('load', 'studio-surface-source')
  await draw('轨迹画板', [20, 30], [220, 30], [220, 230])
  await page.click('插入点')
  await page.type('到达时间（秒）', '2')
  expect(page.text()).toContain('已保留原时间')
  await page.type('到达时间（秒）', '4')
  await page.type('轨迹半径', '0.125')
  await page.click('添加主体')
  await page.type('主体名称', '海鸥')
  await draw('轨迹画板', [120, 80], [420, 130])
  await page.type('预览进度', '64')
  expect(page.styleOf('motion-marker')).toMatchObject({ left: '50%', top: '50%' })
  expect(read().spec.tracks).toMatchObject([
    {
      radius: 0.125,
      points: [
        { t: 0, x: 0, y: 0 },
        { t: 0.5, x: 0.5, y: 0 },
        { t: 0.8, x: 0.5, y: 0.5 },
        { t: 1, x: 0.5, y: 1 },
      ],
    },
    {
      name: '海鸥',
      points: [
        { t: 0, x: 0.25, y: 0.25 },
        { t: 1, x: 1, y: 0.5 },
      ],
    },
  ])
  expect(studioProblem(read(), { kind: 'move' }, 'video')).toBeNull()
})

it('imports a motion hint and a tracked center, keeping pauses and offering uncropped coordinates for points outside the frame', async () => {
  const points = [
    { x: 0.25, y: 0, t: 0 },
    { x: 0.25, y: 0, t: 0.4 },
    { x: 0.75, y: 0.5, t: 1 },
  ]
  const tracking = { mask: { ...video, asset: `${'c'.repeat(64)}.mp4` }, points }
  const { page, read } = open<'move'>(MoveEditor, { kind: 'move', steps: 30, tracks: [] }, image, {
    hint: card('hint', { motion: { subject: '纸船', points } }),
    clip: card('clip', undefined, { ...video, tracking }),
  })
  await page.fire('change', '复用轨迹', {}, { value: '0' })
  await page.fire('change', '复用轨迹', {}, { value: '1' })
  expect(page.text()).toContain('2 个点已移到画面边缘')
  await page.click('改为按比例铺满')
  expect(read().spec.tracks).toMatchObject([
    { name: '纸船', points },
    { name: 'clip', points },
  ])
})

it('reuses only the pose across cards and discards the old driver face on video replacement', async () => {
  const other = { ...video, asset: `${'d'.repeat(64)}.mp4` }
  const saved = { ...pose, roll: 10, yaw: -7, pitch: 12, eyes: 0.4, smile: 0.35, mouth: 0.3, motion: 0.45, gazeX: 0.3, gazeY: -0.4 }
  const { page, draw, read, loaded } = open<'portrait'>(PortraitEditor, pose, image, {
    expression: card('expression', { studio: { spec: saved, media: [image] } }),
    first: card('first', undefined, video),
    second: card('second', undefined, other),
  })
  await page.fire('load', 'studio-surface-source')
  await draw('原图人脸', [320, 180], [120, 80])
  await page.click('微笑')
  expect(read().spec.smile).toBeGreaterThan(0)
  await page.type('水平视线数值', '-35')
  await page.press('水平视线数值', 'Enter')
  expect(read().spec).toMatchObject({ gazeX: -0.35, yaw: 0 })
  await page.click('选择表演视频')
  await page.click('选择素材：first')
  await loaded()
  await draw('驱动人脸', [20, 80], [220, 230])
  await page.fire('change', '复用表情', {}, { value: '0' })
  expect(read()).toEqual({
    spec: { ...saved, face: [0.25, 0.25, 0.75, 0.75], driverFace: [0, 0.25, 0.5, 1], motion: 1 },
    media: [image, video],
  })
  await page.click('更换表演视频')
  await page.click('选择素材：second')
  expect(read().media).toEqual([image, other])
  expect(read().spec.driverFace).toBeUndefined()
  await page.click('移除表演视频')
  expect(read().media).toEqual([image])
  expect(studioProblem(read(), { kind: 'portrait' }, 'image')).toBeNull()
})
