/** For tests: a film whose shots have cards on the canvas, on the real bus with the app's commands. */
import { builtinCommands, CommandBus, type EdgeRecord, type NodeRecord } from '@picreation/core'
import { expect } from 'vitest'
import { APP_NODE_TYPES } from './appManifest'
import { appCommands } from './commands'
import { NodeTypes } from './nodeTypes'
import { filmId, readFilm, replaceEpisode, type Episode } from './shared/film'
import { followCut, storedCut } from './shared/followCut'
import { defaultRecipe, IMAGE, NOTHING_OFFERED, OUT, type Result } from './shared/image'
import { filmChange } from './shared/reviews'
import { shotShows } from './shared/shots'
import type { StoryShot } from './shared/story'
import type { Cut } from './shared/timeline'
import { keepWordsOnUndo } from './shotCommands'

const types = new NodeTypes(APP_NODE_TYPES)
export const recipe = defaultRecipe(
  { model: 'moss', tier: 'high', width: 1024, height: 1024, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
)

export const file = (digit: string, ext = 'png') => `${digit.repeat(64)}.${ext}`
/** What a run made, by the kind of its file. */
export function result(asset: string): Result {
  if (asset.endsWith('.png')) return { asset, width: 1920, height: 1080 }
  if (asset.endsWith('.wav')) return { kind: 'audio', asset, width: 512, height: 128, duration: 2 }
  return { kind: 'video', asset, width: 1280, height: 720, duration: 5, poster: file('f') }
}
/** A card of shot `shotId` that shows the last of `files`. */
export const card = (id: string, files: string[] = [], shotId = 's1'): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, shotId, recipe, results: files.map(result), current: Math.max(0, files.length - 1), size: 256 },
})
export const starts = (from: string, to: string): EdgeRecord => ({
  id: `${from}-${to}`,
  from: { node: from, port: OUT },
  to: { node: to, port: 'first' },
})
export const shot = (id: string, words: Partial<StoryShot> = {}): StoryShot => {
  const empty = { number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '' }
  return { id, action: '', ...empty, imageIds: [], ...words }
}

export const setting = (id: string, name: string, kind: string, notes = ''): NodeRecord => {
  const revision = { id: 'v1', created: 1, notes, avoid: '', references: [], variant: '' }
  const params = { name, kind, current: 'v1', revisions: [revision], created: 1 }
  return { id: filmId('entity', id), type: 'entity', position: { x: 0, y: 0 }, params }
}

/** A film of `shots` with `nodes` on its canvas, open to people who each have an account. */
export function setup(
  nodes: NodeRecord[],
  { edges = [], shots = [shot('s1'), shot('s2')] }: { edges?: EdgeRecord[]; shots?: StoryShot[] } = {},
) {
  const story: NodeRecord = {
    id: filmId('story', 'episode-1'),
    type: 'story',
    position: { x: 0, y: 0 },
    params: { title: '', script: '', shots },
  }
  const table = <T extends { id: string }>(items: T[]) => Object.fromEntries(items.map((item) => [item.id, item]))
  let made = 0
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
    newId: () => `new-${++made}`,
    document: { nodes: table([story, ...nodes]), edges: table(edges) },
    onListenerError: (error) => {
      throw error
    },
    check: (changes, document) => types.check(changes, document),
    basis: (node) => types.basis(node),
    restate: (node) => types.restate(node),
    shown: (node, document) => types.shown(node, document),
  })
  keepWordsOnUndo(bus)
  const run = (command: string, args: unknown, account = 'a') => bus.execute({ command, args, actor: `user:${account}`, account })
  /** The first episode, each record of the document being one its type accepts. */
  const episode = () => {
    expect(Object.values(bus.document.nodes).flatMap((node) => types.validate(node) ?? [])).toEqual([])
    return readFilm(bus.document.nodes).film.episodes[0]!
  }
  const edit = (change: Partial<Episode>, account = 'a') => {
    const { film } = readFilm(bus.document.nodes)
    return run('film.save', filmChange(bus.document, film, replaceEpisode(film, { ...episode(), ...change }), NOTHING_OFFERED, 1), account)
  }
  const undo = (account = 'a') => bus.undoByAccount(account, { actor: `user:${account}` })
  const redo = (account = 'a') => bus.redoByAccount(account, { actor: `user:${account}` })
  const shows = (id = 's1') => shotShows(bus.document, id)
  /** A cut of the episode as it is seen, and one with what `change` makes of it, stored as the page of `account` does. */
  const cut = (at = 0) => followCut(bus.document, episode(), episode().cuts[at]!, NOTHING_OFFERED)
  const editCut = (change: (cut: Cut) => Cut, account = 'a', at = 0) =>
    edit({ cuts: episode().cuts.map((stored, i) => (i === at ? storedCut(change(cut(at))) : stored)) }, account)
  return { bus, run, edit, undo, redo, episode, shows, cut, editCut }
}
