/** The cards a storyboard's shots get on the canvas, on the real bus with the app's commands. */
import type { NodeRecord } from '@picreation/core'
import { expect, it } from 'vitest'
import { settingsMetas } from './delivery'
import { card, file, recipe, result, setup, shot, starts } from './fakeFilm'
import { emptyEpisode, filmEdit, filmPlace, readFilm } from './shared/film'
import { FRAME, membersOf, readFrame } from './shared/frame'
import { cardRects, cardTitle, IMAGE, nodeRect, readImage, titleAt } from './shared/image'
import { intersects, pictureFootprint } from './shared/layout'
import { recipeFile } from './shared/recipe'
import { cardShows, cardsOf, shotVersions } from './shared/shots'
import { referenceChoices } from './shared/storyboard'

const shots = ['s1', 's2', 's3', 's4', 's5'].map((id) => shot(id, { action: id }))
const wide = { ...recipe, prompt: '', width: 1344, height: 768 }
const missing = (...ids: string[]) => ids.map((shot) => ({ shot, recipe: wide, missing: true }))
const add = (film: ReturnType<typeof setup>, cards: object[], account?: string) => {
  const outcome = film.run('shot.edit', { episode: film.episode().id, steps: [], removing: [], cards }, account)
  if (!outcome.ok) throw new Error(outcome.message)
  return (outcome.result as { ids: string[] }).ids
}
const frames = ({ bus }: ReturnType<typeof setup>) => Object.values(bus.document.nodes).filter((node) => node.type === FRAME)
const inside = ({ bus }: ReturnType<typeof setup>, frame: string) =>
  membersOf(bus.document, frame, (node) => {
    const p = readImage(node)
    return p && nodeRect(node, p)
  })
const at = (node: NodeRecord, x: number, y: number): NodeRecord => ({ ...node, position: { x, y } })
const frame = (id: string, x: number, y: number, w: number, h: number): NodeRecord => ({
  id,
  type: FRAME,
  position: { x, y },
  params: { name: id, w, h, collapsed: false },
})
/** No two cards come over each other, with the controls each shows below it. */
const apart = ({ bus }: ReturnType<typeof setup>) => {
  const boxes = cardRects(bus.document).map(pictureFootprint)
  return boxes.every((a, i) => boxes.slice(i + 1).every((b) => !intersects(a, b)))
}

it('puts the cards of shots into a frame of their storyboard under what is on the canvas, which one undo takes back whole', () => {
  const film = setup([at(card('other', [file('1')], 'gone'), 300, 900)], { shots })
  const before = film.bus.document
  const ids = add(film, missing('s1', 's2', 's3'))
  const [board, ...more] = frames(film)
  expect(more).toEqual([])
  expect(readFrame(board)).toMatchObject({ name: film.episode().name, collapsed: false })
  expect(inside(film, board!.id).toSorted()).toEqual(ids.toSorted())
  expect(board!.position.y).toBeGreaterThan(900)
  expect(apart(film)).toBe(true)
  expect(film.bus.undoLabelOf({ account: 'a' })).toBe('生成画面')
  film.undo()
  expect(film.bus.document).toEqual(before)
})

it('calls the card of a shot after what the shot shows, also once those words change', () => {
  const film = setup([card('source', [file('1')], 'gone')], {
    shots: [shot('s1', { action: '灯塔亮起，渡轮靠岸' }), shot('s2', { action: '他回头' })],
  })
  const ids = add(film, [...missing('s1'), { shot: 's2', picture: 'source' }])
  const titles = () => ids.map((id) => titleAt(film.bus.document, id))
  expect(titles()).toEqual(['灯塔亮起', '他回头'])
  const { story } = film.episode()
  film.edit({ story: { ...story, shots: story.shots.map((s) => ({ ...s, action: `改过${s.action}` })) } })
  expect(titles()).toEqual(['改过灯塔亮起', '改过他回头'])
})

it('names what a card of a shot goes out as after what the shot shows, in the film and in files', () => {
  const words = (action: string) => ({ shots: [shot('s1', { action })] })
  const made = card('p', [file('1'), file('2')])
  const nodes = [{ ...made, params: { ...made.params, name: '未命名' } }]
  for (const [action, title] of [
    ['灯塔亮起，渡轮靠岸', '灯塔亮起'],
    ['他回头', '他回头'],
  ] as const) {
    // The same record of the card each time, as when only the shot was edited.
    const { document } = setup(nodes, words(action)).bus
    expect(cardShows(document.nodes, 'p')?.name).toBe(title)
    expect(shotVersions(document, 's1').map((v) => v.source.name)).toEqual([title, title])
    expect(recipeFile(document, ['p'], [], () => null)?.pictures[0]?.name).toBe(title)
    expect(
      settingsMetas(
        document,
        ['p'],
        () => '',
        () => null,
      )[0]?.name,
    ).toBe(title)
  }
})

it.each<[string, { name: string; shotId?: string; prompt?: string }, string]>([
  ['the number of its shot by what the shot shows now', { name: '镜头 7', shotId: 's1' }, '灯塔亮起'],
  ['nothing yet by what the shot shows now', { name: '未命名', shotId: 's1' }, '灯塔亮起'],
  ['the number of a shot since deleted by its own prompt', { name: '镜头 7', shotId: 'gone', prompt: '雨夜，码头' }, '雨夜'],
  ['a name somebody gave it by that', { name: '镜头 特写', shotId: 's1' }, '镜头 特写'],
  ['a number, but for no shot, by that', { name: '镜头 7' }, '镜头 7'],
])('calls a card named %s, and leaves the document as it is', (_, { name, shotId, prompt = '' }, title) => {
  const film = setup([], { shots: [shot('s1', { action: '灯塔亮起，渡轮靠岸' })] })
  const before = film.bus.document
  expect(cardTitle(before, { name, ...(shotId && { shotId }), recipe: { ...recipe, prompt } })).toBe(title)
  expect(film.bus.document).toBe(before)
})

it('stands the cards in the order of the shots, whichever is added first, moving none', () => {
  const film = setup([], { shots })
  const [third] = add(film, missing('s3'))
  const stood = film.bus.document.nodes[third!]!.position
  add(film, missing('s1', 's2'))
  add(film, missing('s5', 's4'))
  expect(frames(film)).toHaveLength(1)
  expect(film.bus.document.nodes[third!]!.position).toEqual(stood)
  const order = shots
    .map(({ id }) => ({ id, ...film.bus.document.nodes[cardsOf(film.bus.document.nodes, id)[0]!.id]!.position }))
    .toSorted((a, b) => a.y - b.y || a.x - b.x)
  expect(order.map(({ id }) => id)).toEqual(['s1', 's2', 's3', 's4', 's5'])
})

it.each<[string, NodeRecord[], (board: { w: number; h: number }) => void]>([
  ['down where that is free', [], ({ w, h }) => expect([w, h > 500]).toEqual([452, true])],
  [
    'to the right where something stands below',
    [at(card('below', [], 'gone'), 40, 560)],
    ({ w, h }) => expect([w > 452, h]).toEqual([true, 500]),
  ],
])('makes a full frame larger %s', (_, others, check) => {
  const film = setup([frame('board', 0, 0, 452, 500), at(card('one'), 66, 68), ...others], { shots })
  add(film, missing('s2'))
  expect(frames(film)).toHaveLength(1)
  check(readFrame(film.bus.document.nodes['board'])!)
  expect(inside(film, 'board')).toHaveLength(2)
  expect(inside(film, 'board')).not.toContain('below')
  expect(apart(film)).toBe(true)
})

it('starts another frame rather than take in what stands on both sides of a full one', () => {
  const others = [at(card('below', [], 'gone'), 40, 560), frame('beside', 480, 0, 600, 500)]
  const film = setup([frame('board', 0, 0, 452, 500), at(card('one'), 66, 68), ...others], { shots })
  const [id] = add(film, missing('s2'))
  expect(film.bus.document.nodes['board']!.params).toMatchObject({ w: 452, h: 500 })
  const fresh = frames(film).find(({ id }) => id !== 'board' && id !== 'beside')!
  expect(inside(film, fresh.id)).toEqual([id])
  expect(apart(film)).toBe(true)
})

it('adds no second card to a shot that two people have made at once', () => {
  const film = setup([], { shots })
  const [first] = add(film, missing('s1'))
  const [again, second] = add(film, missing('s1', 's2'), 'b')
  expect(again).toBe(first)
  expect(cardsOf(film.bus.document.nodes, 's1')).toHaveLength(1)
  expect(cardsOf(film.bus.document.nodes, 's2').map(({ id }) => id)).toEqual([second])
  // The one of the other person takes back their own alone.
  film.undo('b')
  expect(cardsOf(film.bus.document.nodes, 's1')).toHaveLength(1)
  expect(cardsOf(film.bus.document.nodes, 's2')).toEqual([])
})

it('makes the picture of another card the one of a shot, which stays where it was too', () => {
  const source = at(
    { ...card('source', [file('1'), file('2')]), params: { ...card('source', [file('1'), file('2')]).params, shotId: 's9' } },
    0,
    0,
  )
  const film = setup([at(card('ref', [file('3')], 's9'), 900, 0), source], { shots, edges: [starts('ref', 'source')] })
  const [id] = add(film, [{ shot: 's2', picture: 'source' }])
  expect(film.shows('s2')).toMatchObject({ card: id, source: { asset: file('2') } })
  expect(readImage(film.bus.document.nodes[id!])).toMatchObject({ results: [result(file('2'))], recipe: { model: recipe.model } })
  expect(Object.values(film.bus.document.edges)).toContainEqual(
    expect.objectContaining({ from: { node: 'ref', port: 'image' }, to: { node: id, port: 'first' } }),
  )
  expect(film.bus.document.nodes['source']).toEqual(source)
  expect(film.bus.undoLabelOf({ account: 'a' })).toBe('选择画面')
  film.undo()
  expect(film.shows('s2')).toBeUndefined()
})

it.each([
  ['shows nothing', card('source', [], 'gone')],
  ['is a sound', card('source', [file('4', 'wav')], 'gone')],
])('takes no picture from a card that %s', (_, source) => {
  const film = setup([source], { shots })
  expect(
    film.run('shot.edit', { episode: film.episode().id, steps: [], removing: [], cards: [{ shot: 's2', picture: 'source' }] }),
  ).toMatchObject({
    ok: false,
    message: '这张卡片没有可用的画面',
  })
  expect(Object.values(film.bus.document.nodes).filter(({ type }) => type === IMAGE)).toHaveLength(1)
})

it('makes no card of a shot whose reference is gone, and says which shot it is', () => {
  const film = setup([], { shots: [shots[0]!, { ...shots[1]!, imageIds: ['gone'] }] })
  expect(() => add(film, missing('s1', 's2'))).toThrow('镜头 2 的参考图已失效，请重新选择')
  expect(frames(film)).toEqual([])
})

it('offers a shot the cards that show a picture, not one with none yet', () => {
  const film = setup([card('made', [file('1')], 's1'), card('empty', [], 's2')], { shots })
  expect(referenceChoices(film.bus.document)).toEqual([{ id: 'made', name: 'made' }])
})

it('leaves the notes and the script an older storyboard put on the canvas where they are, and stands no card on them', () => {
  const note = (id: string, x: number, y: number): NodeRecord => ({
    id,
    type: 'note',
    position: { x, y },
    params: { name: id, text: '景别：近景' },
  })
  const notes = [note('script', 60, 20), note('words', 60, 600), note('beside', 400, 100)]
  const film = setup([frame('board', 0, 0, 1000, 900), at(card('made', [file('1')], 's1'), 60, 100), ...notes], { shots })
  const boxes = cardRects(film.bus.document)
  const ids = add(film, missing('s2', 's3', 's4'))
  const { nodes } = film.bus.document
  expect(notes.map(({ id }) => nodes[id])).toEqual(notes)
  const added = ids.map((id) => pictureFootprint(nodeRect(nodes[id]!, readImage(nodes[id])!)))
  expect(added.some((box) => boxes.some((other) => intersects(box, other)))).toBe(false)
})

it('takes the card of a shot away with it but no note, and brings both back by one undo', () => {
  const words = { id: 'words', type: 'note', position: { x: 60, y: 600 }, params: { name: '镜头 1', text: '近景' } }
  const film = setup([card('made', [file('1')], 's1'), words], { shots })
  const before = film.bus.document
  expect(film.run('shot.delete', { shots: ['s1'] })).toMatchObject({ ok: true })
  expect([film.episode().story.shots.length, film.bus.document.nodes['made'], film.bus.document.nodes['words']]).toEqual([
    4,
    undefined,
    words,
  ])
  film.undo()
  expect(film.bus.document).toEqual(before)
})

/** The records of a second episode, of shot `t1`, beside the first. */
const second = (): NodeRecord[] => {
  const { film } = readFilm(setup([], { shots }).bus.document.nodes)
  const story = { ...film.episodes[0]!.story, shots: [shot('t1')] }
  const { put } = filmEdit(film, { ...film, episodes: [...film.episodes, { ...emptyEpisode('e2', '第 2 集'), story }] }, {}, 1)
  const added = put.filter(({ id }) => filmPlace(id)?.episode !== 'episode-1')
  return added.map(({ id, params }) => ({ id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }))
}

it.each<[string, NodeRecord[]]>([
  ['on its own', []],
  ['with a card of another episode', [...second(), at(card('t', [], 't1'), 914, 1040)]],
])('puts new cards in the storyboard’s frame beside a group of some of its cards, %s', (_, others) => {
  const grouped = [frame('board', 0, 0, 1400, 1500), frame('night', 10, 10, 430, 480), ...others]
  const film = setup([...grouped, at(card('one'), 66, 68), at(card('two', [], 's2'), 490, 68), at(card('three', [], 's3'), 914, 68)], {
    shots,
  })
  const ids = add(film, missing('s4', 's5'))
  expect(frames(film)).toHaveLength(2)
  expect(inside(film, 'board')).toEqual(expect.arrayContaining(ids))
  expect(inside(film, 'night')).toEqual(['one'])
  expect(apart(film)).toBe(true)
})

it.each<[string, NodeRecord[]]>([
  // The first episode's, full, and the second's beside it with room, in one round both that has room under them.
  [
    'of another episode, or one round both',
    [
      ...second(),
      frame('both', -100, -100, 1400, 2400),
      frame('own', 0, 0, 452, 500),
      frame('other', 460, 0, 800, 500),
      at(card('t', [], 't1'), 526, 68),
    ],
  ],
  [
    'round the same storyboard cards',
    [frame('both', -100, -100, 1400, 2400), frame('own', 0, 0, 452, 500), frame('other', 460, 0, 800, 500)],
  ],
  ['of something else that stands in its own', [frame('own', 0, 0, 1300, 500), frame('other', 460, 0, 800, 500)]],
])('puts a new card under everything, not into the frame %s, where its own is full and hemmed in', (_, around) => {
  const hems = [at(card('below', [], 'gone'), 40, 560), at(card('beside', [], 'gone'), 1340, 40)]
  const film = setup([...around, at(card('one'), 66, 68), ...hems], { shots })
  const lowest = Math.max(...around.flatMap(({ type, position, params }) => (type === FRAME ? position.y + Number(params['h']) : [])))
  const [added] = add(film, missing('s2'))
  expect(film.bus.document.nodes[added!]!.position.y).toBeGreaterThan(lowest)
  expect(inside(film, 'other')).not.toContain(added)
})

it('opens a collapsed frame that a card goes into', () => {
  const closed = { ...frame('board', 0, 0, 1000, 1000), params: { name: '夜航', w: 1000, h: 1000, collapsed: true } }
  const film = setup([closed, at(card('one'), 66, 68)], { shots })
  const [added] = add(film, missing('s2'))
  expect(inside(film, 'board')).toContain(added)
  expect(readFrame(film.bus.document.nodes['board'])).toMatchObject({ w: 1000, h: 1000, collapsed: false })
})
