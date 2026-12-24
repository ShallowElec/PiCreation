import type { NodeRecord } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { editCut } from './editCut'
import { emptyEpisode, filmEdit, filmName, filmPlace, openFilm, readFilm, replaceEpisode, type Film, type Review } from './film'
import { followCut, storedCut } from './followCut'
import { NOTHING_OFFERED } from './image'
import { emptyCut, playedCut, type Cut, type FilmClip } from './timeline'

const source = { asset: `${'a'.repeat(64)}.png`, kind: 'image' as const, name: '海面' }
const review = (id: string, created = 1): Review => {
  return { id, cutId: 'cut-1', created, time: 0, text: '太暗', author: '', assignee: '', status: 'open' }
}
const shot = (id: string, number = '') => {
  return { id, number, action: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
}
/** What an item's own record holds: the record's id says which item it is. */
const held = <T extends { id: string }>({ id: _, ...params }: T) => params
const record = (id: string, params: Record<string, unknown>): Record<string, NodeRecord> => ({
  [id]: { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params },
})
/** The document after `film` is stored in the one `nodes` are of, by a computer whose clock says `now`. */
function stored(film: Film, nodes: Record<string, NodeRecord> = {}, now = 1) {
  const { put, remove } = filmEdit(readFilm(nodes).film, film, nodes, now)
  const kept = Object.entries(nodes).filter(([id]) => !remove.includes(id))
  return Object.assign(Object.fromEntries(kept), ...put.map(({ id, params }) => record(id, params))) as Record<string, NodeRecord>
}
const { film } = readFilm({})
const [first] = film.episodes

describe('reading a film', () => {
  it('starts a film with one episode and one cut, before anything is stored', () => {
    expect(readFilm({})).toEqual({
      film: { episodes: [emptyEpisode('episode-1', '第 1 集')], entities: [], materials: [] },
      unreadable: [],
    })
  })

  it.each([
    ['its script', record('story/two', { title: '', script: '起雾了', shots: [] })],
    ['a cut', record('cut/two/cut-1', { ...held(emptyCut('cut-1')), created: 1 })],
    ['a comment', record('review/two/n1', held(review('n1')))],
  ])('shows an episode under a default name while %s is all that is left of it', (_, left) => {
    const { episodes } = readFilm({ ...record('episode/episode-1', { name: '启航', created: 0 }), ...left }).film
    expect(episodes.map((episode) => [episode.id, episode.name])).toEqual([
      ['episode-1', '启航'],
      ['two', '第 2 集'],
    ])
  })

  it('leaves out only the records it cannot read, and says which', () => {
    const nodes = stored({ ...film, episodes: [{ ...first!, story: { title: '', script: '起雾了', shots: [] }, reviews: [review('n1')] }] })
    const damaged = { ...nodes, ...record('cut/episode-1/cut-2', { name: '粗剪' }), ...record('entity/lin', { name: '林晚' }) }
    expect(readFilm(damaged)).toEqual({ film: readFilm(nodes).film, unreadable: ['cut/episode-1/cut-2', 'entity/lin'] })
  })

  it('leaves out of a caption a sound that is gone, which undoing one step among others can leave', () => {
    const caption = { id: 't1', start: 5, frames: 24, text: '起雾了' }
    const cut = { ...held(emptyCut('cut-1')), created: 1 }
    const left = { ...cut, captions: [{ ...caption, soundId: 'gone' }] }
    const { film } = readFilm(record('cut/episode-1/cut-1', left))
    expect(film.episodes[0]!.cuts).toEqual([{ ...emptyCut('cut-1'), captions: [caption] }])
  })

  it('lists things in the order they were made, and exports newest first', () => {
    const made = {
      cutId: 'cut-1',
      name: '成片',
      video: source,
      frames: 1,
      fps: 24,
      stills: [source, source, source],
      audio: false,
      black: [],
    }
    const nodes = {
      ...record('review/episode-1/a', held(review('a', 3))),
      ...record('review/episode-1/b', held(review('b', 2))),
      ...record('export/episode-1/a', { ...made, created: 2 }),
      ...record('export/episode-1/b', { ...made, created: 3 }),
    }
    const [episode] = readFilm(nodes).film.episodes
    expect([episode!.reviews, episode!.exports].map((items) => items.map((item) => item.id))).toEqual([
      ['b', 'a'],
      ['b', 'a'],
    ])
  })

  it.each([
    ['nothing was chosen', { cuts: {} }, 'episode-1', 'cut-1'],
    ['the ones chosen are there', { episode: 'two', cuts: { two: 'cut-2' } }, 'two', 'cut-2'],
    ['the cut chosen is gone', { episode: 'two', cuts: { two: 'cut-9' } }, 'two', 'cut-1'],
    ['the episode chosen is gone', { episode: 'three', cuts: { three: 'cut-2' } }, 'episode-1', 'cut-1'],
  ])('opens what a person has open, or the first, when %s', (_, opened, episode, cut) => {
    const two = { ...emptyEpisode('two', '第 2 集'), cuts: [emptyCut('cut-1'), emptyCut('cut-2')] }
    const open = openFilm({ ...film, episodes: [first!, two] }, opened)
    expect([open.activeEpisode, open.episodes.find((e) => e.id === open.activeEpisode)!.activeCut]).toEqual([episode, cut])
  })
})

describe('taking an edit of a film apart', () => {
  const two = { ...emptyEpisode('two', '夜航'), story: { title: '', script: '起雾了', shots: [shot('s1')] }, reviews: [review('n1')] }
  const nodes = stored({ ...film, episodes: [first!, two] })
  const from = readFilm(nodes).film
  const inTwo = (change: Partial<typeof two>) => replaceEpisode(from, { ...from.episodes[1]!, ...change })

  it.each<[string, Film, string[], string[]]>([
    ['a shot described', inTwo({ story: { ...two.story, shots: [{ ...shot('s1'), action: '挥手' }] } }), ['story/two'], []],
    ['a card chosen for a shot', inTwo({ shots: [{ id: 's1', references: [], card: 'c1' }] }), ['shot/two/s1'], []],
    ['a comment deleted', inTwo({ reviews: [] }), [], ['review/two/n1']],
    ['nothing', inTwo({}), [], []],
    ['a field set to nothing', inTwo({ cuts: [{ ...from.episodes[1]!.cuts[0]!, language: undefined } as never] }), [], []],
  ])('gives the records of %s and no other', (_, to, put, remove) => {
    const edit = filmEdit(from, to, nodes, 9)
    expect([edit.put.map(({ id }) => id).sort(), edit.remove]).toEqual([put, remove])
  })

  it('stores a new episode without a script or a cut, which whoever first writes in it does', () => {
    const { put } = filmEdit(from, { ...from, episodes: [...from.episodes, emptyEpisode('three', '归港')] }, nodes, 9)
    expect(put).toEqual([{ id: 'episode/three', params: { name: '归港', created: 9 } }])
  })

  describe('in a cut', () => {
    const clip = (id: string, frames = 24): FilmClip => {
      return { id, name: id, inFrame: 0, frames, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 }
    }
    const captions = (starts: unknown[]) => starts.map((start, i) => ({ id: `t${i}`, start, frames: 5, text: '起雾了' }))
    const cut: Cut = { ...emptyCut('cut-1'), clips: [clip('c1'), clip('c2')], captions: captions([6, 20, 30]) as Cut['captions'] }
    const nodes = (cut: Cut) => stored(replaceEpisode(film, { ...first!, cuts: [storedCut(cut)] }))
    const params = (cut: Cut) => nodes(cut)['cut/episode-1/cut-1']!.params

    it.each<[string, Partial<Cut>, unknown[]]>([
      [
        'the clip it starts on, or the last past the end of the picture',
        { clips: [clip('c1')] },
        [
          ['c1', 6],
          ['c1', 20],
          ['c1', 30],
        ],
      ],
      ['the beginning while there is no clip', { clips: [] }, [6, 20, 30]],
      ['the beginning while its track is not in sync', { sync: [] }, [6, 20, 30]],
    ])('counts a caption’s start from %s', (_, over, starts) => {
      expect(params({ ...cut, ...over })['captions']).toEqual(captions(starts))
      const [first] = readFilm(nodes({ ...cut, ...over })).film.episodes
      const read = followCut({ nodes: {}, edges: {} }, first!, first!.cuts[0]!, NOTHING_OFFERED)
      expect(playedCut(read)).toEqual(playedCut({ ...cut, ...over }))
    })

    it('writes of a ripple the clip it trims and the captions that come to stand on another', () => {
      const trimmed = params(editCut(cut, { type: 'rippleTrim', clip: 'c1', frames: 12 }))
      const starts = [
        ['c1', 6],
        ['c2', 8],
        ['c2', 6],
      ]
      expect(trimmed).toEqual({ ...params(cut), clips: [clip('c1', 12), clip('c2')], captions: captions(starts) })
    })
  })

  it.each([
    ['episodes', 'episode-1', (to: Film, id: string) => ({ ...to, episodes: [...to.episodes, emptyEpisode(id, id)] })],
    [
      'cuts',
      'cut-1',
      (to: Film, id: string) => replaceEpisode(to, { ...to.episodes[0]!, cuts: [...to.episodes[0]!.cuts, emptyCut(id, id)] }),
    ],
  ] as const)('keeps %s in the order they were added, also from computers whose clocks disagree', (list, start, add) => {
    let nodes: Record<string, NodeRecord> = {}
    const read = () => readFilm(nodes).film
    const ids = () => (list === 'cuts' ? read().episodes[0]!.cuts : read().episodes).map((item) => item.id)
    for (const [id, now] of [
      ['z', 500],
      ['m', 20],
      ['a', 20],
    ] as const)
      nodes = stored(add(read(), id), nodes, now)
    expect(ids()).toEqual([start, 'z', 'm', 'a'])
  })

  it('leaves an episode deleted that was only shown, though nobody stored the one that stays either', () => {
    const nodes = record('story/two', { title: '', script: '起雾了。', shots: [] })
    const [shown, two] = readFilm(nodes).film.episodes
    expect([shown?.id, two?.id]).toEqual(['episode-1', 'two'])
    expect(readFilm(stored({ ...film, episodes: [two!] }, nodes)).film.episodes).toEqual([two])
  })
})

it.each([
  ['episode/two', '剧集「夜航」'],
  ['story/two', '「夜航」的剧本'],
  ['shot/two/s1', '「夜航」的镜头 1A'],
  ['shot/two/s2', '「夜航」的镜头 2'],
  ['cut/two/cut-1', '剪辑「预告片」'],
  ['material/pier', '素材「海面」'],
  ['review/two/n1', '批注「太暗」'],
  ['entity/lin', '设定「林晚」'],
  ['story-request/two', '「夜航」的分镜请求'],
])('calls the record %s %s', (id, name) => {
  const nodes = {
    ...record('episode/episode-1', { name: '启航', created: 0 }),
    ...record('episode/two', { name: '夜航', created: 1 }),
    ...record('story/two', { title: '', script: '', shots: [shot('s1', '1A'), shot('s2')] }),
    ...record('cut/two/cut-1', { name: '预告片' }),
    ...record('material/pier', { source }),
    ...record('review/two/n1', { text: '太暗' }),
    ...record('entity/lin', { name: '林晚' }),
  }
  expect(filmName(nodes, id)).toBe(name)
})
