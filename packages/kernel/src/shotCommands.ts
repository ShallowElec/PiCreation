/**
 * What is done to a shot of a film as a whole, whose words, cards on the canvas and clips are records of their own: each
 * is one command, so all of it goes through or none, and one undo takes it back.
 */
import { CommandError, defineCommand, type CommandBus, type ProjectDocument, type Transaction } from '@picreation/core'
import { z } from 'zod'
import { filmName, filmPlace, readFilm, replaceEpisode, type Episode, type FilmEdit } from './shared/film'
import { cutWithout } from './shared/followCut'
import { NOTHING_OFFERED, readImage } from './shared/image'
import { filmChange } from './shared/reviews'
import { cutsWithout, withNextJoined, withShotLength, withShotMoved } from './shared/shotEdits'
import { shotAt, shotPlaces, type ShotPlace } from './shared/shotPlaces'
import { allCardsOf, joinsFollowed, keptWords, shotVersions } from './shared/shots'
import { storySchema, type StoryShot } from './shared/story'

/**
 * Stores and removes the records of a film an edit changed (`shared/film.ts` `filmEdit`). The cards of a shot that leaves
 * the storyboards with it keep its last words, as the document has them and not as whoever took it out last read them.
 */
export function storeFilm(tx: Transaction, { put, remove }: FilmEdit): void {
  const before = tx.document
  const { nodes } = before
  const { unreadable } = readFilm(nodes)
  for (const { id, params } of put) {
    // Whoever sent this was shown none of what is stored there, and would lose it without knowing.
    if (unreadable.includes(id)) throw new CommandError(`无法读取${filmName(nodes, id)}`)
    tx.put('nodes', { ...(nodes[id] ?? { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }), params })
  }
  for (const id of remove) tx.remove('nodes', id)
  for (const node of joinsFollowed(tx.document, Date.now())) tx.put('nodes', node)
  for (const card of keptWords(tx.document, () => before)) tx.put('nodes', card)
}

/** Stores what `change` makes of `episode`, as `doc` showed it. */
function editEpisode(tx: Transaction, episode: Episode, change: Partial<Episode>, doc = tx.document): void {
  const { film } = readFilm(doc.nodes)
  const edit = filmChange(doc, film, replaceEpisode(film, { ...episode, ...change }), NOTHING_OFFERED, Date.now())
  storeFilm(tx, edit)
}

/** The shot `id`, or a refusal when no storyboard has it. */
function shotIn(tx: Transaction, id: string): ShotPlace {
  const place = shotAt(tx.document.nodes, id)
  if (!place) throw new CommandError('找不到这个镜头')
  return place
}

/** The records of an episode's shots with `card` as the one that shows shot `shot`. */
const shownBy = (shots: Episode['shots'], shot: string, card: string): Episode['shots'] =>
  shots.some(({ id }) => id === shot)
    ? shots.map((record) => (record.id === shot ? { ...record, card } : record))
    : [...shots, { id: shot, references: [], card }]

/** Has the shot of `card` shown by it from now on. */
export function takeOver(tx: Transaction, card: string): void {
  const { episode, shot } = shotIn(tx, readImage(tx.node(card))?.shotId ?? '')
  editEpisode(tx, episode, { shots: shownBy(episode.shots, shot.id, card) })
}

/** Uses a version of a shot: its card shows that result, and the shot shows that card. */
const useVersion = defineCommand({
  id: 'shot.use',
  title: '选用版本',
  effect: 'edit',
  about: { at: 'film', risks: [] },
  args: z.strictObject({ shot: z.string(), card: z.string(), asset: z.string() }),
  run(tx, { shot, card, asset }) {
    const { episode } = shotIn(tx, shot)
    const versions = shotVersions(tx.document, shot).filter((version) => version.card === card)
    const current = versions.findIndex(({ result }) => result.asset === asset)
    if (current < 0) throw new CommandError('找不到这个版本')
    const node = tx.node(card)
    tx.put('nodes', { ...node, params: { ...node.params, current } })
    editEpisode(tx, episode, { shots: shownBy(episode.shots, shot, card) })
  },
})

/** Puts shot `shot` after the shot `after`, or first. */
const moveInOrder = defineCommand({
  id: 'shot.move',
  title: '移动镜头',
  effect: 'edit',
  about: { at: 'film', risks: [] },
  args: z.strictObject({ shot: z.string(), after: z.string().nullable() }),
  run(tx, { shot: id, after }) {
    const { episode } = shotIn(tx, id)
    editEpisode(tx, episode, withShotMoved(tx.document, episode, id, after))
  },
})

/** Makes a shot so many seconds long, or, with none, as long as its video or its words. In an edited cut its clip is trimmed to it. */
const setLength = defineCommand({
  id: 'shot.setLength',
  title: '修改时长',
  effect: 'edit',
  about: { at: 'film', risks: [] },
  args: z.strictObject({ shot: z.string(), seconds: z.number().min(0.01).nullable() }),
  run(tx, { shot: id, seconds }) {
    const { episode } = shotIn(tx, id)
    editEpisode(tx, episode, withShotLength(tx.document, episode, id, seconds))
  },
})

/**
 * Has the storyboard of `episode` hold `shots` and no other. What leaves it goes everywhere: its cards with their lines, its
 * clips in every cut, and what is said in it.
 */
function setShots(tx: Transaction, episode: Episode, shots: StoryShot[]): void {
  const doc = tx.document
  const { nodes, edges } = doc
  const kept = new Set(shots.map(({ id }) => id))
  const out = episode.story.shots.filter(({ id }) => !kept.has(id))
  const gone = new Set(out.map(({ id }) => id))
  const cuts = cutsWithout(doc, episode, gone, (cut) => cutWithout(doc, cut, out))
  const ids = new Set(allCardsOf(nodes, gone).map(({ id }) => id))
  for (const { id, from, to } of Object.values(edges)) if (ids.has(from.node) || ids.has(to.node)) tx.remove('edges', id)
  for (const id of ids) tx.remove('nodes', id)
  const records = episode.shots.filter(({ id }) => !gone.has(id))
  editEpisode(tx, episode, { story: { ...episode.story, shots }, shots: records, cuts }, doc)
}

const deleteShots = defineCommand({
  id: 'shot.delete',
  title: '删除镜头',
  effect: 'destructive',
  about: { at: 'film', risks: [] },
  args: z.strictObject({ shots: z.array(z.string()).min(1) }),
  run(tx, { shots }) {
    const episodes = new Set(shots.map((shot) => shotIn(tx, shot).episode))
    for (const episode of episodes) {
      const left = episode.story.shots.filter(({ id }) => !shots.includes(id))
      setShots(tx, episode, left)
    }
  },
})

/** Has an episode's storyboard hold `shots` instead of what it has, as when a shot table is read into it. */
const replaceShots = defineCommand({
  id: 'shot.replace',
  title: '替换分镜',
  effect: 'destructive',
  about: { at: 'film', risks: [], note: '用一份新的分镜换掉现有的镜头' },
  args: z.strictObject({ episode: z.string(), shots: storySchema.shape.shots }),
  run(tx, { episode: id, shots }) {
    const episode = readFilm(tx.document.nodes).film.episodes.find((other) => other.id === id)
    if (!episode) throw new CommandError('找不到这一集')
    setShots(tx, episode, shots)
  },
})

/** Joins the shot after `shot` to it, with its cards, their lines, what it is bound to and what is heard over it. */
const joinNext = defineCommand({
  id: 'shot.join',
  title: '合并镜头',
  effect: 'edit',
  about: { at: 'film', risks: [] },
  args: z.strictObject({ shot: z.string() }),
  run(tx, { shot }) {
    editEpisode(tx, withNextJoined(tx.document, shotIn(tx, shot).episode, shot).episode, {})
  },
})

/** Stores the cards an undo has parted from their shots or brought back to them, as `joinsFollowed` and `keptWords` have them. */
const keepWords = defineCommand({
  id: 'shot.keepWords',
  title: '保留分镜文字',
  effect: 'edit',
  about: { plumbing: 'A write of the app’s own, which puts the cards of a shot right after an undo' },
  args: z.strictObject({ nodes: z.array(z.strictObject({ id: z.string(), params: z.record(z.string(), z.json()) })) }),
  run(tx, { nodes }) {
    for (const { id, params } of nodes) tx.put('nodes', { ...tx.node(id), params })
  },
})

/**
 * Has the cards of a shot be where that is, and keep its last words or follow it again, after an undo or redo on `bus` too:
 * that puts back the records of one step, and somebody else may have made a card of the shot since, joined it or taken it
 * out. It is a write of the app's own, so the undo stays what it was and its redo what it would be.
 */
export function keepWordsOnUndo(bus: CommandBus): void {
  let before = bus.document
  /** For each shot that has left the storyboards, the document that had it last: a card may come back long after. */
  const last = new Map<string, ProjectDocument>()
  bus.subscribe(({ command, changes }) => {
    const [was, now] = [before, bus.document]
    before = now
    if (changes.some(({ id }) => filmPlace(id)?.type === 'story'))
      for (const shot of shotPlaces(was.nodes).keys()) if (!shotAt(now.nodes, shot)) last.set(shot, was)
    if (command !== 'undo' && command !== 'redo') return
    // Only a card it parted from the shot or brought back: any other may be without words as somebody emptied it since.
    const parted = (shot: string, card: string) => !was.nodes[card] || shotAt(was.nodes, shot) !== undefined
    const followed = joinsFollowed(now, Date.now())
    const doc = followed.length ? { ...now, nodes: { ...now.nodes, ...Object.fromEntries(followed.map((node) => [node.id, node])) } } : now
    const kept = keptWords(doc, (shot, card) => (parted(shot, card) ? last.get(shot) : undefined))
    const nodes = [...followed, ...kept].map(({ id, params }) => ({ id, params }))
    if (!nodes.length) return
    const outcome = bus.execute({ command: keepWords.id, args: { nodes }, actor: 'system' })
    if (!outcome.ok) throw new Error(outcome.message)
  })
}

export const shotCommands = [useVersion, moveInOrder, setLength, deleteShots, replaceShots, joinNext, keepWords]

/** The cards of `doc` that go with the shots which `command` takes out of the storyboard; none of any other command. */
export function cardsTakenOut(doc: ProjectDocument, command: string, args: unknown): string[] {
  const deleted = command === deleteShots.id ? deleteShots.args.safeParse(args).data : undefined
  const replaced = command === replaceShots.id ? replaceShots.args.safeParse(args).data : undefined
  const had = readFilm(doc.nodes).film.episodes.find(({ id }) => id === replaced?.episode)?.story.shots ?? []
  const out = had.map(({ id }) => id).filter((id) => !replaced!.shots.some((shot) => shot.id === id))
  return allCardsOf(doc.nodes, new Set(deleted?.shots ?? out)).map(({ id }) => id)
}
