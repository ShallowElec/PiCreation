import { IMAGE } from '@picreation/kernel/shared/image'
import { studioProblem, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import type { EditorProps } from './fields'
import { MarksEditor } from './MarksEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

type Draft = Pick<EditorProps<'annotate'>, 'spec' | 'media'>
const image = (id: string): StudioMedia => ({ kind: 'image', asset: `${id.repeat(64)}.png`, width: 800, height: 400 })
const card = (id: string, name: string) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name, recipe: null, current: 0, results: [image(id)], size: 240 },
})

async function editor() {
  const nodes = { b: card('b', '花'), c: card('c', '树') }
  const { store } = openProject([], { nodes, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  const saved: Draft[] = []
  function Panel() {
    const [draft, update] = useState<Draft>({ spec: { kind: 'annotate', marks: [], mode: 'guide' }, media: [image('a')] })
    return (
      <MarksEditor
        {...draft}
        store={store}
        tool={{ kind: 'annotate', maxInputs: 3 }}
        prompt=""
        setPrompt={vi.fn()}
        set={(spec, media = draft.media) => {
          const next = { spec, media }
          saved.push(next)
          update(next)
        }}
      />
    )
  }
  const page = mount(<Panel />)
  await page.fire('load', 'studio-surface-source')
  const pointer = (type: string, clientX: number, clientY: number) =>
    page.fire(
      type,
      '批注画布',
      { button: 0, isPrimary: true, pointerId: 1, clientX, clientY },
      { getBoundingClientRect: () => ({ left: 25, top: 70, width: 400, height: 200 }) },
    )
  return { page, pointer, saved, current: () => saved.at(-1)! }
}

it('places a reversed ellipse on the original wide image and saves only the released bounds', async () => {
  const { page, pointer, saved, current } = await editor()
  await pointer('pointerdown', 325, 220)
  await pointer('pointermove', 125, 120)
  expect(saved).toEqual([])
  await pointer('pointerup', 125, 120)
  expect(saved).toHaveLength(1)
  expect(current().spec.marks[0]).toMatchObject({
    shape: 'circle',
    points: [
      { x: 0.75, y: 0.75 },
      { x: 0.25, y: 0.25 },
    ],
  })
  const ellipse = page.tagged('ellipse')[0]!
  expect([ellipse.cx, ellipse.cy, ellipse.rx, ellipse.ry].map(Number)).toEqual([400, 200, 200, 100])
  await page.fire('keydown', '批注画布', { key: 'ArrowDown', shiftKey: true })
  expect(current().spec.marks[0]?.points[1]?.y).toBeCloseTo(0.25 + 1 / 400)
})

it('keeps strict edits free of arrows in either order, without discarding an existing arrow', async () => {
  const { page, current } = await editor()
  await page.click('箭头')
  await page.key('Enter')
  await page.type('批注 1 指令', '调整屋顶')
  await page.click('严格模式')
  expect(current().spec).toMatchObject({ mode: 'guide', marks: [{ shape: 'arrow', text: '调整屋顶' }] })
  await page.click('删除批注 1')
  await page.click('严格模式')
  await page.click('箭头')
  await page.key('Enter')
  expect(current().spec).toMatchObject({ mode: 'strict', marks: [{ shape: 'circle' }] })
  expect(page.text()).toContain('区域外保持原图')
})

it('keeps a dab and a separate colored stroke distinct when nudging the stroke away from an edge', async () => {
  const { page, pointer, current } = await editor()
  await page.click('涂抹')
  await pointer('pointerdown', 225, 170)
  await pointer('pointerup', 225, 170)
  await page.type('批注 1 指令', '改成花')
  await page.type('批注颜色', '#aa2233')
  await page.click('涂抹')
  await page.type('批注颜色', '#AA2233')
  expect(page.text()).toContain('批注 1 已使用这个颜色')
  await page.type('批注颜色', '#79c7ff')
  await pointer('pointerdown', 125, 70)
  await pointer('pointermove', 225, 170)
  await pointer('pointerup', 525, 220)
  await page.type('批注 2 指令', '改成树')
  await page.click('选择批注 2')
  await page.key('ArrowRight')
  await page.key('ArrowLeft')
  expect(current().spec.marks).toMatchObject([
    { shape: 'brush', color: '#AA2233', text: '改成花', points: [{ x: 0.5, y: 0.5 }] },
    {
      shape: 'brush',
      color: '#79C7FF',
      text: '改成树',
      points: [
        { x: 0.25 - 1 / 800, y: 0 },
        { x: 0.5 - 1 / 800, y: 0.5 },
        { x: 1 - 1 / 800, y: 0.75 },
      ],
    },
  ])
  expect(studioProblem(current(), { kind: 'annotate' }, 'image')).toBeNull()
})

it('renumbers later bindings when a reference is removed and lets two marks share the remaining image', async () => {
  const { page, current } = await editor()
  for (const [number, name] of [
    [1, '花'],
    [2, '树'],
  ] as const) {
    await page.click('画圆')
    await page.key('Enter')
    await page.type(`批注 ${number} 指令`, `换成${name}`)
    await page.click('添加参考图')
    await page.click(`选择素材：${name}`)
  }
  expect(current().spec.marks.map((m) => m.reference)).toEqual([1, 2])
  expect(page.said()).not.toContain('添加参考图')
  await page.click('选择批注 1')
  await page.click('移除图 2')
  expect(current().media).toEqual([image('a'), image('c')])
  expect(current().spec.marks.map((m) => m.reference)).toEqual([undefined, 1])
  await page.click('绑定图 2')
  expect(current().spec.marks.map((m) => m.reference)).toEqual([1, 1])
  await page.click('解除绑定图 2')
  expect(current().spec.marks.map((m) => m.reference)).toEqual([undefined, 1])
})
