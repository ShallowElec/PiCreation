import type { NodeRecord } from '@picreation/core'
import { expect, it } from 'vitest'
import { activeCut, filmEdit, filmId, filmPlace, readFilm, type Episode } from './film'
import { IMAGE } from './image'
import { filmSummary } from './miniature'
import type { StoredClip, FilmSource } from './timeline'

const asset = (name: string) => `${name.repeat(64)}.png`
const still = (name: string): FilmSource => ({ asset: asset(name), kind: 'image', name })

const card = (name: string, shotId?: string): NodeRecord => ({
  id: name,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name, recipe: null, results: [{ asset: asset(name), width: 100, height: 50 }], current: 0, size: 100, shotId },
})

const SHOT = { number: '', action: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
const story = (script: string, shots: string[] = []): NodeRecord => ({
  id: filmId('story', 'episode-1'),
  type: 'story',
  position: { x: 0, y: 0 },
  params: { title: '', script, shots: shots.map((id) => ({ ...SHOT, id })) },
})

/** The records of a film whose episode is as `change` leaves it. */
function film(change: (episode: Episode) => void): NodeRecord[] {
  const { film } = readFilm({})
  const changed = structuredClone(film)
  change(changed.episodes[0]!)
  return filmEdit(film, changed, {}, 1).put.map(({ id, params }) => ({ id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }))
}

const use = (episode: Episode, id: string, card: string) => episode.shots.push({ id, references: [], card })

const CLIP = { inFrame: 0, frames: 48, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 } as const
const place = (episode: Episode, clip: Partial<StoredClip> & { id: string }) =>
  activeCut(episode).clips.push({ ...CLIP, name: clip.id, ...clip })

function exported(episode: Episode, id: string, first: FilmSource): void {
  const stills = [first, still('0'), still('0')]
  const of = {
    cutId: episode.activeCut,
    created: episode.exports.length + 1,
    video: still('0'),
    frames: 48,
    fps: 24,
    audio: true,
    black: [],
  }
  episode.exports.push({ id, name: id, stills, ...of })
}

const summary = (nodes: NodeRecord[]) => filmSummary({ nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: {} })

it.each<[string, NodeRecord[]]>([
  [
    'the version in use of the first shot, before the cards and the cut',
    [
      story('', ['one', 'two']),
      ...[card('b', 'one'), card('a', 'one'), card('c', 'two')],
      ...film((episode) => {
        use(episode, 'two', 'c')
        use(episode, 'one', 'a')
        place(episode, { id: 'clip', source: still('d') })
      }),
    ],
  ],
  ['the first shot’s card while no version is in use', [story('', ['one', 'two']), card('b', 'two'), card('a', 'one'), card('c')]],
  ['of the first shot that has a picture', [story('', ['one', 'two']), card('a', 'two'), card('c')]],
  [
    'the first picture left in the cut when no shot has one',
    [
      story('', ['one']),
      card('b'),
      ...film((episode) => {
        place(episode, { id: 'left out', source: still('c'), excluded: true })
        place(episode, { id: 'empty' })
        place(episode, { id: 'clip', source: still('a') })
      }),
    ],
  ],
  [
    'the first still of the cut’s last export when the cut has no picture',
    [
      card('b'),
      ...film((episode) => {
        exported(episode, 'first', still('c'))
        exported(episode, 'last', still('a'))
      }),
    ],
  ],
  ['the newest picture on the canvas of a project without a film', [card('b'), card('a')]],
])('takes as the cover %s', (_, nodes) => {
  expect(summary(nodes).cover).toBe(asset('a'))
})

it('shows the overlay as cover and counts the closing title after the last picture', () => {
  const nodes = film((episode) => {
    const cut = activeCut(episode)
    cut.overlays = [{ ...CLIP, id: 'layer', lane: 1, name: '灯塔', start: 0, source: still('a') }]
    cut.captions = [{ id: 'title', lane: 1, start: 48, frames: 24, text: '尾声' }]
  })
  expect(summary(nodes)).toMatchObject({ cover: asset('a'), duration: 3 })
})

it('gives the first words of the script only while there is no picture to show', () => {
  const script = story(`\n  第一场  码头\n${'海风很大。'.repeat(80)}`)
  const { words } = summary([script])
  expect(words).toMatch(/^第一场 {2}码头\n海风很大。/)
  expect(words?.length).toBeLessThan(200)
  expect([summary([script, card('a')]).words, summary([story('  \n')]).words]).toEqual([undefined, undefined])
})
