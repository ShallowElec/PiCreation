import type { Change, NodeRecord } from '@picreation/core'
import { expect, it } from 'vitest'
import { atMost, briefly, changesOf, TurnName, turnWords } from './activityChanges'
import { recipe } from './fakeFilm'
import { IMAGE } from './shared/image'

/** What an entry keeps of a card's text that was `was` and is `is`. */
function kept(was: string, is: string) {
  const card = (text: string): NodeRecord => ({ id: 't', type: 'text', position: { x: 0, y: 0 }, params: { text } })
  const document = { nodes: { t: card(is) }, edges: {} }
  const [change] = changesOf([{ table: 'nodes', id: 't', before: card(was), after: card(is) }], document, (text) => text).changes ?? []
  return [change?.before, change?.after]
}

it('keeps both sides of a changed prompt whole', () => {
  const [was, is] = ['白天', '夜景'].map((word) => `${'海'.repeat(200)}${word}${'浪'.repeat(200)}`) as [string, string]
  expect(kept(was, is)).toEqual([{ text: was }, { text: is }])
})

it('keeps of a text too long for that what differs, wherever in it that is', () => {
  const [was, is] = ['白天', '夜景'].map((word) => `${'海'.repeat(9000)}${word}${'浪'.repeat(9000)}`) as [string, string]
  const part = (word: string) => ({ text: `…${'海'.repeat(100)}${word}${'浪'.repeat(1898)}…`, length: 18_002 })
  expect(kept(was, is)).toEqual([part('白天'), part('夜景')])
})

it('cuts what is kept of a text down to where it differs for whoever is given many, with the length it had', () => {
  const [was, is] = ['白天', '夜景'].map((word) => `${'海'.repeat(1000)}${word}${'浪'.repeat(900)}`) as [string, string]
  const [before, after] = kept(was, is)
  const other = { field: 'picture', after: { asset: 'x' } }
  const part = (word: string) => ({ text: `…${'海'.repeat(100)}${word}${'浪'.repeat(58)}…`, length: 1902 })
  expect(briefly({ changes: [{ field: 'text', before: before!, after: after! }, other] })).toEqual({
    changes: [{ field: 'text', before: part('白天'), after: part('夜景') }, other],
  })
})

it('leaves moves out of an entry before any other change', () => {
  const moves = Array.from({ length: 60 }, (_, i) => ({ node: `n${i}`, field: 'position' }))
  const words = Array.from({ length: 5 }, (_, i) => ({ node: `n${i}`, field: 'text' }))
  const { changes = [], more } = atMost([...moves, ...words])
  expect([changes.length, changes.slice(-5), more]).toEqual([40, words, 25])
})

const node = (id: string, params: object = {}, type = 'note') => ({ id, type, position: { x: 0, y: 0 }, params: { name: id, ...params } })
const picture = (id: string, params: object = {}) =>
  node(id, { recipe: null, results: [], current: 0, size: 260, steps: [], outputs: {}, ...params }, IMAGE)
const makes = (id: string, output: string) => picture(id, { recipe: { ...recipe, output } })
type Node = ReturnType<typeof node>
const change = (before: Node | undefined, after: Node | undefined): Change =>
  ({ table: 'nodes', id: (after ?? before)!.id, before, after }) as Change
const edit = (id: string) => change(node(id), node(id, { text: '改' }))

it.each<[string, Change[], string | undefined]>([
  ['pictures, the most first', [edit('a'), ...['b', 'c'].map((id) => change(undefined, picture(id)))], '加了 2 张图，改了 1 处'],
  ['cards that are not all pictures', [change(undefined, picture('a')), change(undefined, node('b'))], '加了 2 张卡片'],
  [
    'two kinds of three',
    [edit('a'), edit('b'), change(node('c'), undefined), change(node('d'), undefined), change(undefined, picture('e'))],
    '删了 2 张卡片，改了 2 处',
  ],
  [
    'a picture card made, then set to make a video',
    [change(undefined, makes('a', 'image')), change(makes('a', 'image'), makes('a', 'video'))],
    '加了 1 张卡片',
  ],
  ['a card made, then written', [change(undefined, node('a')), edit('a')], '加了 1 张卡片'],
  ['a card made and deleted again', [change(undefined, node('a')), change(node('a'), undefined)], undefined],
  ['the first edit of a film’s record', [change(undefined, node('story/episode-1', {}, 'story'))], '改了 1 处'],
])('names a turn after %s', (_, changes, words) => {
  const nodes = Object.fromEntries(changes.flatMap(({ id, after }) => (after ? [[id, after]] : [])))
  expect(turnWords(changes, { nodes, edges: {} } as never)).toBe(words)
})

it('names the edits still standing when history replaces one write without changing their count', () => {
  const name = new TurnName()
  name.label = '小派：修改'
  const first = edit('a')
  const doc = { nodes: {}, edges: {} }
  expect(name.of([first, edit('b')], doc)).toBe('小派：改了 2 处')
  expect(name.of([first, change(undefined, picture('b'))], doc)).toBe('小派：加了 1 张图，改了 1 处')
})

it.each([
  ['pictures', ['png', 'png'], '重画了 2 张图'],
  ['a picture and a video', ['png', 'mp4'], '重新生成了 2 项'],
  ['sounds, which have no still,', ['wav', 'wav'], '重新生成了 2 项'],
])('names a turn that drew %s anew', (_, kinds, words) => {
  const shows = (id: string, file: string, kind: string) => {
    const still = { asset: `${file.repeat(64)}.png`, width: 16, height: 16 }
    const video = { ...still, asset: `${file.repeat(64)}.mp4`, kind: 'video', poster: still.asset }
    const sound = { ...still, asset: `${file.repeat(64)}.wav`, kind: 'audio' }
    return picture(id, { results: [{ png: still, mp4: video, wav: sound }[kind]] })
  }
  const changes = kinds.map((kind, i) => change(shows(`n${i}`, 'a', kind), shows(`n${i}`, 'b', kind)))
  const nodes = Object.fromEntries(changes.map(({ id, after }) => [id, after]))
  expect(turnWords(changes, { nodes, edges: {} } as never, new Set(Object.keys(nodes)))).toBe(words)
})
