import { IMAGE, type Result } from '@picreation/kernel/shared/image'
import { studioProblem, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioKind } from '@picreation/plugin-api'
import { useState, type ComponentType } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import type { EditorProps } from './fields'
import { RemakeEditor } from './RemakeEditor'
import { SeparateEditor } from './SeparateEditor'
import { wavePath } from './StudioWave'
import { VideoEditEditor } from './VideoEditEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'HTMLVideoElement',
    class {
      static [Symbol.hasInstance](node: HTMLElement) {
        return node.nodeName === 'VIDEO'
      }
    },
  )
})
afterEach(() => {
  vi.restoreAllMocks()
})

const video: StudioMedia = { kind: 'video', asset: `${'a'.repeat(64)}.mp4`, width: 640, height: 320, fps: 24, duration: 73 / 24 }
const audio: StudioMedia = { kind: 'audio', asset: `${'b'.repeat(64)}.wav`, width: 1024, height: 256, duration: 4 }
const image = (c: string): StudioMedia => ({ kind: 'image', asset: `${c.repeat(64)}.png`, width: 640, height: 320 })
const mask = { ...video, asset: `${'c'.repeat(64)}.mp4` }
const track = {
  ...video,
  asset: `${'d'.repeat(64)}.mp4`,
  tracking: {
    mask,
    points: [
      { x: 0, y: 0, t: 0 },
      { x: 1, y: 1, t: 1 },
    ],
  },
}
const paint: EditorProps<'videoEdit'>['spec'] = { kind: 'videoEdit', mode: 'paint', invert: false, grow: 8, feather: 12, strength: 0.85 }
const separate: EditorProps<'separate'>['spec'] = { kind: 'separate', visual: 'none', anchors: [] }
const card = (id: string, result: Result) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, recipe: null, results: [result], current: 0, size: 320 },
})

function open<K extends StudioKind>(Editor: ComponentType<EditorProps<K>>, spec: EditorProps<K>['spec'], media: StudioMedia[] = [video]) {
  const nodes = { first: card('first', image('e')), second: card('second', image('f')), clip: card('clip', track) }
  const { store, disconnect } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  const createCard = vi.fn<NonNullable<EditorProps<K>['createCard']>>().mockResolvedValue(undefined)
  let current = { spec, media }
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
        createCard={createCard}
        set={(spec, media = draft.media) => {
          current = { spec, media }
          change(current)
        }}
      />
    )
  }
  const page = mount(<Shell />)
  const select = async (a: number, b: number) => {
    const fire = (type: string, x: number) =>
      page.fire(
        type,
        '声音波形',
        { pointerId: 1, isPrimary: true, button: 0, clientX: 20 + 400 * x },
        { getBoundingClientRect: () => ({ left: 20, width: 400 }) },
      )
    await fire('pointerdown', a)
    await fire('pointermove', b)
    await fire('pointerup', b)
  }
  const tick = (at: string) => page.fire('click', at, {}, { type: 'checkbox', checked: true })
  const pick = async (label: string, id: string) => {
    await page.click(label)
    await page.click(`选择素材：${id}`)
  }
  return { page, select, tick, pick, disconnect, createCard, read: () => current }
}

it('scrubs the tracking mask itself, not the tracked composite or a static poster, and sends the repair settings', async () => {
  const { page, read, tick } = open<'videoEdit'>(VideoEditEditor, paint)
  await page.fire('change', '复用追踪蒙版', {}, { value: mask.asset })
  expect(page.tagged('video').find((v) => v['aria-label'] === '蒙版画面')?.src).toContain(mask.asset)
  await page.fire('loadeddata', '蒙版画面', {}, { readyState: 4, currentTime: 0 })
  await page.type('视频寻帧', '36')
  expect(page.text()).toContain('正在读取蒙版画面')
  await page.fire('seeked', '蒙版画面')
  expect(page.text()).not.toContain('正在读取蒙版画面')
  await page.click('局部修复')
  await tick('反选蒙版')
  for (const [name, value] of [
    ['扩张', 14],
    ['羽化', 10],
    ['重绘强度', 63],
  ] as const) {
    await page.type(`${name}数值`, String(value))
    await page.press(`${name}数值`, 'Enter')
  }
  expect(read()).toEqual({
    spec: { kind: 'videoEdit', mode: 'repair', invert: true, grow: 14, feather: 10, strength: 0.63 },
    media: [video, mask],
  })
  expect(studioProblem(read(), { kind: 'videoEdit' }, 'video')).toBeNull()
})

it('drops the mask when dubbing, allows a sub-second lock, and restores the mask without sending the lock on a repaint', async () => {
  const { page, read, select } = open<'videoEdit'>(VideoEditEditor, paint, [video, mask])
  await page.click('重新配音')
  await select(0.6, 0.2)
  await page.type('锁定终点（秒）', '0.821')
  expect(read().media).toEqual([video])
  expect(read().spec.lock).toEqual([0.608, 0.821])
  expect(studioProblem(read(), { kind: 'videoEdit' }, 'video')).toBeNull()
  await page.click('局部重绘')
  expect(read()).toEqual({ spec: paint, media: [video, mask] })
})

it('orders modified images by frame even after replacing one image and moving it past the other', async () => {
  const { page, read, pick } = open<'remake'>(RemakeEditor, { kind: 'remake', frames: [] })
  await page.type('视频寻帧', '50')
  await pick('添加修改图', 'first')
  await pick('替换修改图', 'second')
  await page.type('视频寻帧', '12')
  await pick('添加修改图', 'first')
  expect(read()).toEqual({ spec: { kind: 'remake', frames: [12, 50] }, media: [video, image('e'), image('f')] })
  await page.type('视频寻帧', '65')
  await page.click('移动关键帧 1 到当前帧')
  expect(read()).toEqual({ spec: { kind: 'remake', frames: [50, 65] }, media: [video, image('f'), image('e')] })
  await page.click('跳到第 50 帧')
  expect(page.valueOf('帧号')).toBe('50')
  await page.click('删除关键帧 1')
  expect(read().media).toEqual([video, image('e')])
  expect(studioProblem(read(), { kind: 'remake' }, 'video')).toBeNull()
})

it('allows the last real partial frame with explicit adaptation, but does not pin a padding frame', async () => {
  const source = { ...video, fps: 30, duration: 1.01, width: 639 }
  const { page, tick } = open<'remake'>(RemakeEditor, { kind: 'remake', frames: [] }, [source])
  const last = () => Number(page.tagged('input').find((input) => input['aria-label'] === '视频寻帧')?.max)
  expect(last()).toBe(23)
  await tick('适配非标准片段')
  expect(last()).toBe(24)
  expect(page.text()).toContain('片尾补 14 帧')
})

it('never writes a captured original into a different project after encoding started', async () => {
  const { page, createCard, disconnect } = open<'remake'>(RemakeEditor, { kind: 'remake', frames: [] })
  const encode = Promise.withResolvers<Blob>()
  const create = document.createElement
  vi.spyOn(document, 'createElement').mockImplementation((tag) => {
    const element = create(tag)
    if (tag === 'canvas') Object.assign(element, { toBlob: (send: BlobCallback) => void encode.promise.then(send) })
    return element
  })
  const imported = vi.spyOn(api, 'importImage').mockResolvedValue(image('e').asset)
  await page.fire('loadedmetadata', '原片画面', {}, { readyState: 4, currentTime: 0 })
  await page.fire('loadeddata', '原片画面')
  await page.click('提取原帧到画布')
  expect(page.text()).toContain('正在提取原帧')
  disconnect()
  await page.settle(() => encode.resolve(new Blob(['frame'])))
  expect(imported).not.toHaveBeenCalled()
  expect(createCard).not.toHaveBeenCalled()
  expect(page.text()).toContain('连接或编辑权限已更改')
})

it('keeps overlapping positive and negative cues in priority order, including a backwards drag and a keyboard mark', async () => {
  const { page, read, select } = open<'separate'>(SeparateEditor, separate, [audio])
  await select(0.75, 0.25)
  await page.click('排除声音')
  await select(0, 0.5)
  await page.click('前移标记 2')
  await page.type('标记 1终点（秒）', '1.125')
  for (const key of ['Home', 'Enter', 'ArrowRight', 'Enter']) await page.fire('keydown', '声音波形', { key })
  expect(read().spec.anchors).toEqual([
    { start: 0, end: 1.125, positive: false },
    { start: 1, end: 3, positive: true },
    { start: 0, end: 0.04, positive: false },
  ])
  expect(page.said()).not.toContain('选择蒙版')
  expect(studioProblem(read(), { kind: 'separate', audio: true }, 'audio')).toBeNull()
})

it('changes the visual cue from a tracked movie to a masked first frame without losing time cues', async () => {
  const { page, read, pick, select } = open<'separate'>(SeparateEditor, separate)
  await select(0.25, 0.5)
  await page.fire('change', '复用追踪蒙版', {}, { value: mask.asset })
  expect(read().spec.visual).toBe('video')
  expect(read().media[1]).toEqual(mask)
  await pick('更换蒙版', 'first')
  expect(read().spec.visual).toBe('image')
  expect(page.text()).toContain('仅取首帧')
  expect(studioProblem(read(), { kind: 'separate', video: true, audio: true }, 'audio')).toBeNull()
  await page.click('移除蒙版')
  expect(read()).toEqual({ spec: { ...separate, anchors: [{ start: 0.76, end: 1.521, positive: true }] }, media: [video] })
})

it('preserves peaks on the right channel and does not stretch a short soundtrack through a silent tail', () => {
  const left = new Float32Array(256),
    right = new Float32Array(256)
  left[0] = 0.5
  right[255] = -1
  const path = wavePath({ sampleRate: 256, numberOfChannels: 2, duration: 1, getChannelData: (i) => (i ? right : left) }, 2)
  expect(path).toBe('M0.5 17V47M255.5 2V62')
})
