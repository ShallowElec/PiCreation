import { defaultRecipe, IMAGE, type Result } from '@picreation/kernel/shared/image'
import { studioProblem, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { openProject } from '../../fakeProject'
import { ConceptEditor } from './ConceptEditor'
import type { EditorProps } from './fields'
import { sourceExpected, type Box } from './lettering'
import { OcrEditor } from './OcrEditor'
import { RetypeEditor } from './RetypeEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

type Draft = Pick<EditorProps<'ocr' | 'retype' | 'concept'>, 'spec' | 'media'>
const image = (c: string): StudioMedia => ({ kind: 'image', asset: c.repeat(64) + '.png', width: 800, height: 400 })
const input = image('a')
const result = image('b')
const base = defaultRecipe({ model: '', tier: '', width: 800, height: 400, count: 1 }, { models: [], backends: [] })
const made = (spec: Draft['spec']) => ({ recipe: { ...base, creation: { studio: { spec, media: [input] } } }, inputs: [] })
const top: Box = [0.125, 0.25, 0.625, 0.375]
const bottom: Box = [0.25, 0.5, 0.75, 0.625]
const retype: EditorProps<'retype'>['spec'] = { kind: 'retype', edits: [], verify: true, repairs: 0 }

function editor(initial: Draft['spec'], record?: Result, first = input) {
  const other = {
    id: 'c',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: '另一张图', recipe: null, current: 0, size: 240, results: [image('c')] },
  }
  const { store } = openProject([], { nodes: { c: other }, edges: {} }, { principal: { scopes: ['view', 'edit'] } })
  const transfer = vi.fn()
  const changes: Draft[] = []
  function Panel() {
    const [{ spec, media }, update] = useState<Draft>({ spec: initial, media: [first] })
    const set = (spec: Draft['spec'], next = media) => {
      const draft = { spec, media: next }
      changes.push(draft)
      update(draft)
    }
    const props = { store, media, tool: { kind: spec.kind }, prompt: '', setPrompt: vi.fn(), set, ...(record && { result: record }) }
    if (spec.kind === 'ocr') return <OcrEditor {...props} spec={spec} retype={transfer} />
    if (spec.kind === 'concept') return <ConceptEditor {...props} spec={spec} />
    return <RetypeEditor {...props} spec={spec} />
  }
  const page = mount(<Panel />)
  return { page, transfer, changes, current: () => changes.at(-1)! }
}

it('uses only visible lettering of the selected result in reading order and lets the author use quoted words instead', async () => {
  const text = { label: 'text' as const, caption: '招牌' }
  const layout: Result = {
    ...input,
    made: {
      inputs: [],
      recipe: {
        ...base,
        prompt: '招牌写着「日落」，下方是 "JUNE"',
        creation: {
          regions: [
            { ...text, bbox: bottom, text: '夜市' },
            { ...text, bbox: top, text: ' 海岸 ' },
            { ...text, bbox: top, text: '草稿', hidden: true },
            { ...text, bbox: top, text: '道具', label: 'object' },
          ],
        },
      },
    },
  }
  expect(sourceExpected(layout, input)).toBe('海岸\n夜市')
  expect(sourceExpected(layout, result)).toBeUndefined()
  const { page, current, transfer } = editor({ kind: 'ocr' }, layout)
  await page.click('填入排版文字')
  expect(page.valueOf('预期文字')).toBe('海岸\n夜市')
  expect(page.text()).toContain('尚未识别')
  await page.click('填入引号内文字')
  expect(current().spec).toEqual({ kind: 'ocr', expected: '日落\nJUNE' })
  await page.type('预期文字', '')
  expect(current().spec).toEqual({ kind: 'ocr' })
  await page.fire('load', 'studio-surface-source')
  await page.fire('dblclick', '第 2 行：夜市')
  expect(transfer).toHaveBeenCalledWith([{ box: bottom, text: '夜市' }])
})

it('distinguishes NFC equivalents from internal spacing changes, low confidence and omitted lines', async () => {
  const spec = { kind: 'ocr' as const, expected: 'Café\n\nLake 1\n海边\n漏行' }
  const { page, transfer } = editor(spec, {
    ...result,
    made: made(spec),
    studioData: {
      lines: [
        { box: top, text: 'Cafe\u0301', score: 0.6 },
        { box: bottom, text: 'Lake  1', score: 0.98 },
        { box: [0.2, 0.7, 0.6, 0.9], text: '海边', score: 0.59 },
      ],
    },
  })
  await page.fire('load', 'studio-surface-source')
  expect(page.text()).toContain('3 行待核对')
  expect(page.text()).toContain('置信度低')
  expect(page.text()).toContain('未识别 · 预期：漏行')
  await page.fire('dblclick', '第 2 行：Lake  1')
  expect(transfer).toHaveBeenCalledWith([{ box: bottom, text: 'Lake 1' }])
  await page.click('按预期改字 · 1 处')
  expect(transfer).toHaveBeenLastCalledWith([{ box: bottom, text: 'Lake 1' }])
  await page.type('预期文字', 'Café')
  expect(page.text()).toContain('多识别')
  await page.click('更换校对原图')
  await page.click('选择素材：另一张图')
  expect(page.text()).not.toContain('Lake')
  expect(page.text()).toContain('待识别原图')
})

it('never labels a blank detection as a successful match, or treats an absent detection record as blank', () => {
  const { page } = editor({ kind: 'ocr', expected: '标题' }, { ...input, studioData: { lines: [] } })
  expect(page.text()).toContain('没有识别到文字')
  expect(page.text()).toContain('1 行待核对')
  expect(page.text()).not.toContain('逐行一致')
  expect(page.said()).not.toContain('改写第 1 行')
})

it('moves exact OCR boxes into distinct edits without copying scores, duplicating a picked line or truncating long text', async () => {
  const record = {
    ...result,
    made: made({ kind: 'ocr', expected: '海岸' }),
    studioData: {
      lines: [
        { box: top, text: '每岸', score: 0.8 },
        { box: bottom, text: '夏'.repeat(121), score: 0.97 },
      ],
    },
  }
  const { page, current } = editor(retype, record, result)
  await page.fire('load', 'studio-surface-source')
  await page.fire('dblclick', '第 1 行：每岸')
  expect(page.focused()).toBe('新文字 1')
  expect(page.valueOf('新文字 1')).toBe('海岸')
  await page.type('新文字 1', '滨海')
  await page.click('改写第 1 行')
  await page.click('改写第 2 行')
  expect(page.valueOf('新文字 2')).toBe('')
  await page.type('新文字 2', '冬')
  expect(current().spec).toEqual({
    ...retype,
    edits: [
      { box: top, text: '滨海' },
      { box: bottom, text: '冬' },
    ],
  })
  await page.fire('change', '改后复核', {}, { value: '3' })
  expect(current().spec).toMatchObject({ verify: true, repairs: 2 })
  await page.fire('change', '改后复核', {}, { value: '0' })
  await page.click('删除文字框 1')
  expect(current().spec).toEqual({ kind: 'retype', verify: false, repairs: 0, edits: [{ box: bottom, text: '冬' }] })
  expect(studioProblem(current(), { kind: 'retype' }, 'image')).toBeNull()
})

it('commits a reversed drag once, cancels a move, clamps to image edges, and edits the captured box by double click', async () => {
  const { page, changes, current } = editor(retype)
  const pointer = (type: string, clientX: number, clientY: number, at?: string) =>
    page.fire(
      type,
      at ?? '改字画布',
      { button: 0, isPrimary: true, pointerId: 1, clientX, clientY },
      at ? { dataset: { edit: '0' } } : { getBoundingClientRect: () => ({ left: 40, top: 30, width: 400, height: 200 }) },
    )
  await page.fire('load', 'studio-surface-source')
  await pointer('pointerdown', 340, 180)
  await pointer('pointermove', 140, 130)
  expect(changes).toEqual([])
  await pointer('pointerup', 140, 130)
  expect(changes).toHaveLength(1)
  expect(current().spec).toMatchObject({ edits: [{ box: [0.25, 0.5, 0.75, 0.75] }] })
  await page.type('新文字 1', '你好')
  const box = '文字框 1：你好'
  await pointer('pointerdown', 220, 150, box)
  await pointer('pointermove', 380, 220)
  await page.key('Escape')
  await pointer('pointerup', 380, 220)
  expect(changes).toHaveLength(2)
  await pointer('pointerdown', 220, 150, box)
  await pointer('pointerup', 720, 500)
  expect(current().spec).toMatchObject({ edits: [{ box: [0.5, 0.75, 1, 1], text: '你好' }] })
  await page.key('ArrowLeft')
  await page.fire('keydown', '改字画布', { key: 'ArrowUp', shiftKey: true })
  expect(current().spec).toMatchObject({ edits: [{ box: [0.5 - 1 / 800, 0.75, 1 - 1 / 800, 1 - 1 / 400] }] })
  await pointer('pointerdown', 340, 200, box)
  await pointer('pointerup', 340, 200)
  await page.fire('dblclick', '改字画布')
  expect(page.focused()).toBe('新文字 1')
  await page.key('Enter')
  await page.key('Delete')
  expect(current().spec).toMatchObject({ edits: [] })
})

it('reuses a vacated keyboard box without covering an existing edit or exceeding twelve edits', async () => {
  const { page, current, changes } = editor(retype)
  for (let i = 1; i <= 12; i++) {
    await page.click('添加文字框')
    await page.type(`新文字 ${i}`, `行 ${i}`)
  }
  const count = changes.length
  await page.click('添加文字框')
  expect(changes).toHaveLength(count)
  await page.click('删除文字框 2')
  await page.click('添加文字框')
  await page.type('新文字 12', '新行')
  const { spec } = current()
  if (spec.kind !== 'retype') throw new Error('Expected a lettering edit')
  expect(new Set(spec.edits.map(({ box }) => box.join(','))).size).toBe(12)
  expect(spec.edits[1]?.text).toBe('行 3')
  expect(studioProblem(current(), { kind: 'retype' }, 'image')).toBeNull()
})

it('keeps one detection from verifying two targets and reports unresolved text against the original run after edits', async () => {
  const old = {
    ...retype,
    repairs: 2,
    edits: [
      { box: top, text: '晨光' },
      { box: top, text: '晨光' },
      { box: bottom, text: '日落' },
    ],
  }
  const { page } = editor(old, {
    ...result,
    made: made(old),
    studioData: {
      passes: 3,
      lines: [
        { box: top, text: '晨光', score: 0.85 },
        { box: bottom, text: '日洛', score: 0.94 },
      ],
    },
  })
  await page.type('新文字 3', '日洛')
  expect(page.text()).toContain('上次结果 · 复核 3 次')
  expect(page.text()).toContain('2 处未通过')
  expect(page.text()).toContain('2 · 未识别')
  expect(page.text()).toContain('3 · 文字不符 · 目标：日落')
  expect(page.text()).toContain('识别：日洛')
  expect(page.said()).not.toContain('改写第 1 行')
})

const concept: EditorProps<'concept'>['spec'] = { kind: 'concept', query: 'red car', threshold: 0.6, limit: 4 }
const subjects: Result = {
  ...result,
  made: made(concept),
  studioData: {
    instances: [
      { box: top, score: 0.68 },
      { box: bottom, score: 0.99 },
    ],
  },
  layers: ['d', 'e'].map((id) => ({ asset: image(id).asset, name: id, x: 0, y: 0, scale: 1, opacity: 1, visible: true })),
  extras: [image('f'), image('1')],
}

it('retains output order for subject and mask previews, marks changed settings and resets the preview on replacement', async () => {
  const { page, current } = editor(concept, subjects)
  const shown = () => page.tagged('img')[0]?.src
  await page.click('选择主体 2')
  await page.click('单独主体')
  expect(shown()).toContain(image('e').asset)
  await page.click('黑白蒙版')
  expect(shown()).toContain(image('1').asset)
  await page.fire('load', 'studio-surface-source')
  await page.fire('keydown', '语义选区画布', { key: 'ArrowLeft' })
  expect(shown()).toContain(image('f').asset)
  await page.type('英文选区词', 'red bicycle')
  await page.type('置信度阈值', '0.37')
  await page.fire('pointerup', '置信度阈值')
  await page.type('主体上限', '12')
  await page.fire('pointerup', '主体上限')
  expect(current()).toEqual({ media: [input], spec: { kind: 'concept', query: 'red bicycle', threshold: 0.37, limit: 12 } })
  expect(page.text()).toContain('重新运行后才会更新选区')
  await page.click('更换选区原图')
  await page.click('选择素材：另一张图')
  expect(shown()).toContain(image('c').asset)
  expect(page.said()).not.toContain('黑白蒙版')
})

it('does not show partial lists or a mismatched mask as a corresponding instance', async () => {
  const { page } = editor(concept, { ...subjects, layers: subjects.layers!.slice(1), extras: [{ ...image('f'), height: 200 }, image('1')] })
  expect(page.said()).not.toContain('黑白蒙版')
  expect(page.said()).not.toContain('单独主体')
  await page.click('选择主体 2')
  await page.click('黑白蒙版')
  expect(page.tagged('img')[0]?.src).toContain(image('1').asset)
  await page.fire('error', 'studio-surface-source')
  expect(page.text()).toContain('无法读取')
})
