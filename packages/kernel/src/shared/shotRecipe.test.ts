import { expect, it } from 'vitest'
import type { Limits } from '@picreation/plugin-api'
import type { NodeRecord } from '@picreation/core'
import { filmId, readFilm } from './film'
import { defaultRecipe, IMAGE, initialSampling, type Offering, type Recipe } from './image'
import { boardRecipe, otherShape, pickedRecipe, shapedRecipe, shotRecipe, type BoardPicks } from './shotRecipe'

const nothing = { capabilities: [], loras: [], vaes: [], samplers: [], schedulers: [], controls: [] }
const recipe = defaultRecipe({ model: 'clip', tier: 'high', width: 1024, height: 1024, count: 1 }, { ...nothing, models: [] })
const offering = (limits: Limits = {}): Offering => ({
  ...nothing,
  models: [
    { id: 'clip', name: 'Clip', tiers: ['high'], limits },
    { id: 'square', name: 'Square', tiers: ['high'], limits: { sizes: [{ width: 1024, height: 1024 }] } },
    { id: 'flow', name: 'Flow', tiers: ['high'], takes: ['prompt'] },
  ],
})
/** The document of a film whose only shot is `s1`, with the length `duration` and `cards` on the canvas. */
function filmOf(duration = '', cards: NodeRecord[] = []) {
  const blank = { number: '', action: '', source: '', people: '', scene: '', sound: '', references: '', imageIds: [] }
  const params = { title: '', script: '', shots: [{ ...blank, id: 's1', duration }] }
  const story = { id: filmId('story', 'episode-1'), type: 'story', position: { x: 0, y: 0 }, params }
  return { nodes: Object.fromEntries([story, ...cards].map((node) => [node.id, node])), edges: {} }
}

it.each<[string, { length?: string; durations?: number[]; shot?: string; output?: Recipe['output'] }, number]>([
  ['the shortest its model makes that covers the shot', { length: '6s', durations: [10, 4, 8] }, 8],
  ['just as long as the shot where its model makes that', { length: '4s', durations: [4, 8] }, 4],
  ['the longest its model makes when none covers the shot', { length: '12s', durations: [4, 10, 8] }, 10],
  ['whole seconds that cover the shot when its model does not say which it makes', { length: '3.5s' }, 4],
  ['no longer than a recipe may ask for', { length: '2:00' }, 60],
  ['what its recipe says when it is of no shot', { shot: 'gone' }, recipe.duration],
  ['what its recipe says when it is a still', { output: 'image', length: '8s' }, recipe.duration],
])('a new card of a shot is %s', (_, { length = '', durations, shot = 's1', output = 'video' }, seconds) => {
  const limits = durations && { durations }
  expect(shotRecipe(filmOf(length), shot, { ...recipe, output }, offering(limits)).duration).toBe(seconds)
})

const sizes = (...all: [number, number][]) => ({ sizes: all.map(([width, height]) => ({ width, height })) })
const wan = sizes([832, 480], [480, 832], [1280, 720], [720, 1280])
it.each<[string, { from?: [number, number]; cut?: [number, number]; limits?: Limits; model?: string }, [number, number]]>([
  ['the size nearest the film’s shape', { limits: sizes([1024, 1024], [1536, 1024], [1920, 1080]) }, [1920, 1080]],
  ['of sizes in that shape the one with about as many pixels', { limits: sizes([3840, 2160], [1280, 720], [1920, 1080]) }, [1280, 720]],
  ['its own size where that is in the shape already, as rounded by its model', { from: [832, 480], limits: wan }, [832, 480]],
  ['that size on its side for an upright film', { from: [832, 480], cut: [1080, 1920], limits: wan }, [480, 832]],
  ['the size menu’s own where its model does not say which sizes it makes', {}, [1344, 768]],
  ['that on its side for an upright film', { from: [1024, 768], cut: [1080, 1920] }, [768, 1344]],
  ['the shape itself, as many pixels in all, where the menu has none of it', { cut: [2560, 1080] }, [1568, 656]],
  ['its own size where that is in the shape already, for such a model', { from: [1920, 1080] }, [1920, 1080]],
  ['no more pixels than such a model draws', { limits: { pixels: { native: 262_144, max: 262_144 } } }, [672, 384]],
  ['no longer a side than such a model draws', { limits: { side: 1024 } }, [1024, 576]],
  ['the model’s grid even outside the size menu', { cut: [2560, 1024], limits: { side: 1000, grid: 64 } }, [960, 384]],
  ['the size it had where its model takes none', { model: 'flow' }, [1024, 1024]],
])('a recipe in the shape of a film has %s', (_, { from = [1024, 1024], cut = [1920, 1080], limits, model = 'clip' }, [width, height]) => {
  const given = { ...recipe, model, width: from[0], height: from[1] }
  expect(shapedRecipe(given, { width: cut[0], height: cut[1] }, offering(limits))).toEqual({ ...given, width, height })
})

it('lists the cards of a film in another shape than it, with the size each takes in that shape', () => {
  const card = (id: string, width: number, height: number, made: boolean, own: Partial<Recipe> = {}): NodeRecord => {
    const results = made ? [{ asset: `${'a'.repeat(64)}.png`, width, height }] : []
    const params = { name: id, shotId: 's1', recipe: { ...recipe, width, height, ...own }, results, current: 0, size: 256 }
    return { id, type: IMAGE, position: { x: 0, y: 0 }, params }
  }
  const doc = filmOf('', [
    card('square', 1024, 1024, true),
    card('wide', 1344, 768, true),
    card('not made', 1024, 1024, false),
    card('to be made again', 1024, 1024, true, { width: 1344, height: 768 }),
    card('of a model that makes only squares', 1024, 1024, true, { model: 'square' }),
  ])
  const size = { width: 1344, height: 768 }
  expect(otherShape(doc, readFilm(doc.nodes).film.episodes[0]!, offering())).toEqual([
    { card: 'square', made: true, ...size },
    { card: 'not made', made: false, ...size },
    { card: 'to be made again', made: true, ...size },
  ])
})

it('starts the next picture of a storyboard with the model and 质量 its last card has, else with the usual', () => {
  const made = (id: string, since: number, model: string): NodeRecord => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, shotId: 's1', shotSince: since, recipe: { ...recipe, model }, results: [], current: 0, size: 320 },
  })
  const chosen = (...cards: NodeRecord[]) => {
    const doc = filmOf('', cards)
    return boardRecipe(doc, readFilm(doc.nodes).film.episodes[0]!, recipe, offering()).model
  }
  expect(chosen()).toBe('clip')
  expect(chosen(made('a', 2, 'square'), made('b', 1, 'clip'))).toBe('square')
  expect(chosen(made('a', 2, 'removed'), made('b', 1, 'square'))).toBe('square')
})

it.each<[string, BoardPicks[string] | undefined, Partial<Recipe>]>([
  [
    'the choice for its episode, in the film’s shape',
    { all: { model: 'square', tier: 'high' }, shots: {} },
    { model: 'square', width: 1024 },
  ],
  [
    'its own choice before that',
    { all: { model: 'square', tier: 'high' }, shots: { s1: { model: 'flow', tier: 'high' } } },
    { model: 'flow' },
  ],
  ['not the choice of another shot', { shots: { s2: { model: 'flow', tier: 'high' } } }, { model: 'clip' }],
  ['the size picked', { all: { model: 'clip', tier: 'high', size: { width: 512, height: 512 } }, shots: {} }, { width: 512, height: 512 }],
  [
    'the usual where the model chosen is offered no more',
    { all: { model: 'gone', tier: 'high' }, shots: {} },
    { model: 'clip', width: 1344 },
  ],
])('starts the card of a shot with %s', (_, picks, expected) => {
  const doc = filmOf()
  const episode = readFilm(doc.nodes).film.episodes[0]!
  const given = { usual: recipe, picks: picks ? { [episode.id]: picks } : {}, offering: offering() }
  expect(pickedRecipe(doc, episode, 's1', given)).toMatchObject(expected)
})

it.each<[string, string, string, { steps: number; cfg: number }]>([
  ['Turbo picked where SDXL is the usual', 'sdxl', 'turbo', { steps: 4, cfg: 1 }],
  ['SDXL picked where Turbo is the usual', 'turbo', 'sdxl', { steps: 30, cfg: 5 }],
  ['a model that states nothing picked where Turbo is the usual', 'turbo', 'plain', { steps: 30, cfg: 3 }],
])('starts a shot with the steps and CFG of the model it is made with: %s', (_, usual, model, sampling) => {
  const models = [
    { id: 'sdxl', name: 'SDXL', tiers: ['high'], samplingDefaults: { cfg: 5 } },
    { id: 'turbo', name: 'Turbo', tiers: ['high'], samplingDefaults: { steps: 4, cfg: 1 } },
    { id: 'plain', name: 'Plain', tiers: ['high'] },
  ]
  const info = { ...nothing, models }
  const own = initialSampling({ ...recipe, model: usual }, info)
  const params = { name: 'a', shotId: 's1', recipe: { ...own, model, steps: 12, cfg: 9 }, results: [], current: 0, size: 320 }
  const doc = filmOf()
  const episode = readFilm(doc.nodes).film.episodes[0]!
  const picks = { [episode.id]: { all: { model, tier: 'high' }, shots: {} } }
  expect(pickedRecipe(doc, episode, 's1', { usual: own, picks, offering: info })).toMatchObject({ model, ...sampling })
  const last = filmOf('', [{ id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }])
  expect(boardRecipe(last, episode, own, info)).toMatchObject({ model, ...sampling })
})
