import type { ProjectDocument } from '@picreation/core'
import { defaultRecipe, IMAGE, type Result } from '@picreation/kernel/shared/image'
import { studioProblem, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioData, StudioKind } from '@picreation/plugin-api'
import { useState, type ComponentType } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { CleanEditor } from './CleanEditor'
import type { EditorProps } from './fields'
import { KeyerEditor } from './KeyerEditor'
import { MatteEditor } from './MatteEditor'
import { MoveEditor } from './MoveEditor'
import { PinsEditor } from './PinsEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      readonly observe: () => void
      constructor(notify: (boxes: { contentRect: { width: number; height: number } }[]) => void) {
        this.observe = () => notify([{ contentRect: { width: 400, height: 200 } }])
      }
      disconnect() {}
    },
  )
})

const video: StudioMedia = { kind: 'video', asset: `${'a'.repeat(64)}.mp4`, width: 832, height: 480, fps: 6, duration: 1 }
const still: StudioMedia = { kind: 'image', asset: `${'b'.repeat(64)}.png`, width: 832, height: 480 }
const mask = { ...video, asset: `${'c'.repeat(64)}.mp4` }
const short = { ...video, asset: `${'d'.repeat(64)}.mp4`, duration: 0.5 }
const backdrop = { ...still, asset: `${'e'.repeat(64)}.png`, width: 960 }
const pins: EditorProps<'pins'>['spec'] = { kind: 'pins', mode: 'points', points: [], opacity: 1, size: 0.25 }
const pinFrames: NonNullable<StudioData['pinFrames']> = [
  [
    [0.2, 0.1, true],
    [0.1, 0.4, false],
  ],
  [
    [0.2, 0.3, true],
    [0.1, 0.3, false],
  ],
  [
    [1, 0.7, false],
    [0.2, 0.5, true],
  ],
  [
    [0.6, 0.3, true],
    [0.4, 0.2, false],
  ],
  [
    [0.6, 0.3, true],
    [0.7, 0.1, false],
  ],
  [
    [0.8, 0.1, true],
    [0.9, 0.4, true],
  ],
]
const recipe = defaultRecipe({ model: 'm', tier: '', width: 832, height: 480, count: 1 }, { models: [], backends: [] })
const tracked: Result = {
  ...video,
  asset: `${'f'.repeat(64)}.mp4`,
  studioData: { pinFrames },
  made: {
    inputs: [],
    recipe: {
      ...recipe,
      creation: {
        studio: {
          media: [video],
          spec: {
            ...pins,
            points: [
              { x: 0.2, y: 0.1 },
              { x: 0.1, y: 0.4 },
            ],
          },
        },
      },
    },
  },
}
const card = (id: string, file: Result) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, recipe: null, results: [file], current: 0, size: 320 },
})

function open<K extends StudioKind>(Editor: ComponentType<EditorProps<K>>, spec: EditorProps<K>['spec'], result?: Result) {
  const nodes: ProjectDocument['nodes'] =
    spec.kind === 'move'
      ? { pins: card('pins', tracked) }
      : {
          still: card('still', still),
          bg: card('bg', backdrop),
          short: card('short', short),
          clip: card('clip', {
            ...video,
            tracking: {
              mask,
              points: [
                { t: 0, x: 0, y: 0 },
                { t: 1, x: 1, y: 1 },
              ],
            },
          }),
        }
  const { store } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  let current = { spec, media: [spec.kind === 'move' ? still : video] }
  function Shell() {
    const [draft, update] = useState(current)
    const [prompt, setPrompt] = useState('')
    return (
      <Editor
        {...draft}
        {...(result && { result })}
        store={store}
        tool={{ kind: spec.kind }}
        prompt={prompt}
        setPrompt={setPrompt}
        set={(next, media = draft.media) => {
          current = { spec: next, media }
          update(current)
        }}
      />
    )
  }
  const page = mount(<Shell />)
  const pick = async (button: string, name: string) => {
    await page.click(button)
    await page.click(`选择素材：${name}`)
  }
  const number = async (name: string, n: number) => {
    await page.type(`${name}数值`, `${n}`)
    await page.press(`${name}数值`, 'Enter')
  }
  const choose = (label: string, value: string) => page.fire('change', label, {}, { value })
  const pointer = (type: string, x: number, y: number, pin?: number) =>
    page.fire(
      type,
      pin === undefined ? '多点追踪画板' : 'motion-point',
      { pointerId: 1, isPrimary: true, button: 0, clientX: x + 20, clientY: y + 10 },
      { getBoundingClientRect: () => ({ left: 20, top: 10, width: 400, height: 200 }), dataset: { point: pin } },
    )
  const mark = async (x: number, y: number) => {
    await pointer('pointerdown', x, y)
    await pointer('pointerup', x, y)
  }
  const loaded = () => page.fire('loadeddata', '视频画面', {}, { readyState: 4, currentTime: 0 })
  return { page, pick, choose, number, mark, loaded, pointer, read: () => current }
}

it('accepts at most eight distinct pins on a decoded first frame and cancels a drag without moving its anchor', async () => {
  const { page, read, mark, loaded, pointer } = open<'pins'>(PinsEditor, pins)
  await mark(40, 10)
  await loaded()
  await mark(100, 100)
  await mark(100, 100)
  expect(page.text()).toContain('追踪点不能重合')
  for (let i = 1; i <= 8; i++) await mark(i * 40, 50)
  expect(read().spec.points).toHaveLength(8)
  await pointer('pointerdown', 100, 100, 0)
  await pointer('pointermove', 200, 150)
  expect(page.styleOf('motion-point')).toMatchObject({ left: '50%', top: '75%' })
  await page.key('Escape')
  await pointer('pointerup', 200, 150)
  expect(read().spec.points[0]).toEqual({ x: 0.25, y: 0.5 })
  await page.key('ArrowRight')
  expect(read().spec.points[0]?.x).toBeCloseTo(0.25 + 1 / video.width)
  await page.key('Delete')
  expect(read().spec.points[0]).toEqual({ x: 0.1, y: 0.25 })
  expect(studioProblem(read(), { kind: 'pins' }, 'video')).toBeNull()
})

it('maps all four image corners through perspective and uses only the chosen anchor when switching to a sticker', async () => {
  const { page, read, pick, number, loaded, mark } = open<'pins'>(PinsEditor, pins)
  await loaded()
  await page.click('四角贴图')
  await pick('选择贴图', 'still')
  const corners = [
    [40, 20],
    [320, 30],
    [380, 190],
    [60, 160],
  ] as const
  for (const [x, y] of corners) await mark(x, y)
  expect(studioProblem(read(), { kind: 'pins' }, 'video')).toBeNull()
  const matrix = String(page.styleOf('pin-art')?.transform).slice(9, -1).split(',').map(Number)
  const project = (x: number, y: number, offset: number) =>
    (matrix[offset]! * x + matrix[offset + 4]! * y + matrix[offset + 12]!) / (matrix[3]! * x + matrix[7]! * y + matrix[15]!)
  for (const [i, [x, y]] of corners.entries()) {
    const u = i === 1 || i === 2 ? 400 : 0,
      v = i >= 2 ? 200 : 0
    expect(project(u, v, 0)).toBeCloseTo(x)
    expect(project(u, v, 1)).toBeCloseTo(y)
  }
  await page.click('跟随贴纸')
  await page.click('仅用第 4 点')
  await number('贴纸宽度', 32)
  await number('不透明度', 65)
  expect(page.styleOf('pin-art')).toMatchObject({ left: '15%', top: '80%', width: '32%' })
  expect(read().spec).toEqual({ kind: 'pins', mode: 'stamp', points: [{ x: 0.15, y: 0.8 }], size: 0.32, opacity: 0.65 })
  await page.click('追踪点')
  expect(read().media).toEqual([video])
  await page.click('跟随贴纸')
  expect(read().media).toEqual([video, still])
})

it('rejects a crossed surface, then accepts a corrected corner order without replacing the artwork', async () => {
  const { page, read, pick, loaded, mark } = open<'pins'>(PinsEditor, { ...pins, mode: 'surface' })
  await loaded()
  await pick('选择贴图', 'still')
  for (const [x, y] of [
    [0, 0],
    [400, 0],
    [0, 200],
    [400, 200],
  ] as const)
    await mark(x, y)
  expect(page.text()).toContain('四角不能交叉')
  expect(page.styleOf('pin-art')).toBeUndefined()
  expect(studioProblem(read(), { kind: 'pins' }, 'video')).not.toBeNull()
  await page.click('删除追踪点 3')
  await mark(0, 200)
  expect(studioProblem(read(), { kind: 'pins' }, 'video')).toBeNull()
})

it('inspects a hidden frame on the original clip without stamping the invisible sample or changing the draft', async () => {
  const { page, read, loaded } = open<'pins'>(PinsEditor, pins, tracked)
  await page.click('检查追踪')
  await loaded()
  expect(page.tagged('video')[0]?.src).toContain(video.asset)
  await page.click('下一处隐藏')
  expect(page.valueOf('帧号')).toBe('2')
  await page.fire('seeked', '视频画面')
  expect(page.text()).toContain('1 · 隐藏')
  expect(page.tagged('i')).toHaveLength(1)
  expect(page.styleOf('motion-point')).toMatchObject({ left: '20%', top: '50%' })
  await page.click('检查追踪点 2')
  await page.click('下一处隐藏')
  expect(page.valueOf('帧号')).toBe('3')
  await page.click('返回首帧编辑')
  expect(read()).toEqual({ spec: pins, media: [video] })
})

it('retimes only the selected visible run in Wan-Move and refuses to join isolated samples', async () => {
  const { page, read, choose } = open<'move'>(MoveEditor, { kind: 'move', steps: 30, tracks: [] })
  await choose('复用轨迹', '0')
  expect(page.text()).toContain('第 3–5 帧')
  expect(read().spec.tracks).toHaveLength(0)
  await choose('选择可见片段', '1')
  expect(read().spec.tracks[0]?.points).toEqual([
    { t: 0, x: 0.6, y: 0.3 },
    { t: 0.5, x: 0.6, y: 0.3 },
    { t: 1, x: 0.8, y: 0.1 },
  ])
  await choose('复用轨迹', '1')
  expect(page.text()).toContain('没有连续可见的两帧')
  expect(read().spec.tracks).toHaveLength(1)
  expect(studioProblem(read(), { kind: 'move' }, 'video')).toBeNull()
})

it('uses only the first frame of a shorter matte video and never substitutes a background for a removed mask', async () => {
  const { page, read, pick, choose } = open<'matte'>(MatteEditor, { kind: 'matte', background: 'transparent', color: '#FFFFFF' })
  await pick('选择蒙版', 'short')
  await page.type('视频寻帧', '3')
  expect(page.tagged('video').some((item) => item.src?.includes(short.asset))).toBe(false)
  await page.click('首帧合成')
  expect(page.valueOf('帧号')).toBe('0')
  await page.click('图片')
  await pick('选择背景图', 'bg')
  expect(read().media).toEqual([video, short, backdrop])
  expect(studioProblem(read(), { kind: 'matte' }, 'video')).toBeNull()
  await page.click('移除蒙版')
  expect(read().media).toEqual([video])
  await choose('复用追踪蒙版', mask.asset)
  expect(read().media).toEqual([video, mask, backdrop])
  await page.click('纯色')
  await page.type('背景颜色', '#22aa44')
  expect(read()).toEqual({ spec: { kind: 'matte', background: 'color', color: '#22AA44' }, media: [video, mask] })
})

it('rejects a short moving mask and keeps preview feather separate from original-pixel growth and work scale', async () => {
  const { page, read, pick, choose, number } = open<'clean'>(CleanEditor, { kind: 'clean', scale: 1, window: 40, grow: 0 })
  await pick('选择蒙版', 'short')
  expect(page.text()).toContain('蒙版视频')
  expect(read().media).toEqual([video])
  await page.click('取消选择素材')
  await choose('复用追踪蒙版', mask.asset)
  await number('蒙版扩张', 12)
  await number('预览羽化', 17)
  await number('推理缩放', 33)
  await number('处理窗口', 21)
  expect(page.text()).toContain('275 × 158')
  expect(read()).toEqual({ spec: { kind: 'clean', scale: 0.33, window: 21, grow: 12 }, media: [video, mask] })
  expect(studioProblem(read(), { kind: 'clean' }, 'video')).toBeNull()
  await pick('更换蒙版', 'still')
  await page.type('视频寻帧', '3')
  expect(page.tagged('img').some((item) => item.src?.includes(still.asset))).toBe(true)
})

it('keeps the low-memory choice when switching the keyer from EdgeTAM to a matched still to automatic inference', async () => {
  const { page, read, pick, choose } = open<'keyer'>(KeyerEditor, { kind: 'keyer', hint: 'none', lowMemory: false })
  await choose('复用追踪蒙版', mask.asset)
  await page.fire('click', '低显存模式', {}, { type: 'checkbox', checked: true })
  expect(read()).toEqual({ spec: { kind: 'keyer', hint: 'video', lowMemory: true }, media: [video, mask] })
  await pick('更换蒙版', 'bg')
  expect(page.text()).toContain('蒙版宽高')
  await page.click('选择素材：still')
  expect(read().spec.hint).toBe('image')
  expect(read().media).toEqual([video, still])
  expect(studioProblem(read(), { kind: 'keyer' }, 'video')).toBeNull()
  await page.click('移除蒙版')
  expect(read()).toEqual({ spec: { kind: 'keyer', hint: 'none', lowMemory: true }, media: [video] })
})
