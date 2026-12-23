import { builtinCommands, CommandBus, type Invocation } from '@picreation/core'
import { expect, it } from 'vitest'
import { APP_NODE_TYPES } from '../appManifest'
import { appCommands } from '../commands'
import { card, file, setup, shot } from '../fakeFilm'
import { NodeTypes } from '../nodeTypes'
import type { Session } from '../session'
import { emptyEpisode, filmEdit, filmPlace, readFilm, replaceEpisode, type Episode } from '../shared/film'
import { editCut } from '../shared/editCut'
import { emptyCut, type Cut } from '../shared/timeline'
import { peerMedia, snapshot, writeItem } from './document'

const project = '22222222-2222-4222-8222-222222222222'
const media = (n: string, name: string) => ({ asset: `${n.repeat(64)}.png`, kind: 'image' as const, name })
/** An episode whose script and cut say which it is. */
const episode = (id: string, name: string, n: string) => {
  const clip = {
    id: 'clip',
    name,
    source: media(n, name),
    inFrame: 0,
    frames: 24,
    speed: 1,
    fit: 'cover' as const,
    transitionFrames: 0,
    volume: 1,
  }
  return {
    ...emptyEpisode(id, name),
    story: { title: name, script: name, shots: [] },
    cuts: [{ ...emptyCut('cut-1', name), clips: [{ ...clip, transition: 'cut' as const }] }],
  }
}
const host = (bus: CommandBus) =>
  ({
    documentId: '11111111-1111-4111-8111-111111111111',
    project: { name: '潮汐来信' },
    bus,
    execute: (request: Invocation) => bus.execute({ ...request, actor: 'user:peer' }),
    written: () => Promise.resolve(),
  }) as unknown as Session
/** A film of two episodes on the real bus, with the records of `damaged` as its file held them. */
const session = (damaged: Record<string, Record<string, unknown>> = {}) => {
  const { film } = readFilm({})
  const episodes = [episode('episode-1', '海面', 'a'), episode('two', '灯塔', 'b')]
  const records = Object.fromEntries(filmEdit(film, { ...film, episodes }, {}, 1).put.map(({ id, params }) => [id, params]))
  const nodes = Object.fromEntries(
    Object.entries({ ...records, ...damaged }).map(([id, params]) => [
      id,
      { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params },
    ]),
  )
  const types = new NodeTypes(APP_NODE_TYPES)
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
    newId: () => 'unused',
    document: { nodes, edges: {} },
    onListenerError: (error) => {
      throw error
    },
    check: (changes, document) => types.check(changes, document),
  })
  return host(bus)
}

it.each([
  ['the first', { cuts: {} }, 'episode-1', '海面', 'a'],
  ['the one opened there', { episode: 'two', cuts: {} }, 'two', '灯塔', 'b'],
])('shows of a series the episode open at the owner’s page, %s, and only named media', (_, opened, id, name, n) => {
  const value = snapshot(session(), project, opened)
  expect(value).toMatchObject({ episode: name, media: [media(n, name)] })
  expect(value.items.map((item) => [item.key, item.name])).toEqual([
    [`story:${id}`, name],
    [`cut:${id}/cut-1`, name],
  ])
  expect(JSON.stringify(value)).not.toContain('recipe')
  expect(peerMedia(session(), opened)).toEqual([media(n, name)])
})

it.each<[string, string, Partial<Episode>]>([
  ['script', '起风了。', { story: { title: '灯塔', script: '起风了。', shots: [] } }],
  ['cut', JSON.stringify(emptyCut('cut-1', '粗剪')), { cuts: [emptyCut('cut-1', '粗剪')] }],
])('writes a member’s %s into the episode they were shown, and nothing else', async (kind, value, change) => {
  const at = session()
  const { film } = readFilm(at.bus.document.nodes)
  const opened = { episode: 'two', cuts: {} }
  const item = snapshot(at, project, opened).items.find((item) => item.kind === kind)!
  await writeItem(at, 'bob', item, value, opened)
  expect(readFilm(at.bus.document.nodes).film).toEqual(replaceEpisode(film, { ...film.episodes[1]!, ...change }))
})

it('shows a peer what the shots play in a cut nobody has edited, and stores only their trim of it', async () => {
  const film = setup([card('picture', [file('1')])], { shots: [shot('s1'), shot('s2')] })
  const at = host(film.bus)
  const item = snapshot(at, project, { cuts: {} }).items.find((item) => item.kind === 'cut')!
  const shown = JSON.parse(item.value) as Cut
  expect(shown.clips).toMatchObject([{ id: 's1', source: { asset: file('1') }, frames: 72 }, { id: 's2' }])
  const trimmed = editCut(shown, { type: 'rippleTrim', clip: 's1', frames: 24 })
  await writeItem(at, 'bob', item, JSON.stringify(trimmed), { cuts: {} })
  expect(film.episode().cuts[0]!.clips[0]).toEqual({
    ...{ id: 's1', shotId: 's1', frames: 24, speed: 1, volume: 1 },
    ...{ fit: 'cover', transition: 'cut', transitionFrames: 0 },
  })
})

it.each<[string, string, Record<string, unknown>, string, string]>([
  ['script', 'story/episode-1', { script: 7 }, '「海面」的剧本', '起风了。'],
  ['cut', 'cut/episode-1/cut-1', { name: '粗剪' }, '剪辑「粗剪」', JSON.stringify(emptyCut('cut-1', '预告片'))],
])('shows a %s it cannot read as closed, not as empty, and writes nothing over it', async (kind, id, params, name, value) => {
  const at = session({ [id]: params })
  const item = snapshot(at, project, { cuts: {} }).items.find((item) => item.kind === kind)!
  expect(item).toMatchObject({ name, value: '', closed: true })
  await expect(writeItem(at, 'bob', item, value, { cuts: {} })).rejects.toThrow(`无法读取${name}`)
  expect(at.bus.document.nodes[id]?.params).toEqual(params)
})
