import { expect, it } from 'vitest'
import { filmId } from './film'
import { defaultRecipe, type Offering, type Recipe } from './image'
import { shotRecipe } from './shotRecipe'

const nothing = { capabilities: [], loras: [], vaes: [], samplers: [], schedulers: [], controls: [] }
const recipe = defaultRecipe({ model: 'clip', tier: 'high', width: 1024, height: 1024, count: 1 }, { ...nothing, models: [] })
const offering = (durations?: number[]): Offering => ({
  ...nothing,
  models: [{ id: 'clip', name: 'Clip', tiers: ['high'], ...(durations && { limits: { durations } }) }],
})
/** The document of a film whose only shot is `s1`, with the length `duration`. */
function filmOf(duration: string) {
  const blank = { number: '', action: '', source: '', people: '', scene: '', sound: '', references: '', imageIds: [] }
  const params = { title: '', script: '', shots: [{ ...blank, id: 's1', duration }] }
  const id = filmId('story', 'episode-1')
  return { nodes: { [id]: { id, type: 'story', position: { x: 0, y: 0 }, params } }, edges: {} }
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
  expect(shotRecipe(filmOf(length), shot, { ...recipe, output }, offering(durations)).duration).toBe(seconds)
})
