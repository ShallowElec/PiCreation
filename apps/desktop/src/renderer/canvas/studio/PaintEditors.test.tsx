import type { NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE, NOTHING_OFFERED, type Result } from '@picreation/kernel/shared/image'
import { storyShot } from '@picreation/kernel/shared/shotTable'
import { studioDefault, studioInstructions, studioProblem, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { linOf, storyOf } from '../../storyboard/fakeStory'
import { ColorizeEditor } from './ColorizeEditor'
import { FusionEditor } from './FusionEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const image = (id: string, width = 800): StudioMedia => ({ kind: 'image', asset: id.repeat(64) + '.png', width, height: 400 })
const [a, b, c, d] = [image('a'), image('b'), image('c', 200), image('d')] as const
const card = (id: string, item: StudioMedia, shotId?: string): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, recipe: null, current: 0, size: 320, results: [item], shotId },
})
const base = defaultRecipe({ model: 'paint', tier: '', width: 800, height: 400, count: 1 }, NOTHING_OFFERED)
const recipe = (studio: Studio) => ({ ...base, prompt: '旧镜头', creation: { studio } })
const colorize = { kind: 'colorize' as const, closeGaps: true, propagate: true, corrections: [] }

function open(
  initial: Studio,
  nodes: Record<string, NodeRecord> = {},
  maxInputs = initial.spec.kind === 'fusion' ? 4 : 14,
  result?: Result,
) {
  const { store } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] }, backend: NOTHING_OFFERED })
  let current = { ...initial, prompt: '海边等船' }
  function Panel() {
    const [draft, save] = useState(current)
    const { spec, media, prompt } = draft
    const set = (next: Studio['spec'], inputs = media, words = prompt) => {
      current = { spec: next, media: inputs, prompt: words }
      save(current)
    }
    const props = { store, media, prompt, set, setPrompt: (text: string) => set(spec, media, text), tool: { kind: spec.kind, maxInputs } }
    if (spec.kind === 'colorize') return <ColorizeEditor {...props} {...(result && { result })} spec={spec} />
    if (spec.kind === 'fusion') return <FusionEditor {...props} spec={spec} />
  }
  const page = mount(<Panel />)
  const pick = async (action: string, which: string) => {
    await page.click(action)
    await page.click(`选择素材：${which}`)
  }
  const tap = async (index: number, end = 'pointerup') => {
    const label = index ? `第 ${index} 张线稿修正区` : '彩色参考图取色区'
    await page.fire('load', 'studio-surface-source')
    const event = { isPrimary: true, button: 0, pointerId: 1, clientX: 130, clientY: 80 }
    await page.fire('pointerdown', label, event, { getBoundingClientRect: () => ({ left: 100, top: 20, width: 120, height: 80 }) })
    await page.fire(end, label, event)
  }
  return { ...page, tap, pick, draft: () => current, choose: (value: string) => page.fire('change', '参考组来源', {}, { value }) }
}

it('samples actual visible reference colours and submits taps in target coordinates, not the reference or its margins', async () => {
  const page = open(studioDefault('colorize', a), { 线: card('线', b), 侧面: card('侧面', c) })
  const make = document.createElement
  const pixels = new Uint8ClampedArray([0, 0, 0, 0, 10, 160, 190, 255, 240, 2, 55, 255, 240, 2, 55, 255])
  const context = { drawImage() {}, getImageData: () => ({ data: pixels }) }
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    Object.assign(make(tag), tag === 'canvas' ? { getContext: () => context } : {}),
  )
  await page.fire('load', 'colorize-original', {}, { naturalWidth: 4, naturalHeight: 1 })
  expect(page.said().filter((s) => s.startsWith('选用 #'))).toEqual(['选用 #F00237', '选用 #0AA0BE'])
  await page.click('选用 #0AA0BE')
  await page.pick('添加对应线稿', '侧面')
  expect(page.text()).toContain('尺寸不同')
  await page.pick('更换对应线稿', '线')
  await page.pick('添加目标线稿', '侧面')
  await page.tap(1, 'pointercancel')
  expect(page.draft().spec).toMatchObject({ corrections: [] })
  await page.tap(1)
  expect(page.draft()).toMatchObject({ media: [a, b, c], spec: { corrections: [{ index: 0, x: 0.25, y: 0.75, color: '#0AA0BE' }] } })
  await page.click('移除修正点 1，#0AA0BE')
  expect(page.draft().spec).toMatchObject({ corrections: [] })
  await page.pick('更换彩色参考', '线')
  expect(page.said()).not.toContain('选用 #0AA0BE')
})

it('keeps fixes on their own occurrence through a swap, replacement and deletion, including duplicate drawings', async () => {
  const page = open({ spec: colorize, media: [a, b, c, d, c] }, { 新: card('新', a) }, 5)
  expect(page.said()).not.toContain('添加目标线稿')
  await page.type('修正颜色', '#123abc')
  await page.tap(1)
  await page.click('目标线稿 3')
  await page.type('修正颜色', '#DAB123')
  await page.tap(3)
  await page.click('前移目标线稿 3')
  expect(page.draft()).toMatchObject({
    media: [a, b, c, c, d],
    spec: {
      corrections: [
        { index: 0, color: '#123ABC' },
        { index: 1, color: '#DAB123' },
      ],
    },
  })
  await page.click('目标线稿 1')
  await page.pick('更换目标线稿 1', '新')
  expect(page.draft().spec).toMatchObject({ corrections: [{ index: 1, color: '#DAB123' }] })
  await page.click('移除目标线稿 1')
  expect(page.draft()).toMatchObject({ media: [a, b, c, d], spec: { corrections: [{ index: 0, color: '#DAB123' }] } })
  await page.fire('click', '逐张传色', {}, { type: 'checkbox', checked: false })
  await page.fire('click', '自动闭合缺口', {}, { type: 'checkbox', checked: false })
  expect(page.draft().spec).toMatchObject({ propagate: false, closeGaps: false })
  expect(studioProblem({ media: page.draft().media, spec: page.draft().spec }, { kind: 'colorize' }, 'image')).toBeNull()
})

it('appends displayed stills in storyboard order and lets the keyboard pinpoint a correction on the first drawing', async () => {
  const story = storyOf('s', '开门')
  story['story/episode-1']!.params.shots = [storyShot('s', { action: '开门' }), storyShot('t', { action: '进门' })]
  const page = open({ spec: colorize, media: [a, b] }, { ...story, 后: card('后', d, 't'), 前: card('前', c, 's') })
  await page.click('按分镜顺序追加线稿')
  expect(page.draft().media).toEqual([a, b, c, d])
  await page.fire('load', 'studio-surface-source')
  await page.fire('keydown', '第 1 张线稿修正区', { key: 'ArrowRight', shiftKey: true })
  await page.fire('keydown', '第 1 张线稿修正区', { key: 'Enter' })
  expect(page.draft().spec).toMatchObject({ corrections: [{ index: 0, x: 0.55, y: 0.5 }] })
})

it('aligns secondary colour results only with the ordered set they were produced from', async () => {
  const studio = { spec: colorize, media: [a, b, c, d] }
  const result = { ...image('e', 200), extras: [image('f')], made: { recipe: recipe(studio), inputs: [] } }
  const page = open(studio, {}, 14, result)
  await page.click('目标线稿 2')
  await page.click('对照上次上色')
  expect(page.tagged('img').find((item) => item.alt === '原图')?.src).toContain(image('f').asset)
  await page.tap(2)
  await page.click('前移目标线稿 2')
  expect(page.tagged('img').find((item) => item.alt === '原图')?.src).toContain(d.asset)
  expect(page.draft().spec).toMatchObject({ corrections: [{ index: 0 }] })
})

it('moves the role with the picture, preserves it on replacement, and sends numbered guidance rather than overwriting the prompt', async () => {
  const page = open(studioDefault('fusion', a), { 衣服: card('衣服', b), 道具: card('道具', c), 背景: card('背景', d) })
  for (const name of ['衣服', '道具', '背景']) await page.pick('添加参考图', name)
  expect(page.said()).not.toContain('添加参考图')
  await page.type('参考图 2 的用途', '服装：白斗篷')
  await page.click('前移参考图 2')
  await page.pick('更换参考图 2', '背景')
  await page.click('移除参考图 4')
  await page.fire('change', '参考图 2 的用途预设', {}, { value: '背景' })
  expect(page.draft()).toEqual({ spec: { kind: 'fusion', roles: ['服装：白斗篷', '背景', '道具'] }, media: [b, d, c], prompt: '海边等船' })
  expect(studioInstructions(page.draft(), page.draft().prompt).prompt).toBe('Image 1: 服装：白斗篷\nImage 2: 背景\nImage 3: 道具\n海边等船')
  await page.type('参考图 3 的用途', ' ')
  expect(page.text()).toContain('请填写')
})

it('reuses historical inputs without the old shot prompt and requires an explicit subset when this device supports only two inputs', async () => {
  const old = recipe({ spec: { kind: 'fusion', roles: ['主角', '服装', '道具', '背景'] }, media: [a, b, c, d] })
  const current = recipe(studioDefault('fusion', d))
  const source = card('旧卡', image('e'))
  source.params.recipe = current
  source.params.results = [{ ...image('e'), made: { recipe: old, inputs: [] } }]
  const page = open(studioDefault('fusion', d), { 旧卡: source }, 2)
  await page.click('复用参考组')
  await page.choose('result:0:旧卡')
  expect(page.text()).toContain('6 GB')
  await page.click('替换整组参考')
  expect(page.draft().media).toEqual([d])
  await page.fire('click', '选用参考 1：主角', {}, { type: 'checkbox', checked: true })
  await page.fire('click', '选用参考 3：道具', {}, { type: 'checkbox', checked: true })
  await page.click('替换整组参考')
  expect(page.draft()).toEqual({ spec: { kind: 'fusion', roles: ['主角', '道具'] }, media: [a, c], prompt: '海边等船' })
  expect(page.said()).not.toContain('添加参考图')
  await page.choose('card:旧卡')
  await page.click('替换整组参考')
  expect(page.draft().media).toEqual([d])
})

it('uses the shot’s bound setting revision and explicit image cards, not a newer look or an unbound name', async () => {
  const nodes: Record<string, NodeRecord> = { ...linOf(b.asset, 's'), ...storyOf('s', '林夏推门', { imageIds: ['门'] }), 门: card('门', c) }
  const actor = nodes['entity/lin']!
  const version = { created: 1, notes: '', avoid: '', variant: '' }
  actor.params.current = 'v2'
  actor.params.revisions = [
    { ...version, id: 'v1', references: [{ ...b, name: '短发' }] },
    { ...version, id: 'v2', references: [{ ...d, name: '长发' }] },
  ]
  const page = open(studioDefault('fusion', a), nodes)
  await page.click('复用参考组')
  await page.choose('shot:s')
  expect(page.text()).toContain('分镜旧版')
  await page.click('追加所选参考')
  expect(page.draft()).toMatchObject({ media: [a, b, c], spec: { roles: ['人物外貌', '人物外貌：林夏', '门'] }, prompt: '海边等船' })
  await page.click('用分镜描述替换全局提示词')
  await page.choose('setting:lin')
  await page.click('替换整组参考')
  expect(page.draft()).toMatchObject({ media: [d], spec: { roles: ['人物外貌：林夏'] }, prompt: '林夏推门' })
})

it('keeps edits made while an old setting without dimensions is read and never applies a failed import', async () => {
  const pending = Promise.withResolvers<StudioMedia>()
  vi.spyOn(api, 'studioMediaInfo').mockRejectedValueOnce(new Error('unavailable')).mockReturnValueOnce(pending.promise)
  const page = open(studioDefault('fusion', a), linOf(b.asset))
  await page.click('复用参考组')
  await page.choose('setting:lin')
  expect(page.text()).toContain('设定图读取失败')
  await page.click('替换整组参考')
  expect(page.draft().media).toEqual([a])
  await page.click('重新读取设定图')
  await page.type('参考图 1 的用途', '道具：纸伞')
  await page.settle(() => pending.resolve(b))
  await page.click('追加所选参考')
  expect(page.draft()).toMatchObject({ media: [a, b], spec: { roles: ['道具：纸伞', '人物外貌：林夏'] } })
})
