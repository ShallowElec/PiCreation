import type { NodeRecord } from '@picreation/core'
import type { RunState, Session } from '@picreation/kernel/shared/api'
import { filmEdit, filmPlace, readFilm, replaceEpisode } from '@picreation/kernel/shared/film'
import { defaultRecipe, IMAGE, runRecipe } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { storyOf } from './fakeStory'
import { ShotState } from './ShotState'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const none = { models: [], backends: [], runsOn: {} }
const recipe = defaultRecipe({ model: '', tier: '', width: 1344, height: 768, count: 1 }, none, '')
const card = (id: string, results: object[] = []): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, shotId: 's1', recipe, results, current: 0, size: 320 },
})
/** The nodes of a film whose shot `s1` says `says` and is to be shown by card `v`, with `cards` on the canvas. */
function nodesOf(says: string, cards: NodeRecord[]): Record<string, NodeRecord> {
  const { film } = readFilm(storyOf('s1', says))
  const episode = { ...film.episodes[0]!, shots: [{ id: 's1', references: [], card: 'v' }] }
  const { put } = filmEdit(film, replaceEpisode(film, episode), {}, 1)
  const records = put.map(({ id, params }) => ({ id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }))
  return { ...storyOf('s1', says), ...Object.fromEntries([...records, ...cards].map((node) => [node.id, node])) }
}
/** What `p` was made with, when its shot said 船靠岸. */
const made = {
  recipe: runRecipe({ nodes: nodesOf('船靠岸', [card('p')]), edges: {} }, 'p', recipe),
  ...{ followed: '船靠岸', seed: 1, at: 1, inputs: [] },
}
const result = { asset: `${'a'.repeat(64)}.png`, width: 1344, height: 768, made }
/** The picture `p` that shows the shot, a video `v` that is to take its place, and one more version, `w`. */
const film = [card('p', [result]), card('v'), card('w')]
const voice = { ...card('voice'), params: { ...card('voice').params, recipe: { ...recipe, output: 'audio' as const } } }
const generate = { kind: 'generate' } as const

it.each<[string, { cards?: NodeRecord[]; says?: string; lacks?: string; runs?: RunState[] }, string, string?]>([
  ['yet to be made', { cards: [card('p')] }, '未生成'],
  ['made and up to date', {}, '3s'],
  ['without a card', { cards: [] }, '3s'],
  ['made of words it no longer says', { says: '船离岸' }, '已改动', '提示词或参数已更改'],
  ['with a card in the queue', { runs: [{ node: 'w', state: 'queued', ...generate }] }, '排队中'],
  [
    'with one under way and one in the queue',
    {
      runs: [
        { node: 'w', state: 'queued', ...generate },
        { node: 'v', state: 'running', progress: 0.42, ...generate },
      ],
    },
    '生成中 42%',
  ],
  ['whose next video failed', { runs: [{ node: 'v', state: 'failed', message: '显存不足', ...generate }] }, '失败', '显存不足'],
  ['with a failure on a version it does not show', { runs: [{ node: 'w', state: 'failed', message: '显存不足', ...generate }] }, '3s'],
  [
    'whose voice failed',
    { cards: [...film, voice], runs: [{ node: 'voice', state: 'failed', message: '网络中断', ...generate }] },
    '失败',
    '网络中断',
  ],
  ['that lacks a reference, with nothing under way,', { says: '船离岸', lacks: '缺参考图' }, '缺参考图'],
  [
    'that lacks a reference, with a card in the queue,',
    { lacks: '缺参考图', runs: [{ node: 'w', state: 'queued', ...generate }] },
    '排队中',
  ],
  [
    'held since the app was closed',
    { runs: [{ node: 'v', state: 'queued', paused: true, ...generate }] },
    '已暂停',
    '上次关闭时还在排队，继续后才会生成',
  ],
])('a shot %s says so as its card does', (_, { cards = film, says = '船靠岸', lacks, runs = [] }, words, why) => {
  const session = { document: { nodes: nodesOf(says, cards), edges: {} }, rev: 0, runs, backend: none }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const shown = mount(<ShotState store={store} shot="s1" className="state" rest="3s" lacks={lacks} />)
  expect([shown.text(), shown.tagged('span')[0]?.['data-tip']]).toEqual([words, why])
})
