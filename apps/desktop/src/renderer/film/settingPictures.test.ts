import { emptyEpisode, openFilm, readFilm, type Film } from '@picreation/kernel/shared/film'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import type { NodeRecord } from '@picreation/core'
import { expect, it, vi } from 'vitest'
import { storyOf, linOf } from '../storyboard/fakeStory'
import { isFrozen, olderShots, withLatest, withPicture } from '@picreation/kernel/shared/settingPictures'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const file = (ch: string) => `${ch.repeat(64)}.png`
const picture = { asset: file('b'), kind: 'image' as const, name: '定妆' }

/** A film whose shot `s1` has 林夏, with picture `asset` if given, and the card that was `made` with her, if one was. */
function filmOf(asset?: string, made = false): { film: Film; nodes: Record<string, NodeRecord> } {
  const cast = [{ entityId: 'lin', revisionId: 'v1', pictures: [] }]
  const offering = { models: [], capabilities: [], loras: [], vaes: [], samplers: [], schedulers: [], controls: [] }
  const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 64, height: 64, count: 1 }, offering)
  const results = made ? [{ asset: file('c'), width: 8, height: 8, made: { recipe, inputs: [], cast } }] : []
  const params = { name: '镜头 1', recipe: null, results, current: 0, size: 256, steps: [], outputs: {}, shotId: 's1' }
  const card: NodeRecord = { id: 'card', type: 'image', position: { x: 0, y: 0 }, params }
  const nodes = { ...storyOf('s1', '她回头'), ...linOf(asset, 's1'), card }
  return { film: readFilm(nodes).film, nodes }
}

it.each<[string, string | undefined, boolean, { versions: string[][]; shot: string }]>([
  ['in place while nothing was made with her', undefined, false, { versions: [[file('b')]], shot: 'v1' }],
  ['as a new version the shot goes on to, once a card was made without one', undefined, true, { versions: [[], [file('b')]], shot: 'v2' }],
  [
    'as a new version the shot does not take by itself, when it has a picture',
    file('a'),
    false,
    { versions: [[file('a')], [file('b'), file('a')]], shot: 'v1' },
  ],
])('a picture goes to a person a shot has %s', (_, asset, made, want) => {
  const { film, nodes } = filmOf(asset, made)
  const next = withPicture(film, nodes, 'lin', picture, 'v2')
  expect({
    versions: next.entities[0]!.revisions.map(({ references }) => references.map((source) => source.asset)),
    shot: next.episodes[0]!.shots[0]!.references[0]!.revisionId,
  }).toEqual(want)
})

it('a picture given to a person reaches the shots of other episodes that wait for it', () => {
  const { film, nodes } = filmOf(undefined, true)
  const other = { ...emptyEpisode('e2', '第 2 集'), shots: [{ id: 's2', references: [{ entityId: 'lin', revisionId: 'v1' }] }] }
  const next = withPicture({ ...film, episodes: [...film.episodes, other] }, nodes, 'lin', picture, 'v2')
  expect(next.episodes[1]!.shots[0]!.references).toEqual([{ entityId: 'lin', revisionId: 'v2' }])
})

it.each([
  ['stays open to edit while it has no picture and nothing was made with it', undefined, false, false],
  ['stays as it is once a card was made with it', undefined, true, true],
  ['stays as it is once it has a picture', file('a'), false, true],
])('the version of a person that a shot has %s', (_, asset, made, frozen) => {
  const { film, nodes } = filmOf(asset, made)
  expect(isFrozen(film, nodes, film.entities[0]!)).toBe(frozen)
})

it('the shots left on an older version of a person are told by episode, and those of one episode go on without the others', () => {
  const { film, nodes } = filmOf(file('a'))
  const references = [{ entityId: 'lin', revisionId: 'v1' }]
  const empty = emptyEpisode('e2', '第 2 集')
  const other = { ...empty, story: { ...empty.story, shots: film.episodes[0]!.story.shots }, shots: [{ id: 's1', references }] }
  const two = openFilm({ ...film, episodes: [...film.episodes, other] }, { cuts: {} })
  const next = withPicture(two, nodes, 'lin', picture, 'v2')
  expect(olderShots(next, 'lin')).toEqual({ open: 1, others: 1, episodes: ['e2'] })
  const after = withLatest(next, 'lin', { episodes: [next.activeEpisode] })
  expect(olderShots(after, 'lin')).toEqual({ open: 0, others: 1, episodes: ['e2'] })
  expect(olderShots(withLatest(after, 'lin', { episodes: ['e2'] }), 'lin')).toEqual({ open: 0, others: 0, episodes: [] })
})
