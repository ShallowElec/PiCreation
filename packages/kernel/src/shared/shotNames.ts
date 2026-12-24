/** Which settings the words of a shot name, so that a shot has the people and places it tells of without being told. */
import type { Entity, Episode, Film } from './film'
import type { StoryShot } from './story'

type ShotRecord = Episode['shots'][number]

/** A name of one character stands in too many words that mean something else. */
const SHORTEST = 2

/** What a shot says is in its picture. */
const wordsOf = ({ action, source, people, scene }: StoryShot): string => [action, source, people, scene].join('\n')

/** Finds the ids of the settings whose names stand in words. Where one name holds another, the longer is meant. */
function finder(entities: readonly Entity[]): (words: string) => string[] {
  const named = entities.filter(({ name }) => [...name.trim()].length >= SHORTEST)
  if (!named.length) return () => []
  const names = [...new Set(named.map(({ name }) => name.trim()))].sort((a, b) => b.length - a.length)
  // A name in Latin letters is a word of its own, as Al is not in Also.
  const whole = (name: string) =>
    (/^\w/.test(name) ? '(?<!\\w)' : '') + name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') + (/\w$/.test(name) ? '(?!\\w)' : '')
  // A script in English writes a name in capitals where the person first comes in.
  const any = new RegExp(names.map(whole).join('|'), 'gi')
  return (words) => {
    const found = new Set(words.match(any)?.map((name) => name.toLowerCase()))
    return named.filter(({ name }) => found.has(name.trim().toLowerCase())).map(({ id }) => id)
  }
}

/** Whether a person said what the shot of `record` has. One written before records told is so when it has anything. */
const isChosen = (record: ShotRecord | undefined) => record?.chosen ?? !!record?.references.length

/**
 * `to`, made of `from`, with the shots whose words changed having the settings those name, at the version each is at. One
 * that had a setting keeps it at its version until the name goes from its words, not when the setting is called something
 * else, and a shot stays as it is once a person said what it has.
 */
export function withNamesFound(from: Film, to: Film): Film {
  const find = finder(to.entities)
  const current = new Map(to.entities.map((entity) => [entity.id, entity.current]))
  const episodes = to.episodes.map((episode) => {
    const was = from.episodes.find(({ id }) => id === episode.id)
    if (was?.story === episode.story) return episode
    const before = new Map(was?.story.shots.map((shot) => [shot.id, wordsOf(shot)]))
    const records = new Map(episode.shots.map((record) => [record.id, record]))
    for (const shot of episode.story.shots) {
      const words = wordsOf(shot)
      const record = records.get(shot.id)
      if (before.get(shot.id) === words || isChosen(record)) continue
      const had = record?.references ?? []
      const [named, stood] = [find(words), find(before.get(shot.id) ?? '')].map((ids) => new Set(ids)) as [Set<string>, Set<string>]
      const kept = had.filter(({ entityId }) => named.has(entityId) || !stood.has(entityId))
      const added = [...named].filter((id) => !had.some(({ entityId }) => entityId === id))
      const references = [...kept, ...added.map((entityId) => ({ entityId, revisionId: current.get(entityId)! }))]
      const same = references.length === had.length && references.every((ref, i) => ref === had[i])
      if (!same) records.set(shot.id, { ...record, id: shot.id, references, chosen: false })
    }
    return { ...episode, shots: [...records.values()] }
  })
  return { ...to, episodes }
}

/** The shots of `film` that name setting `entityId` and do not have it. */
export function shotsNaming(film: Film, entityId: string): string[] {
  const find = finder(film.entities)
  return film.episodes.flatMap(({ story, shots }) => {
    const having = new Set(shots.flatMap(({ id, references }) => (references.some((ref) => ref.entityId === entityId) ? [id] : [])))
    return story.shots.flatMap((shot) => (!having.has(shot.id) && find(wordsOf(shot)).includes(entityId) ? [shot.id] : []))
  })
}

/** `film` with setting `entityId` in each shot that names it. */
export function withNamedShots<F extends Film>(film: F, entityId: string): F {
  const entity = film.entities.find(({ id }) => id === entityId)
  if (!entity) return film
  const naming = new Set(shotsNaming(film, entityId))
  const ref = { entityId, revisionId: entity.current }
  const episodes = film.episodes.map((episode) => {
    const records = new Map(episode.shots.map((record) => [record.id, record]))
    for (const { id } of episode.story.shots) {
      if (!naming.has(id)) continue
      const record = records.get(id)
      records.set(id, { ...record, id, references: [...(record?.references ?? []), ref], chosen: isChosen(record) })
    }
    return { ...episode, shots: [...records.values()] }
  })
  return { ...film, episodes }
}
