import type { NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE, NOTHING_OFFERED, type Result } from '@picreation/kernel/shared/image'
import { storyShot } from '@picreation/kernel/shared/shotTable'
import { studioDefault, studioOutput, studioProblem, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { linOf, storyOf } from '../../storyboard/fakeStory'
import { GradeEditor } from './GradeEditor'
import { InkEditor } from './InkEditor'
import { TryonEditor } from './TryonEditor'
import { TweenEditor } from './TweenEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('HTMLImageElement', class {})
  vi.stubGlobal(
    'HTMLVideoElement',
    class {
      static [Symbol.hasInstance](node: HTMLElement) {
        return node.tagName === 'VIDEO'
      }
    },
  )
})
afterEach(() => {
  vi.restoreAllMocks()
})

const image = (id: string, width = 800): StudioMedia => ({ kind: 'image', asset: `${id.repeat(64)}.png`, width, height: 400 })
const a = image('a'),
  b = image('b'),
  c = image('c'),
  d = image('d')
const video: StudioMedia = { kind: 'video', asset: `${'e'.repeat(64)}.mp4`, width: 800, height: 400, fps: 23.976, duration: 2.25 }
const base = defaultRecipe({ model: 'art', tier: '', width: 800, height: 400, count: 1 }, NOTHING_OFFERED)
const recipe = (studio: Studio) => ({ ...base, output: studioOutput(studio), creation: { studio } })
const card = (id: string, result: Result, shotId?: string): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, recipe: null, results: [result], current: 0, size: 320, shotId },
})

function open(initial: Studio, nodes: Record<string, NodeRecord> = {}, result?: Result, maxInputs = 12) {
  const { store } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] }, backend: NOTHING_OFFERED })
  const tool = { kind: initial.spec.kind, maxInputs }
  let draft = initial
  function Panel() {
    const [{ spec, media }, change] = useState(initial)
    const [prompt, setPrompt] = useState('')
    const set = (next: Studio['spec'], items = media) => {
      draft = { spec: next, media: items }
      change(draft)
    }
    const props = { store, media, tool, set, prompt, setPrompt, ...(result && { result }) }
    if (spec.kind === 'ink') return <InkEditor {...props} spec={spec} />
    if (spec.kind === 'tween') return <TweenEditor {...props} spec={spec} />
    if (spec.kind === 'grade') return <GradeEditor {...props} spec={spec} />
    if (spec.kind === 'tryon') return <TryonEditor {...props} spec={spec} />
    throw new Error(`Unexpected editor: ${spec.kind}`)
  }
  const page = mount(<Panel />)
  const pick = async (label: string, name: string) => {
    await page.click(label)
    await page.click(`选择素材：${name}`)
  }
  const commit = async (label: string, value: number) => {
    await page.type(`${label}数值`, String(value))
    await page.press(`${label}数值`, 'Enter')
  }
  return { ...page, pick, commit, read: () => draft, problem: () => studioProblem(draft, tool, studioOutput(draft)) }
}

it('keeps the chosen illustration active across a reorder and enforces the local batch limit', async () => {
  const page = open(studioDefault('ink', a), { 月: card('月', b), 海: card('海', c) }, undefined, 2)
  await page.pick('添加原图', '月')
  expect(page.said()).not.toContain('添加原图')
  await page.click('前移原图 2')
  await page.click('细节')
  expect(page.read()).toEqual({ media: [b, a], spec: { kind: 'ink', style: 1 } })
  await page.pick('更换原图 1', '海')
  await page.click('移除原图 1')
  expect(page.read().media).toEqual([a])
  expect(page.said()).toContain('添加原图')
})

it('matches ordered storyboard stills with their own line drawings and never presents the old style as a new result', async () => {
  const story = storyOf('s', '前')
  story['story/episode-1']!.params.shots = [storyShot('s', { action: '前' }), storyShot('t', { action: '后' })]
  const saved: Studio = { media: [a, b], spec: { kind: 'ink', style: 0 } }
  const result = { ...c, extras: [d], made: { recipe: recipe(saved), inputs: [] } }
  const page = open(studioDefault('ink', a), { ...story, 后: card('后', b, 't'), 前: card('前', a, 's') }, result)
  await page.click('用分镜替换整组原图')
  expect(page.read().media).toEqual([a, b])
  await page.click('查看原图 2')
  await page.click('对照上次提线')
  expect(page.tagged('img').find((img) => img.alt === '上次提线 2')?.src).toContain(d.asset)
  await page.click('细节')
  expect(page.tagged('img')[0]?.src).toContain(b.asset)
  expect(page.said()).not.toContain('对照上次提线')
})

it('distinguishes the requested in-betweens from the preview length even below one second', async () => {
  const page = open(studioDefault('tween', a), { 异: card('异', image('f', 480)), 终: card('终', b) })
  await page.pick('选择尾帧', '异')
  expect(page.text()).toContain('首尾帧尺寸不同')
  expect(page.problem()).toBeTruthy()
  await page.pick('更换尾帧', '终')
  await page.click('交换首尾帧')
  await page.commit('中间帧数', 1)
  await page.commit('帧率', 30)
  expect(page.read()).toEqual({ media: [b, a], spec: { kind: 'tween', count: 1, fps: 30 } })
  expect(page.text()).toContain('预览片 · 3 帧 · 0.1 秒')
  expect(page.problem()).toBeNull()
})

it('reuses the chosen intermediate PNG, not the video, even after changing the draft count', async () => {
  const saved: Studio = { media: [a, b], spec: { kind: 'tween', count: 2, fps: 8 } }
  const result = { ...video, fps: 8, duration: 0.5, extras: [c, d], made: { recipe: recipe(saved), inputs: [] } }
  const page = open(saved, {}, result)
  await page.commit('中间帧数', 1)
  await page.click('上次补间')
  expect(page.tagged('video')[0]?.src).toContain(video.asset)
  await page.click('查看中间帧 2')
  expect(page.tagged('img')[0]?.src).toContain(d.asset)
  await page.click('用作尾帧')
  expect(page.read()).toEqual({ media: [a, d], spec: { kind: 'tween', count: 1, fps: 8 } })
  expect(page.tagged('img').find((img) => img.alt === '尾帧')?.src).toContain(d.asset)
})

it('replaces a reference with another card’s actual LUT and keeps fractional strength when switching back', async () => {
  const lut = 'A'.repeat(39304)
  const saved: Studio = { spec: { kind: 'grade', strength: 0.8 }, media: [b, c] }
  const other = card('黄昏', { ...d, studioData: { lut }, made: { recipe: recipe(saved), inputs: [] } })
  other.params.recipe = recipe({ spec: { kind: 'grade', lut: 'B'.repeat(39304), strength: 1 }, media: [d] })
  const page = open(studioDefault('grade', a), { 黄昏: other, 山: card('山', c), 船: card('船', video) })
  await page.pick('选择参考图', '山')
  await page.pick('更换调色素材', '船')
  expect(page.tagged('video')[0]?.src).toContain(video.asset)
  expect(page.tagged('img')[0]?.src).toContain(c.asset)
  await page.commit('调色强度', 37.5)
  await page.fire('change', '项目调色表', {}, { value: 'result:0:黄昏' })
  expect(page.read()).toEqual({ spec: { kind: 'grade', strength: 0.375, lut }, media: [video] })
  expect(page.problem()).toBeNull()
  await page.pick('改用参考图', '山')
  expect(page.read()).toEqual({ spec: { kind: 'grade', strength: 0.375 }, media: [video, c] })
})

it('previews an unblended RGB cube on the paused frame, respecting channel order, interpolation and alpha', async () => {
  // Map (red, green, blue) to (green, blue, red) on the 17 equally spaced samples of each axis.
  const bytes = new Uint8Array(29478)
  const data = new DataView(bytes.buffer)
  for (let i = 0; i < 17 ** 3; i++) {
    const channels = [Math.floor(i / 17) % 17, Math.floor(i / 289), i % 17]
    channels.forEach((v, c) => data.setUint16(i * 6 + c * 2, Math.round((65535 * v) / 16), true))
  }
  const lut = btoa(String.fromCharCode(...bytes))
  const page = open({ spec: { kind: 'grade', lut, strength: 1 }, media: [video] })
  const create = document.createElement
  let preview: number[] = []
  const context = {
    drawImage() {},
    getImageData: () => ({ data: new Uint8ClampedArray([255, 0, 123, 90]) }),
    putImageData: (image: ImageData) => {
      preview = Array.from(image.data)
    },
  }
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    Object.assign(create(tag), tag === 'canvas' ? { getContext: () => context } : {}),
  )
  await page.fire('pause', '调色原片', {}, { paused: true, currentTime: 1.2, readyState: 2, videoWidth: 800, videoHeight: 400 })
  expect(preview).toEqual([0, 123, 255, 90])
  await page.commit('调色强度', 40)
  expect(preview).toEqual([153, 49, 176, 90])
  await page.fire('play', '调色原片', {}, { paused: false })
  expect(page.tagged('canvas')).toHaveLength(0)
})

it('uses the selected setting or tagged library picture as clothing without replacing the person or sampling choices', async () => {
  const material = {
    id: 'material/c',
    type: 'material',
    position: { x: 0, y: 0 },
    params: { source: { ...c, name: '雨衣' }, tags: ['透明'], collection: '道具', origin: '导入', created: 1 },
  }
  vi.spyOn(api, 'studioMediaInfo').mockResolvedValue(b)
  const page = open(studioDefault('tryon', a), { ...linOf(b.asset), [material.id]: material })
  await page.click('连体装')
  await page.click('模特穿着')
  await page.commit('采样步数', 46)
  await page.fire('click', '免分割模式', {}, { type: 'checkbox', checked: false })
  await page.click('复用服装')
  await page.click('复用角色设定：林夏')
  const spec = { kind: 'tryon', category: 'one-pieces', photo: 'model', steps: 46, free: false }
  expect(page.read()).toEqual({ spec, media: [a, b] })
  await page.click('复用服装')
  await page.type('搜索服装', '透明')
  expect(page.said()).not.toContain('复用角色设定：林夏')
  await page.click('复用素材库：雨衣')
  expect(page.read()).toEqual({ spec, media: [a, c] })
  expect(page.problem()).toBeNull()
})

it('does not let a cancelled wardrobe lookup overwrite a newer garment and its photo type', async () => {
  const pending = Promise.withResolvers<StudioMedia>()
  vi.spyOn(api, 'studioMediaInfo').mockReturnValueOnce(pending.promise)
  const saved: Studio = { media: [c, d], spec: { kind: 'tryon', category: 'bottoms', photo: 'flat-lay', steps: 48, free: false } }
  const other = card('旧卡', { ...image('1'), made: { recipe: recipe(saved), inputs: [] } })
  const page = open(studioDefault('tryon', a), { ...linOf(b.asset), 旧卡: other })
  await page.click('模特穿着')
  await page.click('复用服装')
  await page.click('复用角色设定：林夏')
  expect(page.text()).toContain('正在读取服装照')
  await page.click('取消复用服装')
  await page.click('复用服装')
  await page.click('复用下装 · 平铺图：旧卡 · 结果 1')
  await page.settle(() => pending.resolve(b))
  expect(page.read()).toEqual({ media: [a, d], spec: { kind: 'tryon', category: 'bottoms', photo: 'flat-lay', steps: 30, free: true } })
})
