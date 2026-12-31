import type { NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE, PROMPT, type Recipe, type Result } from '@picreation/kernel/shared/image'
import { TEXT, TEXT_OUT } from '@picreation/kernel/shared/text'
import { expect, it } from 'vitest'
import { storyOf } from '../storyboard/fakeStory'
import { search } from './search'

/** A day of November 2026 in local time; the 26th is a Thursday. */
const on = (day: number, hour = 12) => new Date(2026, 10, day, hour).getTime()
const NOW = on(26, 15)
const MODELS = [
  { id: 'flux-dev', name: 'FLUX.1 Dev' },
  { id: 'moss-image', name: 'MOSS 图像' },
]

const recipe = (prompt: string, o: { model?: string; negative?: string } = {}): Recipe => ({
  ...defaultRecipe(
    { model: o.model ?? 'moss-image', tier: '', width: 512, height: 512, count: 1 },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
    prompt,
  ),
  negative: o.negative ?? '',
})

const run = (r: Recipe, seed: number, at?: number, liked?: boolean): Result => ({
  asset: `${'a'.repeat(64)}.png`,
  width: 512,
  height: 512,
  made: { recipe: r, inputs: [], seed, ...(at === undefined ? {} : { at }) },
  ...(liked ? { liked } : {}),
})

const picture = (id: string, r: Recipe, results: Result[], name = id): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name, recipe: r, results, current: Math.max(0, results.length - 1), size: 260 },
})

const lighthouse = recipe('海边的灯塔，黄昏')
const forest = recipe('misty forest at dawn', { model: 'flux-dev', negative: 'blurry' })
const cabin = recipe('Forest cabin')
const DOC = {
  nodes: Object.fromEntries(
    [
      picture('lighthouse', lighthouse, [run(lighthouse, 41, on(26, 9)), run(lighthouse, 42, on(26, 10), true)], '灯塔'),
      picture('forest', forest, [run(forest, 7, on(25))]),
      // Made before results kept when they were made.
      picture('cabin', cabin, [run(cabin, 42)]),
      picture('monday', recipe('river'), [run(recipe('river'), 3, on(23, 8))]),
      picture('friday', recipe('mountain'), [run(recipe('mountain'), 5, on(20))]),
    ].map((n) => [n.id, n]),
  ),
  edges: {},
}
const found = (query: string) => search(query, { doc: DOC, models: MODELS, now: NOW }).map((h) => h.node)

it.each<[string, string[]]>([
  ['海边', ['lighthouse']],
  ['灯塔', ['lighthouse']],
  ['ＦＯＲＥＳＴ', ['cabin', 'forest']],
  ['blurry', ['forest']],
  ['misty dawn', ['forest']],
  ['misty cabin', []],
  ['seed:42', ['cabin', 'lighthouse']],
  ['种子：42', ['cabin', 'lighthouse']],
  ['seed:abc', []],
  ['model:flux', ['forest']],
  ['模型:dev', ['forest']],
  ['model:"flux.1 dev"', ['forest']],
  ['date:今天', ['lighthouse']],
  ['日期:昨天', ['forest']],
  ['date:本周', ['forest', 'lighthouse', 'monday']],
  ['date:2026-11-20', ['friday']],
  ['date:2026-11-23..2026-11-20', ['friday', 'monday']],
  ['date:2026-02-30', []],
  ['date:soon', []],
  ['喜欢', ['lighthouse']],
  ['liked', ['lighthouse']],
  ['"liked"', []],
  // A filter is met by one result with every other filter and word, not by several between them.
  ['seed:41 liked', []],
  ['forest seed:7', ['forest']],
  // A key not finished yet asks nothing.
  ['forest seed:', ['cabin', 'forest']],
  ['seed:', []],
  ['  ', []],
])('the query %j finds %j', (query, ids) => {
  expect(found(query).sort()).toEqual(ids)
})

it('finds the card of a shot by the number the shot has now, not by the one it is still named by', () => {
  const card = picture('card', recipe(''), [], '镜头 7')
  const nodes = { ...storyOf('s1', '灯塔亮起'), card: { ...card, params: { ...card.params, shotId: 's1' } } }
  const hits = (query: string) => search(query, { doc: { nodes, edges: {} }, models: MODELS, now: NOW }).map((h) => h.node)
  expect([hits('镜头 1'), hits('灯塔'), hits('镜头 7')]).toEqual([['card'], ['card'], []])
})

it.each<[string, string[]]>([
  ['雪景', ['note']],
  ['dusk', ['note']],
  ['misty', ['forest', 'note']],
  ['misty liked', []],
  ['misty model:flux', ['forest']],
])('a text is found by its name and words but by no filter: %j finds %j', (query, ids) => {
  const note: NodeRecord = { id: 'note', type: TEXT, position: { x: 0, y: 0 }, params: { name: '雪景', text: 'misty snow at dusk' } }
  const doc = { nodes: { ...DOC.nodes, note }, edges: {} }
  expect(
    search(query, { doc, models: MODELS, now: NOW })
      .map((h) => h.node)
      .sort(),
  ).toEqual(ids)
})

it('finds a picture not made yet by the words of the text that gives it its description', () => {
  const note: NodeRecord = { id: 'note', type: TEXT, position: { x: 0, y: 0 }, params: { name: '雪景', text: 'misty snow at dusk' } }
  const fed = picture('fed', recipe(''), [])
  const edge = { id: 'e', from: { node: 'note', port: TEXT_OUT }, to: { node: 'fed', port: PROMPT } }
  const doc = { nodes: { ...DOC.nodes, note, fed }, edges: { e: edge } }
  const hits = search('snow', { doc, models: MODELS, now: NOW })
  expect(hits.map((h) => [h.node, h.match?.text]).sort()).toEqual([
    ['fed', '提示词：misty snow at dusk'],
    ['note', '提示词：misty snow at dusk'],
  ])
})

it('ranks a word at the start of a field before one on its own before one inside another, then the newest', () => {
  const r = (prompt: string) => recipe(prompt)
  const doc = {
    nodes: Object.fromEntries(
      [
        picture('inside', r('rainforest'), [run(r('rainforest'), 1, on(26))]),
        picture('own', r('misty forest'), [run(r('misty forest'), 1, on(26))]),
        picture('startOld', r('forest path'), [run(r('forest path'), 1, on(20))]),
        picture('startNew', r('forest lake'), [run(r('forest lake'), 1, on(25))]),
      ].map((n) => [n.id, n]),
    ),
    edges: {},
  }
  expect(search('forest', { doc, models: [], now: NOW }).map((h) => h.node)).toEqual(['startNew', 'startOld', 'own', 'inside'])
})

it('never finds a result made before results kept their time by a date, however wide', () => {
  expect(found('date:2000-01-01..2100-01-01')).not.toContain('cabin')
})

it('says which result matched and where', () => {
  const [seed] = search('seed:41', { doc: DOC, models: MODELS, now: NOW })
  expect(seed).toMatchObject({ node: 'lighthouse', result: 0, why: ['种子：41'] })
  const [text] = search('dawn model:flux', { doc: DOC, models: MODELS, now: NOW })
  expect([text?.match?.text, text?.why]).toEqual(['提示词：misty forest at dawn', ['模型：FLUX.1 Dev']])
  // Named by its description, it says the description, not the name the list shows anyway.
  const [named] = search('mountain', { doc: DOC, models: MODELS, now: NOW })
  expect(named?.match?.text).toBe('提示词：mountain')
})

const LONG =
  'a quiet harbour town with fishing boats moored along the stone quay, under a cinematic golden light that spills over wet cobblestones and slate roofs'
const LONG_CJK =
  '清晨的港口小镇，渔船停泊在石砌码头边，金色的电影感光线洒在潮湿的鹅卵石街道和青石板屋顶上，远处的灯塔在薄雾中若隐若现，海鸥在桅杆之间盘旋，整个画面安静而温暖，带着淡淡的怀旧气息，像一张褪了色的老照片，又像一段被海风吹散的旧梦'

it.each([
  ['a short text whole', 'light', 'cinematic, golden light', 'cinematic, golden light'],
  [
    'no more than about 20 characters after the match',
    'cozy',
    'a cozy reading nook by a rainy window, warm lamp light',
    'a cozy reading nook by a…',
  ],
  ['words round the match in a long text, cut between words', 'golden', LONG, '…quay, under a cinematic golden light that spills…'],
  // A Chinese character is two columns wide, so the match is as near the line's start as in English and the line's
  // ellipsis does not hide it. NFKC, which the search reads texts in, makes the full-width comma a plain one.
  [
    'characters round the match in a long Chinese text, counted by width',
    '灯塔',
    LONG_CJK,
    '…道和青石板屋顶上,远处的灯塔在薄雾中若隐若现,海…',
  ],
])('a hit shows %s', (_, query, prompt, why) => {
  const doc = { nodes: { p: picture('p', recipe(prompt), []) }, edges: {} }
  expect(search(query, { doc, models: [], now: NOW })[0]?.match?.text).toBe(`提示词：${why}`)
})
