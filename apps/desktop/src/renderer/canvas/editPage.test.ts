import type { Contribution, RunState } from '@picreation/kernel/shared/api'
import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { callOf, type Step } from '@picreation/kernel/shared/steps'
import { expect, it, vi } from 'vitest'
import background from '../../../../../plugins/step-background/manifest.json'
import instruct from '../../../../../plugins/step-instruct/manifest.json'
import basic from '../../../../../plugins/steps-basic/manifest.json'
import {
  broughtBack,
  draftOf,
  fitRail,
  handOf,
  opensOn,
  pageOf,
  railOf,
  seenOf,
  setOf,
  sheetHeight,
  withTool,
  type Asked,
  type Page,
  type Place,
  type Seen,
  type StepDef,
  type Tried,
} from './editPage'
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const image = (steps: Step[] = []): ImageParams => {
  const value = readImage({
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'p', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 16, height: 16 }], current: 0, size: 260, steps },
  })
  if (!value) throw new Error('expected image')
  return value
}
const step = (id: string, group: 'change' | 'frame' | undefined, order = 1): StepDef =>
  ({
    plugin: 'test.steps',
    id,
    enabled: true,
    data: {
      name: id,
      version: 1,
      media: ['image'],
      needs: [],
      defaults: { text: '' },
      settings: { text: { type: 'text', title: '内容' } },
      group,
      order,
    },
  }) as unknown as Contribution<'editSteps'>
const available = (...all: StepDef[]) => new Map(all.map((item) => [`${item.plugin}:${item.id}`, item]))

it('orders rail tools by declared group and order, leaving ungrouped tools for 更多', () => {
  const rail = railOf(available(step('later', 'change', 2), step('first', 'change', 1), step('plugin', undefined)), 'image')
  expect({ groups: rail.groups.flat().map((item) => item.id), rest: rail.rest.map((item) => item.id) }).toEqual({
    groups: ['first', 'later'],
    rest: ['plugin'],
  })
})
/** The edit steps the app comes with, as their manifests say them, and a plugin's own that names no group. */
const builtIn = available(
  step('own', undefined),
  ...[instruct, basic, background].flatMap(({ id: plugin, contributes }) =>
    contributes.editSteps.map((data) => ({ plugin, id: data.id, enabled: true, data }) as unknown as StepDef),
  ),
)
it.each([
  [1600, 971, '指令编辑 局部重绘 擦除 只改颜色 | 扩图 裁剪 | 抠图 | 放大 调整', 'own'],
  [1024, 640, '指令编辑 局部重绘 擦除 只改颜色 | 扩图 裁剪 | 抠图 | 放大', '调整 own'],
  // Under 900 px the open panel is a sheet over the page's lower part.
  [880, 640, '指令编辑 局部重绘', '擦除 只改颜色 扩图 裁剪 抠图 放大 调整 own'],
])('in a window of %i × %i the rail holds %s, and its 更多 %s', (w, h, shown, listed) => {
  const { groups, more } = fitRail(railOf(builtIn, 'image'), h - sheetHeight({ w, h }, true))
  const names = (tools: StepDef[]) => tools.map((c) => c.data.name).join(' ')
  expect([groups.map(names).join(' | '), names(more)]).toEqual([shown, listed])
})
it('restores only the current person’s draft and keeps drafts out of ordinary states', () => {
  const steps: Step[] = [
    { id: 'one', on: true, kind: 'test.steps:paint', version: 1, settings: {} },
    { id: 'mine', on: true, kind: 'test.steps:paint', version: 1, settings: { text: 'mine' }, draft: 'me' },
    { id: 'theirs', on: true, kind: 'test.steps:paint', version: 1, settings: { text: 'theirs' }, draft: 'you' },
  ]
  const original: ImageParams = { ...image(), steps }
  expect(draftOf(original, 'me')).toMatchObject({ after: 'one', step: { id: 'mine' } })
  const kinds = available(step('paint', 'change'))
  const hand = handOf(original, kinds, 'me', kinds.get('test.steps:paint')!, 'one', new Map())
  expect(withTool(original, { step: 'one', hand }, kinds, 'me').steps.map((item) => item.id)).toEqual(['one', 'mine'])
})
const area = { type: 'mask', title: '' }
const seeded = { text: { type: 'text', title: '内容' }, seed: { type: 'seed' } }
const marking = (id: string, settings: object) => {
  const c = step(id, 'change')
  return { ...c, data: { ...c.data, defaults: { area: null }, settings } } as unknown as StepDef
}
/** Tools that mark a part: one that needs it, one that may, and one that works at once; and one that cuts the picture. */
const tools = available(
  marking('redraw', { ...seeded, area: { ...area, required: '在图上涂出要重绘的部分' } }),
  marking('instruct', { ...seeded, area }),
  marking('blur', { area: { ...area, required: '涂出要模糊的部分' } }),
  step('cut', 'frame'),
)
const made: Step = { id: 'one', on: true, kind: 'test.steps:redraw', version: 1, settings: {} }
const held = (tool: string, id = 'new', fix = false) => ({
  kind: `test.steps:${tool}`,
  id,
  start: {},
  ...(fix ? { fix: true as const } : {}),
})
it.each<[string, Partial<Place>, boolean, Page]>([
  ['原图 looked at', {}, false, { cell: null, marks: 'none', pointer: 'arrow', card: null, panel: 'original' }],
  ['a step looked at', { step: 'one' }, false, { cell: null, marks: 'none', pointer: 'arrow', card: 'one', panel: 'state' }],
  [
    'a tool in hand that needs a part marked',
    { step: 'one', hand: held('redraw') },
    false,
    { cell: 'test.steps:redraw', marks: 'ways', pointer: 'tool', card: 'one', panel: 'tool' },
  ],
  [
    'one that may have a part marked',
    { hand: held('instruct') },
    false,
    { cell: 'test.steps:instruct', marks: 'button', pointer: 'arrow', card: null, panel: 'tool' },
  ],
  [
    'that one with 选区 opened',
    { hand: held('instruct'), marking: true },
    false,
    { cell: 'test.steps:instruct', marks: 'ways', pointer: 'tool', card: null, panel: 'tool' },
  ],
  [
    'the part of a step being changed',
    { step: 'one', hand: held('redraw', 'one', true) },
    false,
    { cell: 'test.steps:redraw', marks: 'ways', pointer: 'tool', card: 'one', panel: 'state' },
  ],
  [
    'a tool whose step runs',
    { hand: held('redraw', 'one') },
    true,
    { cell: 'test.steps:redraw', marks: 'ways', pointer: 'arrow', card: 'one', panel: 'tool' },
  ],
  [
    'a tool that works at once, while it runs',
    { hand: held('blur', 'one') },
    true,
    { cell: 'test.steps:blur', marks: 'ways', pointer: 'tool', card: 'one', panel: 'tool' },
  ],
])('the page with %s', (_, place, busy, page) => {
  expect(pageOf(image([made]), { step: null, hand: null, marking: false, ...place }, tools, busy)).toEqual(page)
})

const png = (n: string) => `${n.repeat(64)}.png`
it.each<[string, string | null, Partial<Step>, { width: number; height: number }, boolean]>([
  ['to another tool on the same state', null, {}, { width: 16, height: 16 }, true],
  ['on to a state of the same shape', 'one', {}, { width: 32, height: 32 }, true],
  ['no further than a state of another shape', 'one', {}, { width: 16, height: 9 }, false],
  ['no further than a crop, though the shape is the same', 'one', { kind: 'test.steps:cut' }, { width: 16, height: 16 }, false],
  ['past a crop that is off', 'one', { kind: 'test.steps:cut', on: false }, { width: 16, height: 16 }, true],
  ['no further than a step whose plugin is gone', 'one', { kind: 'test.gone:step' }, { width: 16, height: 16 }, false],
])('a part marked on 原图 goes along %s', (_, to, change, size, along) => {
  const one = { ...made, ...change }
  const p = { ...image([one]), outputs: { one: { asset: png('b'), ...size, made: { input: png('a'), step: callOf(one) } } } }
  const tried = { kind: 'test.steps:redraw', version: 1, settings: { area: png('m') }, after: null }
  const hand = handOf(p, tools, 'me', tools.get('test.steps:instruct')!, to, new Map(), tried)
  expect(hand.start['area']).toBe(along ? png('m') : null)
})

it.each<[string, string, Tried['settings'], string | null, boolean]>([
  ['is back after a tool that marks none', 'cut', {}, null, true],
  ['stays gone once the tool between cleared it', 'instruct', { area: null }, null, false],
  ['stays off a state cut from the picture it was marked on', 'cut', {}, 'one', false],
])('a part marked with a tool earlier on this visit %s', (_, between, settings, on, back) => {
  const cut = { ...made, kind: 'test.steps:cut' }
  const p = { ...image([cut]), outputs: { one: { asset: png('b'), width: 16, height: 16, made: { input: png('a'), step: callOf(cut) } } } }
  const had = new Map([['test.steps:redraw', { settings: { area: png('m'), text: '金色' }, after: null }]])
  const tried = { kind: `test.steps:${between}`, version: 1, settings, after: null }
  const hand = handOf(p, tools, 'me', tools.get('test.steps:redraw')!, on, had, tried)
  expect(hand.start).toEqual({ area: back ? png('m') : null, text: '金色' })
})

it('a part marked with a tool earlier on this visit is back though another window left a tool that has none', () => {
  const left: Step = { ...made, id: 'other', on: false, draft: 'me', kind: 'test.steps:instruct', settings: { area: null, text: '黄昏' } }
  const had = new Map([['test.steps:redraw', { settings: { area: png('m'), text: '金色' }, after: null }]])
  const hand = handOf(image([left]), tools, 'me', tools.get('test.steps:redraw')!, null, had)
  expect(hand.start).toEqual({ area: png('m'), text: '金色' })
})

const redraw = tools.get('test.steps:redraw')!
const mine = (id: string, text: string, kind = redraw.id, more: Partial<Step> = {}): Step => ({
  id,
  on: false,
  kind: `test.steps:${kind}`,
  version: 1,
  settings: { area: null, text },
  draft: 'me',
  ...more,
})
it.each<[string, Step[][], boolean]>([
  ['another window’s tool took its draft’s place', [[mine('new', '金色')], [mine('other', '', 'blur')]], true],
  ['that one went on to be undone', [[mine('new', '金色')], [mine('other', '', 'blur')], []], true],
  ['another window pressed the button of its tool', [[mine('new', '金色')], [{ ...made, id: 'other' }]], true],
  ['its draft was undone', [[mine('new', '金色')], []], false],
  [
    'its draft was undone, which brought back that of the tool before it',
    [[mine('old', '', 'blur')], [mine('new', '金色')], [mine('old', '', 'blur')]],
    false,
  ],
  ['its draft came back and was undone', [[mine('new', '金色')], [mine('other', '', 'blur')], [mine('new', '金')], []], false],
  [
    'its own button was pressed, and that and the words were undone',
    [[mine('new', '金色')], [{ ...made, id: 'new' }], [mine('new', '')], []],
    false,
  ],
])('a tool in hand keeps what it was set to once %s: %#', (_, pictures, kept) => {
  const known = new Set<string>()
  const seen = pictures.reduce<Seen | null>((seen, steps) => {
    const now = seenOf(seen, image(steps), 'me', held('redraw'), known)
    for (const { id, draft } of steps) if (draft) known.add(id)
    return now
  }, null)
  expect(seen?.lost && seen.draft.settings).toEqual(kept && { area: null, text: '金色' })
})

it.each<[string, Step, { over?: string }, boolean]>([
  ['of a tool this page held', mine('was', '金色'), {}, true],
  ['the tool in hand was taken in place of', mine('was', '金色'), { over: 'was' }, false],
  ['another window set', mine('theirs', '金色'), {}, false],
])('a draft %s, there with nothing set of the tool in hand: %#', (_, draft, over, isBack) => {
  const back = broughtBack(image([made, draft]), 'me', { ...held('redraw'), ...over }, new Set(['one', 'new', 'was']))
  expect(back).toEqual(isBack ? { step: draft, after: 'one' } : undefined)
})

it('takes a draft an older version of its plugin saved as that, and starts another tool of the kind afresh', () => {
  const kinds = available({ ...redraw, data: { ...redraw.data, version: 2 } })
  const p = image([made, mine('old', '金色')])
  const [there, elsewhere] = ['one', null].map((step) => handOf(p, kinds, 'me', kinds.get('test.steps:redraw')!, step))
  expect([there?.id, setOf(p, 'me', there!), elsewhere?.start]).toEqual(['old', { area: null, text: '金色' }, { area: null }])
  // The draft undone, nothing of it is left in the tool.
  expect(setOf(image([made]), 'me', there!)).toEqual({ area: null })
  expect(withTool(p, { step: 'one', hand: there! }, kinds, 'me').steps.at(-1)).toMatchObject({ id: 'old', version: 1 })
})

it.each([
  ['no model', true, undefined],
  ['a ready model', false, 'test.steps:instruct'],
] as const)('opens a picture with %s without guessing another tool', (_, unavailable, expected) => {
  const c = step('instruct', 'change')
  const kinds = available(step('crop', 'frame'), { ...c, data: { ...c.data, needs: ['instruct-edit'] } })
  const reason = unavailable ? new Map([['test.steps:instruct', '没有模型']]) : new Map<string, string>()
  expect(opensOn(image(), kinds, 'me', undefined, reason).tool).toBe(expected)
})

const failed: RunState = {
  node: 'p',
  state: 'failed',
  kind: 'steps',
  message: '显存不足',
  step: { id: 'one', input: png('a'), call: callOf(made) },
}
const left: Step = { ...made, id: 'mine', settings: { area: null, text: '金色' }, draft: 'me' }
it.each<[string, Step[], RunState | undefined, Asked, ReturnType<typeof opensOn>]>([
  [
    'the tool left with something set, on the state it was left on',
    [made, left],
    undefined,
    {},
    { step: 'one', tool: 'test.steps:redraw' },
  ],
  ['the step its last run failed on', [made], failed, {}, { step: 'one' }],
  ['the state asked for, whatever was left', [made, left], failed, { state: null }, { step: null }],
])('opens a picture on %s', (_, steps, run, asked, on) => {
  expect(opensOn(image(steps), tools, 'me', run, new Map(), asked)).toEqual(on)
})
