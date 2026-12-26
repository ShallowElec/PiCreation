import { defaultRecipe, IMAGE, type Result } from '@picreation/kernel/shared/image'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { studioFile, type VectorArt } from '@picreation/kernel/shared/studioFiles'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import type { EditorProps } from './fields'
import { VectorEditor } from './VectorEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

type Draft = Pick<EditorProps<'vector'>, 'spec' | 'media'>
const image = (c: string): StudioMedia => ({ kind: 'image', asset: c.repeat(64) + '.png', width: 800, height: 400 })
const art: VectorArt = {
  width: 800,
  height: 400,
  paths: [
    {
      d: 'M 40 100 Q 150 25 240 100 C 310 300 550 220 640 90 L 760 100 Z',
      fill: '#405980',
      stroke: '#222222',
      weight: 3,
      opacity: 0.8,
      rule: 'evenodd',
    },
    { d: 'M 160 40 L 300 90 L 300 20 Z', fill: '#AABBCC', stroke: 'none', weight: 0, opacity: 1, rule: 'nonzero' },
  ],
}

function open(initial: Draft['spec'] = { kind: 'vector' }, previous: VectorArt = art) {
  const base = defaultRecipe({ model: 'local', tier: '', width: 800, height: 400, count: 1 }, { models: [], backends: [] })
  const result: Result = {
    ...image('b'),
    studioData: { art: previous },
    made: { recipe: { ...base, creation: { studio: { spec: { kind: 'vector' }, media: [image('a')] } } }, inputs: [] },
  }
  const other = {
    id: 'other',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: '另一张图', recipe: null, current: 0, size: 240, results: [image('c')] },
  }
  const { store } = openProject([], { nodes: { other }, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  const edits: Draft[] = []
  function Panel() {
    const [draft, change] = useState<Draft>({ spec: initial, media: [image('a')] })
    return (
      <VectorEditor
        {...draft}
        tool={{ kind: 'vector' }}
        store={store}
        result={result}
        prompt=""
        setPrompt={vi.fn()}
        set={(spec, media = draft.media) => {
          const next = { spec, media }
          edits.push(next)
          change(next)
        }}
      />
    )
  }
  const page = mount(<Panel />)
  const pointer = (type: string, clientX: number, clientY: number, dataset = {}) =>
    page.fire(
      type,
      '矢量画板',
      { pointerId: 7, isPrimary: true, button: 0, clientX, clientY },
      {
        dataset,
        getBoundingClientRect: () => ({ left: 20, top: 30, width: 400, height: 200 }),
      },
    )
  const drawn = (at: number) => page.tagged('path').find((p) => Number(p['data-vector-path']) === at)
  return { page, pointer, drawn, edits, current: () => edits.at(-1)! }
}

it('previews a drag in art coordinates, cancels on Escape and commits one edit on release', async () => {
  const { page, pointer, drawn, edits, current } = open()
  await pointer('pointerdown', 40, 80, { vectorPoint: '0' })
  await pointer('pointermove', 60, 90)
  expect(page.styleOf('active')).toMatchObject({ left: '10%', top: '30%' })
  expect(drawn(0)?.d).toMatch(/^M 80 120 Q/)
  await page.key('Escape')
  await pointer('pointerup', 60, 90)
  expect(drawn(0)?.d).toBe(art.paths[0]!.d)
  expect(edits).toEqual([])
  await pointer('pointerdown', 40, 80, { vectorPoint: '0' })
  await pointer('pointermove', 50, 80)
  await pointer('pointerup', 60, 90)
  expect(edits).toHaveLength(1)
  await page.key('ArrowRight')
  expect(current().spec.art?.paths[0]?.d).toBe('M 81 120 Q 150 25 240 100 C 310 300 550 220 640 90 L 760 100 Z')
  expect(current().spec.art?.paths[1]).toEqual(art.paths[1])
})

it('moves the two control types independently and exports the edited geometry rather than the source bitmap', async () => {
  const { page, pointer, current, drawn } = open({ kind: 'vector', art })
  await page.fire('change', '选择节点', {}, { value: '1' })
  await page.fire('keydown', '矢量画板', { key: 'ArrowUp', shiftKey: true })
  await pointer('pointerdown', 295, 140, { vectorPoint: '4' })
  await pointer('pointerup', 300, 130)
  expect(page.styleOf('active')).toMatchObject({ left: '70%', top: '50%' })
  const d = 'M 40 100 Q 150 15 240 100 C 310 300 560 200 640 90 L 760 100 Z'
  expect(drawn(0)?.d).toBe(d)
  const file = studioFile({ art: current().spec.art }, 'svg')
  expect(file.text).toContain(`d="${d}"`)
  expect(file.text).not.toContain('<image')
  await page.click('原图')
  await page.fire('load', 'studio-surface-source')
  expect(drawn(0)).toBeUndefined()
  await page.click('叠加对比')
  expect(drawn(0)?.d).toBe(d)
  expect(page.tagged('g').map((group) => Number(group.opacity))).toContain(0.5)
  await page.click('重置路径')
  expect(current().spec.art).toEqual(art)
})

it('applies paint, winding and width only to the path picked on the canvas and keeps them when switching paths', async () => {
  const { page, pointer, drawn, current } = open()
  await pointer('pointerdown', 150, 60, { vectorPath: '1' })
  await page.type('填充颜色', '#ff4400')
  await page.click('无填充')
  expect(drawn(1)?.fill).toBe('none')
  await page.click('无填充')
  await page.type('描边颜色', '#ba9900')
  await page.type('描边宽度数值', '2.5')
  await page.press('描边宽度数值', 'Enter')
  await page.type('不透明度数值', '42')
  await page.press('不透明度数值', 'Enter')
  await page.fire('change', '填充规则', {}, { value: 'evenodd' })
  await page.fire('change', '选择路径', {}, { value: '0' })
  expect(page.valueOf('填充颜色')).toBe('#405980')
  expect(drawn(1)).toMatchObject({ fill: '#FF4400', stroke: '#BA9900', 'fill-rule': 'evenodd' })
  expect(Number(drawn(1)?.['stroke-width'])).toBe(2.5)
  expect(Number(drawn(1)?.opacity)).toBe(0.42)
  expect(current().spec.art?.paths).toEqual([
    art.paths[0],
    { ...art.paths[1], fill: '#FF4400', stroke: '#BA9900', weight: 2.5, opacity: 0.42, rule: 'evenodd' },
  ])
})

it('starts a new tracing recipe and never carries old paths onto a replacement image of the same size', async () => {
  const { page, current, drawn } = open({ kind: 'vector', art })
  await page.click('重新矢量化')
  expect(current().spec).toEqual({ kind: 'vector' })
  expect(drawn(0)).toBeUndefined()
  await page.click('使用上次结果')
  expect(current().spec.art).toEqual(art)
  await page.click('更换矢量原图')
  await page.click('选择素材：另一张图')
  expect(current()).toEqual({ spec: { kind: 'vector' }, media: [image('c')] })
  expect(drawn(0)).toBeUndefined()
  expect(page.said()).not.toContain('使用上次结果')
})

it.each([
  { ...art, paths: [{ ...art.paths[0]!, fill: 'url(https://example.invalid/paint)' }] },
  { ...art, paths: [{ ...art.paths[0]!, d: 'M 0 0 "/><script/>' }] },
  { ...art, width: 100 },
])('refuses unsafe or misaligned result geometry before drawing or exporting', (invalid) => {
  const { page, drawn } = open({ kind: 'vector' }, invalid)
  expect(page.text()).toContain('无法预览和导出')
  expect(drawn(0)).toBeUndefined()
  expect(page.said()).not.toContain('导出 SVG')
})
