import type { ProjectDocument } from '@picreation/core'
import type { ModelField } from '@picreation/plugin-api'
import { filmId } from '@picreation/kernel/shared/film'
import { defaultRecipe, IMAGE, inputName, PROMPT, type Input, type Recipe, type Result } from '@picreation/kernel/shared/image'
import type { Motion, Region } from '@picreation/kernel/shared/regions'
import { TEXT, TEXT_OUT } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { linOf, storyOf } from '../storyboard/fakeStory'
import { castPatch, changedSince, diffChips, diffLine, differences, resultDifferences, settingsPatch } from './differences'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const base = defaultRecipe(
  { model: 'm', tier: '', width: 512, height: 512, count: 2 },
  { models: [], capabilities: [], samplers: ['euler', 'dpmpp'], schedulers: [], controls: [] },
  '海边的灯塔',
)
const asset = (n: number) => `${String(n).padStart(64, '0')}.png`
const input = (role: Input['role'], node: string, n = 1): Input => ({ role, node, asset: asset(n) })
/** A result made with `base` changed by `change`, seed `seed` and inputs `inputs`. */
const result = (change: Partial<Recipe> = {}, seed = 7, inputs: Input[] = [input('reference', 'ref')]): Result => ({
  asset: asset(9),
  width: 512,
  height: 512,
  made: { recipe: { ...base, ...change }, inputs, seed },
})
/** Plugin acme.style's recipe field 风格, 水墨 unless set. */
const STYLE: ModelField['field'] = {
  type: 'choice',
  title: '风格',
  options: [
    { value: 'ink', title: '水墨' },
    { value: 'oil', title: '油画' },
  ],
  default: 'ink',
}
const names = {
  model: (r: Recipe) => `模型 ${r.model}`,
  vae: (r: Recipe) => r.vae || '模型自带',
  node: (id: string) => `图 ${id}`,
  field: (plugin: string, id: string) => (plugin === 'acme.style' && id === 'style' ? STYLE : undefined),
}

it.each<[string, Result, string[]]>([
  ['another result of the same run differs only in its seed', result({}, 8), ['种子：8 → 7']],
  [
    'a description and a model changed are told in the chips’ order, the description without its text',
    result({ model: 'x', prompt: '雪山' }),
    ['提示词不同', '模型：模型 x → 模型 m'],
  ],
  ['a size changed', result({ width: 768 }), ['尺寸：768×512 → 512×512']],
  ['an input given another role', result({}, 7, [input('init', 'ref')]), ['输入「图 ref」：底图 → 参考']],
  ['an input added since', result({}, 7, []), ['输入「图 ref」：无 → 参考']],
  ['an input whose picture was made again upstream is the same input', result({}, 7, [input('reference', 'ref', 2)]), []],
  ['any other field is a setting, by its name', result({ sampler: 'dpmpp', steps: 20 }), ['采样器：dpmpp → euler', '步数：20 → 30']],
  [
    'a plugin’s field is a setting, by its title, an option by its title and a value left out as its default',
    result({ plugins: { 'acme.style': { style: 'oil' } } }),
    ['风格：油画 → 水墨'],
  ],
  [
    'a model’s own field is a setting, by the title it had when its value was set',
    result({ plugins: { 'acme.flow': { steps: 8 } }, modelFields: { 'acme.flow': { steps: { model: 'm', title: '采样步数' } } } }),
    ['采样步数：8 → 默认'],
  ],
])('an older result: %s', (_, then, lines) => {
  const now = result()
  expect(differences(then, now, names).map(diffLine)).toEqual(lines)
})

it.each([
  ['alike while its shot says the same', '船靠岸', []],
  ['with another prompt once its shot says something else', '船离岸', ['提示词不同']],
])('a result of a card that follows its shot was made %s', (_, action, lines) => {
  const params = { name: '镜头 1', shotId: 's1', recipe: { ...base, prompt: '' }, results: [], current: 0, size: 256 }
  const nodes = { ...storyOf('s1', action), p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }
  const then = result({ prompt: '船靠岸' }, 7, [])
  const made = { ...then.made!, followed: '船靠岸' }
  const doc = { nodes, edges: {} } as unknown as ProjectDocument
  expect(resultDifferences(doc, 'p', { ...then, made }, params.recipe, names).map(diffLine)).toEqual(lines)
})

it('a result made with 林夏 tells that she was taken off since, not that a snippet did it, and 用这张的参数 brings her back', () => {
  const recipe = { ...base, seed: null }
  const params = { name: '镜头 1', shotId: 's1', castOut: ['lin'], recipe, results: [], current: 0, size: 256 }
  const p = { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }
  const doc = { nodes: { p, ...storyOf('s1', '船靠岸'), ...linOf(asset(4), 's1') }, edges: {} } as unknown as ProjectDocument
  const then = result({ prompt: '海边的灯塔。林夏：短发。', negative: '眼镜', seed: null }, 7, [
    input('reference', filmId('entity', 'lin'), 4),
  ])
  const cast = [{ entityId: 'lin', revisionId: 'v1', pictures: [asset(4)] }]
  const made = { ...then.made!, cast, ownPrompt: '海边的灯塔', ownNegative: '' }
  const said = resultDifferences(doc, 'p', { ...then, made }, recipe, { ...names, node: (id) => inputName(doc, id) })
  expect({ said: said.map(diffLine), patch: settingsPatch(doc, 'p', made), cast: castPatch(doc, 'p', made) }).toEqual({
    said: ['参考「林夏」：有 → 无'],
    patch: {},
    cast: {},
  })
})

it('names a moved box in the history and shows what changed even when the region count stayed the same', () => {
  const placed = (left: number): Pick<Recipe, 'creation'> => ({
    creation: { regions: [{ label: 'object', caption: '灯塔', bbox: [left, 0.2, left + 0.3, 0.8] }] },
  })
  const then = result(placed(0.1), 7, [])
  const now = placed(0.6)
  const doc = picture({ ...base, ...now }, false)
  const p = doc.nodes['p']!
  const shown = { ...doc, nodes: { p: { ...p, params: { ...(p.params as object), results: [then] } } } }
  expect(changedSince(shown, 'p', names.field)).toBe('画面布局已更改')
  expect(differences(then, result(now, 7, []), names).map(diffLine)).toEqual([
    '画面布局：1 个区域，物体 1「灯塔」左 10%，上 20%，30% × 60% → 1 个区域，物体 1「灯塔」左 60%，上 20%，30% × 60%',
  ])
})

it('shows the changed colors and transparency request rather than plugin JSON', () => {
  const box: Region = { label: 'object', caption: '灯塔', bbox: [0, 0, 1, 1] }
  const before = result({ creation: { regions: [box] } })
  const now = result({
    creation: {
      regions: [{ ...box, palette: ['#B00B20'] }],
      style: { palette: ['#000000'], lighting: '夕阳' },
      snapback: 'off',
      transparent: true,
    },
  })
  expect(differences(before, now, names).map(diffLine)).toEqual([
    expect.stringContaining('· #B00B20'),
    '配色与风格：默认 → #000000 · 夕阳',
    '背景处理：自动 → 整图重绘',
    '透明背景：关 → 开',
  ])
})

it('distinguishes a retimed motion path even when every position is unchanged', () => {
  const flight = (t: number): Motion => ({
    subject: '海鸥',
    points: [
      { x: 0, y: 0, t: 0 },
      { x: 0.5, y: 0.2, t },
      { x: 1, y: 1, t: 1 },
    ],
  })
  const clip = (t: number) => result({ output: 'video', creation: { motion: flight(t) } })
  expect(differences(clip(0.25), clip(0.75), names).map(diffLine)).toEqual([
    '运动提示：海鸥 · 3 个点，第 2 点在 25% 时左 50%，上 20% → 海鸥 · 3 个点，第 2 点在 75% 时左 50%，上 20%',
  ])
})

it('a picture imported rather than made here has nothing to compare', () => {
  const imported = { asset: asset(1), width: 4, height: 3 }
  expect([differences(imported, result(), names), differences(result({}, 8), imported, names)]).toEqual([[], []])
})

it.each([
  ['one chip a kind, in order, up to three', result({ width: 768, prompt: '雪山' }, 8), ['prompt', 'seed', 'size']],
  ['the third says how many more past three', result({ width: 768, prompt: '雪山', cfg: 5 }, 8), ['prompt', 'seed', '+2']],
  ['several settings are one chip', result({ cfg: 5, sampler: 'dpmpp' }), ['settings']],
])('the chips of an older result: %s', (_, then, chips) => {
  expect(diffChips(differences(then, result(), names)).map((c) => ('more' in c ? `+${c.more}` : c.kind))).toEqual(chips)
})

/** Picture `p` of recipe `own`, fed a text by a line drawn before lines chose how it joins when `fed`. */
function picture(own: Recipe, fed: boolean): ProjectDocument {
  const params = { name: '图', recipe: own, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const text = { t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本', text: '雪中灯塔' } } }
  return {
    nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }, ...(fed ? text : {}) },
    edges: fed ? { e: { id: 'e', from: { node: 't', port: TEXT_OUT }, to: { node: 'p', port: PROMPT } } } : {},
  }
}

it.each<[string, Partial<Recipe>, Partial<Recipe>, boolean, Partial<Recipe>]>([
  ['the fields that differ, as the result was made with them', {}, { prompt: '雪山', steps: 20 }, false, { prompt: '雪山', steps: 20 }],
  ['a random seed, as the result was made with', { seed: 5 }, { seed: null }, false, { seed: null }],
  ['no creative settings when the old result had none', { creation: { transparent: true } }, {}, false, { creation: {} }],
  [
    'the old design without keeping newer settings',
    { creation: { snapback: 'off' } },
    { creation: { style: { lighting: '夕阳' } } },
    false,
    { creation: { style: { lighting: '夕阳' } } },
  ],
  ['no prompt while a text feeds it, from a result that kept none of its own', {}, { prompt: '雪山', steps: 20 }, true, { steps: 20 }],
  [
    'plugins’ values the result was made without, taken away by empty sets',
    { plugins: { 'acme.style': { style: 'oil' } }, modelFields: { 'acme.style': { style: { model: 'm', title: '风格' } } } },
    {},
    false,
    { plugins: {}, modelFields: {} },
  ],
])('用这张的参数 sends %s', (_, own, made, fed, patch) => {
  expect(settingsPatch(picture({ ...base, ...own }, fed), 'p', { recipe: { ...base, ...made }, inputs: [] })).toEqual(patch)
})

it.each<[string, Partial<Recipe>, Input[], string | null]>([
  ['nothing', {}, [], null],
  ['the words and a setting, by name', { prompt: '雪山', steps: 20 }, [], '提示词、步数已更改'],
  ['the picture an input shows', {}, [input('reference', 'ref', 2)], '输入图片已更改'],
])('a picture tells what changed since its result was made: %s', (_, own, inputs, words) => {
  const { p } = picture({ ...base, ...own }, false).nodes
  const params = { name: '参考', recipe: null, results: [{ asset: asset(1), width: 4, height: 3 }], current: 0, size: 256 }
  const ref = { id: 'ref', type: IMAGE, position: { x: 0, y: 0 }, params }
  const line = { id: 'e', from: { node: 'ref', port: 'image' }, to: { node: 'p', port: 'reference' } }
  const doc = {
    nodes: { p: { ...p!, params: { ...(p!.params as object), results: [result({}, 7, inputs)] } }, ...(inputs.length ? { ref } : {}) },
    edges: inputs.length ? { e: line } : {},
  } as ProjectDocument
  expect(changedSince(doc, 'p', names.field)).toBe(words)
})
