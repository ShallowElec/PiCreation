/**
 * What is done to a shot of a film as a whole, whose words, cards on the canvas and clips are records of their own: each
 * is one command, so all of it goes through or none, and one undo takes it back.
 */
import { CommandError, defineCommand, type CommandBus, type ProjectDocument, type Transaction } from '@picreation/core'
import { z } from 'zod'
import { changedLock, lockText, withFrames, withoutShots, type Said } from './shared/editCut'
import { filmEdit, filmName, filmPlace, readFilm, replaceEpisode, type Episode, type FilmEdit } from './shared/film'
import { clipsInCut, followCut, framesOf, moveShot, storedCut, unedited } from './shared/followCut'
import { kindOf, NOTHING_OFFERED, readImage } from './shared/image'
import { canMergeShots, mergeShots } from './shared/joinShots'
import { lengthText, linesOf, withLength } from './shared/shotLength'
import { shotAt, shotPlaces, type ShotPlace } from './shared/shotPlaces'
import { allCardsOf, cardsOf, keptWords, shotShows, shotVersions } from './shared/shots'
import { storySchema, type StoryShot } from './shared/story'
import type { Cut, StoredCut } from './shared/timeline'

/** The latest time a card of `document` came to its shot. The next one's is later, though the clock may have been set back. */
export const latestSince = (document: ProjectDocument): number =>
  Object.values(document.nodes).reduce((latest, { params }) => Math.max(latest, Number(params['shotSince'] ?? 0)), 0)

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
  for (const card of keptWords(tx.document, () => before)) tx.put('nodes', card)
}

/** Stores what `change` makes of `episode`. */
function editEpisode(tx: Transaction, episode: Episode, change: Partial<Episode>): void {
  const { nodes } = tx.document
  const { film } = readFilm(nodes)
  storeFilm(tx, filmEdit(film, replaceEpisode(film, { ...episode, ...change }), nodes, Date.now()))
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

/** `stored`, a cut of `episode`, after `change`: refused, with the cut's name, when that touches a track somebody has locked. */
function changedCut(doc: ProjectDocument, episode: Episode, stored: StoredCut, change: (cut: Cut) => Cut): StoredCut {
  const cut = followCut(doc, episode, stored, NOTHING_OFFERED)
  const next = change(cut)
  if (next === cut) return stored
  const locked = changedLock(cut, next)
  if (locked) throw new CommandError(`剪辑「${cut.name}」的${lockText(locked)}`)
  return storedCut(next)
}

/** The cuts of `episode` without its shots `gone` and what is `said` in them. One nobody has edited is without them by itself. */
const cutsWithout = (doc: ProjectDocument, episode: Episode, gone: ReadonlySet<string>, said: Said): StoredCut[] =>
  episode.cuts.map((stored) => {
    if (unedited(stored)) return stored
    const { board, ...cut } = changedCut(doc, episode, stored, (cut) => withoutShots(cut, gone, said))
    return { ...cut, ...(board && { board: board.filter(({ id }) => !gone.has(id)) }) }
  })

/** Puts shot `shot` after the shot `after`, or first. */
const moveInOrder = defineCommand({
  id: 'shot.move',
  title: '移动镜头',
  effect: 'edit',
  args: z.strictObject({ shot: z.string(), after: z.string().nullable() }),
  run(tx, { shot: id, after }) {
    const { episode, shot } = shotIn(tx, id)
    const { story } = episode
    const others = story.shots.filter((other) => other.id !== id)
    const before = others.findIndex((other) => other.id === after)
    if (after !== null && before < 0) throw new CommandError('找不到这个镜头')
    const shots = others.toSpliced(before + 1, 0, shot)
    const [was, order] = [story.shots, shots].map((list) => list.map((other) => other.id)) as [string[], string[]]
    const [first, ...more] = episode.cuts as [StoredCut, ...StoredCut[]]
    const cut = followCut(tx.document, episode, first, NOTHING_OFFERED)
    const moved = unedited(first) ? cut : moveShot(cut, id, was, order)
    // Of a cut with a locked track the order is settled, whatever becomes of the storyboard's.
    const moves = moved !== cut && !changedLock(cut, moved)
    editEpisode(tx, episode, { story: { ...story, shots }, cuts: [moves ? storedCut(moved) : first, ...more] })
  },
})

/** Makes a shot so many seconds long, or, with none, as long as its video or its words. In an edited cut its clip is trimmed to it. */
const setLength = defineCommand({
  id: 'shot.setLength',
  title: '修改时长',
  effect: 'edit',
  args: z.strictObject({ shot: z.string(), seconds: z.number().min(0.01).nullable() }),
  run(tx, { shot: id, seconds }) {
    const { episode } = shotIn(tx, id)
    const { story } = episode
    const [clip, ...more] = clipsInCut(tx.document, id) ?? []
    if (more.length) throw new CommandError(`这个镜头在剪辑中有 ${more.length + 1} 个片段，请在剪辑中调整时长`)
    const text = seconds === null ? '' : lengthText(seconds)
    editEpisode(tx, episode, { story: { ...story, shots: story.shots.map((shot) => (shot.id === id ? withLength(shot, text) : shot)) } })
    if (!clip) return
    const { episode: saved, shot } = shotIn(tx, id)
    const [first, ...others] = saved.cuts as [StoredCut, ...StoredCut[]]
    const frames = framesOf(tx.document, shot, NOTHING_OFFERED, first.fps)
    const cut = changedCut(tx.document, saved, first, (cut) => withFrames(cut, clip.id, frames))
    editEpisode(tx, saved, { cuts: [cut, ...others] })
  },
})

/**
 * Has the storyboard of `episode` hold `shots` and no other. What leaves it goes everywhere: its cards with their lines, its
 * clips in every cut, and what is said in it.
 */
function setShots(tx: Transaction, episode: Episode, shots: StoryShot[]): void {
  const { nodes, edges } = tx.document
  const kept = new Set(shots.map(({ id }) => id))
  const out = episode.story.shots.filter(({ id }) => !kept.has(id))
  const gone = new Set(out.map(({ id }) => id))
  const cards = allCardsOf(nodes, gone)
  const made = cards.flatMap((card) => readImage(card)?.results ?? [])
  const said = {
    voices: new Set(made.flatMap((result) => (kindOf(result) === 'audio' ? result.asset : []))),
    words: new Set(out.flatMap(({ sound }) => linesOf(sound).map(({ words }) => words))),
  }
  const cuts = cutsWithout(tx.document, episode, gone, said)
  const ids = new Set(cards.map(({ id }) => id))
  for (const { id, from, to } of Object.values(edges)) if (ids.has(from.node) || ids.has(to.node)) tx.remove('edges', id)
  for (const id of ids) tx.remove('nodes', id)
  editEpisode(tx, episode, { story: { ...episode.story, shots }, shots: episode.shots.filter(({ id }) => !gone.has(id)), cuts })
}

const deleteShots = defineCommand({
  id: 'shot.delete',
  title: '删除镜头',
  effect: 'destructive',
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
  args: z.strictObject({ episode: z.string(), shots: storySchema.shape.shots }),
  run(tx, { episode: id, shots }) {
    const episode = readFilm(tx.document.nodes).film.episodes.find((other) => other.id === id)
    if (!episode) throw new CommandError('找不到这一集')
    setShots(tx, episode, shots)
  },
})

/**
 * Joins the shot after `shot` to it, with its cards, their lines and what it is bound to. The film goes on showing what
 * `shot` showed, and has no clip of the other any more.
 */
const joinNext = defineCommand({
  id: 'shot.join',
  title: '合并镜头',
  effect: 'edit',
  args: z.strictObject({ shot: z.string() }),
  run(tx, { shot }) {
    const { episode, shot: first, card: named } = shotIn(tx, shot)
    const { story } = episode
    const next = story.shots[story.shots.indexOf(first) + 1]
    if (!next) throw new CommandError('没有下一镜可合并')
    const check = canMergeShots(first, next)
    if (!check.ok) throw new CommandError(check.reason)
    const doc = tx.document
    const { card: nextNamed } = shotIn(tx, next.id)
    const shows = (id: string, card: string | undefined) =>
      cardsOf(doc.nodes, id).some((one) => one.id === card) ? card : shotShows(doc, id)?.card
    const cuts = cutsWithout(doc, episode, new Set([next.id]), { voices: new Set(), words: new Set() })
    const seen = cardsOf(doc.nodes, next.id).map(({ id }) => id)
    const cards = allCardsOf(doc.nodes, new Set([next.id])).toSorted((a, b) => seen.indexOf(a.id) - seen.indexOf(b.id))
    let since = latestSince(doc)
    for (const node of cards) {
      since = Math.max(since + 1, Date.now())
      tx.put('nodes', { ...node, params: { ...node.params, shotId: first.id, shotSince: since } })
    }
    // The card that shows the first shot, or is to, is named: by themselves both would be shown by a video of the other's.
    const card = cards.length ? (shows(first.id, named) ?? shows(next.id, nextNamed)) : named
    const bound = [first, next].flatMap(({ id }) => episode.shots.find((record) => record.id === id)?.references ?? [])
    const references = bound.filter(({ entityId }, i) => bound.findIndex((other) => other.entityId === entityId) === i)
    const records = episode.shots.filter(({ id }) => id !== first.id && id !== next.id)
    if (references.length || card !== undefined) records.push({ id: first.id, references, ...(card !== undefined && { card }) })
    const shots = story.shots.flatMap((one) => (one === next ? [] : one === first ? mergeShots(first, next) : one))
    editEpisode(tx, episode, { story: { ...story, shots }, shots: records, cuts })
  },
})

/** Stores the cards an undo has parted from their shots or brought back to them, as `keptWords` has them. */
const keepWords = defineCommand({
  id: 'shot.keepWords',
  title: '保留分镜文字',
  effect: 'edit',
  args: z.strictObject({ cards: z.array(z.strictObject({ id: z.string(), params: z.record(z.string(), z.json()) })) }),
  run(tx, { cards }) {
    for (const { id, params } of cards) tx.put('nodes', { ...tx.node(id), params })
  },
})

/**
 * Has the cards of a shot keep its last words, or follow it again, after an undo or redo on `bus` too: that puts back the
 * records of one step, and somebody else may have made a card of the shot since, or taken the shot out. It is a write of
 * the app's own, so the undo stays what it was and its redo what it would be.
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
    const kept = keptWords(now, (shot, card) => (parted(shot, card) ? last.get(shot) : undefined))
    const cards = kept.map(({ id, params }) => ({ id, params }))
    if (!cards.length) return
    const outcome = bus.execute({ command: keepWords.id, args: { cards }, actor: 'system' })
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
