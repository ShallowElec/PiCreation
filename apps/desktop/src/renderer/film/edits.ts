/**
 * The edits of a film that wait to be saved. Each holds what it was made of and what it became, record by record, so
 * that it is a change and no copy: it can be made anew on whatever the project holds by now.
 */
import { equal, isItems, isPlainObject, merge, origin, stretches, type Clash, type NodeRecord } from '@picreation/core'
import {
  filmId,
  filmPlace,
  filmProse,
  filmRecords,
  readFilm,
  restateStarts,
  shownRecord,
  type FilmEdit,
} from '@picreation/kernel/shared/film'

/** What a record holds; undefined where there is no such record. */
export type Held = Record<string, unknown> | undefined
export type Nodes = Readonly<Record<string, unknown>>
export const paramsOf = (nodes: Nodes, id: string): Held => (nodes[id] as { params: Record<string, unknown> } | undefined)?.params

/** What the film of `nodes` has in a record's place: one not stored yet it may show by itself, made when `like` says. */
export const shownIn = (nodes: Nodes, id: string, like: Held): Held => paramsOf(nodes, id) ?? shownRecord({ id, params: like ?? {} }, nodes)

/** The nodes that stand for records not stored yet, one for each version, so that `readFilm` checks each once. */
const made = new WeakMap<object, object>()

/** `nodes` with `records` in place of theirs. */
export function withRecords(nodes: Nodes, records: ReadonlyMap<string, Held>): Nodes {
  const all: Record<string, unknown> = { ...nodes }
  for (const [id, params] of records) {
    if (!params) delete all[id]
    else {
      const node = made.get(params) ?? { id, type: filmPlace(id)!.type, params }
      made.set(params, node)
      all[id] = node
    }
  }
  return all
}

/** What an edit made of one record. */
interface Write {
  /** The record without the edit. */
  base: Held
  mine: Held
  /** `base` with what was sent of the edit, one for each time that nobody answered whether the project has it. */
  sent: Held[]
  /** The same with what of it would be sent now. */
  next?: Held
}

export interface Edit {
  /** By the record's id. */
  writes: Map<string, Write>
  /** When it is to be saved, in ms as `Date.now` tells them. */
  due: number
  /** When the typing it is of began, if it is of any. */
  since?: number
  /** The revision it is in the project at, while the page has not taken that in. */
  landed?: number
  /** Where others changed the same since: the person is to say what stands there. */
  clashes?: Asked[]
  /** What of it can be saved; none while all of it waits for the person. */
  goes?: FilmEdit
}

/** A clash in the record `id`. */
export interface Asked {
  id: string
  clash: Clash
}

const isSent = ({ writes }: Edit): boolean => [...writes.values()].some(({ sent }) => sent.length > 0)
/** Whether something of `edit` can be saved, or was sent without an answer. */
export const canGo = (edit: Edit): boolean => !!edit.goes && (edit.goes.put.length + edit.goes.remove.length > 0 || isSent(edit))

/** An edit made anew on another version of a record. */
interface Placed {
  /** The record with the edit's own values standing where both changed the same. */
  shown: Held
  /** The same with the others' standing there. */
  held: Held
  /** What `shown` is made of: the other version, but with what was there before either where both changed the same. */
  base: Held
  /** What it was made of with what of it can be saved. */
  goes: Held
  clashes: Clash[]
  /** Whether nothing of it can be saved without an answer. */
  waits: boolean
}

/** Whose value is to stand where both changed the same, once the person said it. */
type Answer<T = Asked> = (clash: T) => 'mine' | 'theirs' | undefined

/** Makes the edit that turned `on` into `mine` on `theirs`, another version of the record `id`. */
function place(id: string, on: Held, mine: Held, theirs: Held, answer: Answer<Clash> = () => undefined): Placed {
  if (equal(theirs, on)) return { shown: mine, held: mine, base: theirs, goes: mine, clashes: [], waits: false }
  if (equal(mine, on)) return { shown: theirs, held: theirs, base: theirs, goes: mine, clashes: [], waits: false }
  const { type } = filmPlace(id)!
  const whole = (): Placed => {
    const clash = { path: [], field: '', base: on, mine, theirs }
    const said = answer(clash)
    if (!said) return { shown: mine, held: theirs, base: on, goes: on, clashes: [clash], waits: true }
    return { shown: clash[said], held: clash[said], base: theirs, goes: clash[said], clashes: [], waits: false }
  }
  // Frames counted at another rate are other frames, so then no number goes from one version to another.
  const rates = new Set([on, mine, theirs].flatMap((params) => params?.['fps'] ?? []))
  if (rates.size > 1 && counts(on, mine) && counts(on, theirs)) return whole()
  const [was, my, their] = type === 'cut' && rates.size === 1 ? alike(on, mine, theirs) : [on, mine, theirs]
  const prose = filmProse[type] ?? []
  const clashes: Clash[] = []
  const beside = (side: 'mine' | 'theirs') =>
    merge(was, my, their, {
      prose,
      clash: (clash) => {
        const said = answer(clash)
        if (!said && side === 'mine') clashes.push(clash)
        return clash[said ?? side]
      },
    }) as Held
  const shown = beside('mine')
  const held = clashes.length > 0 ? beside('theirs') : shown
  const fits = (params: Held) => params === undefined || filmRecords[type].safeParse(params).success
  if (clashes.some(({ path }) => path.length === 0) || !fits(shown) || !fits(held)) return whole()
  if (clashes.length === 0) return { shown, held, base: theirs, goes: my, clashes, waits: false }
  const base = merge(was, my, their, { prose, leave: true, clash: (clash) => (answer(clash) ? clash.theirs : clash.base) }) as Held
  const goes = merge(was, their, my, { prose, leave: true, clash: (clash) => clash.base }) as Held
  // What one edit does to a cut belongs together: with half of a split saved, it would show the same picture twice.
  return { shown, held, base, goes, clashes, waits: type === 'cut' && clashes.some(({ field }) => !prose.includes(field)) }
}

/** Three versions of a cut with every start nobody moved said one way, whichever clip each of them says it by. */
function alike(on: Held, mine: Held, theirs: Held): Held[] {
  if (!on || !mine || !theirs) return [on, mine, theirs]
  const node = (params: Held) => ({ params }) as NodeRecord
  const [was, my] = restateStarts([node(on), node(mine)], [node(on), node(theirs)])
  const [same, their] = restateStarts([was, node(theirs)], [was, my])
  return [same.params, my.params, their.params]
}

/**
 * Makes `edits`, the oldest first, anew on the film `nodes` hold at revision `rev`, each on what those before it make of
 * it. Takes out those of which nothing is left, and returns what the rest make of the records they write.
 */
export function lay(edits: Edit[], nodes: Nodes, rev: number, answer: Answer = () => undefined): Map<string, Held> {
  /** The records with all edits so far made on them, and with what can be saved of those. */
  const [shown, saved] = [new Map<string, Held>(), new Map<string, Held>()]
  /** What the project has where `writes` are the first to change it. */
  const first = (id: string, writes: Edit['writes']): Held => {
    const { base, mine } = writes.get(id)!
    if (nodes[id] || !base || !mine) return paramsOf(nodes, id)
    // What was changed is not stored: the film shows it by itself, as before it ever was, or it went with its episode.
    const { episode } = filmPlace(id)!
    const itself = shownIn(withRecords(nodes, shown), id, mine)
    const isThere = (film: Nodes) => readFilm(film).film.episodes.some((e) => e.id === episode)
    return !episode || writes.get(filmId('episode', episode))?.mine || isThere(nodes) || equal(base, itself) ? itself : undefined
  }
  const left = edits.filter((edit) => {
    const landed = edit.landed !== undefined && edit.landed <= rev
    if (landed) delete edit.landed
    const steps = new Map<string, { from: Held; to: Held }>()
    let waits = false
    edit.clashes = []
    const firsts = [...edit.writes.keys()].flatMap((id) => (shown.has(id) ? [] : [[id, first(id, edit.writes)] as const]))
    for (const [id, params] of firsts) for (const records of [shown, saved]) records.set(id, params)
    for (const [id, write] of edit.writes) {
      const [before, from] = [shown.get(id), saved.get(id)]
      // Without an answer to it, what stands there tells whether the project has what was sent.
      const on = landed ? write.sent.at(-1) : (origin([write.base, ...write.sent], before) as Held)
      const placed = place(id, on, write.mine, before, (clash) => answer({ id, clash }))
      const again = (version: Held) => place(id, on, version, placed.base).shown
      write.base = landed ? placed.base : again(write.base)
      write.sent = landed ? [] : write.sent.map(again)
      write.mine = placed.shown
      edit.clashes.push(...placed.clashes.map((clash) => ({ id, clash })))
      const next = place(id, placed.base, placed.shown, from)
      write.next = next.goes
      waits ||= next.waits
      steps.set(id, { from, to: next.held })
      shown.set(id, placed.shown)
    }
    delete edit.goes
    if (!waits) {
      edit.goes = { put: [], remove: [] }
      for (const [id, { from, to }] of steps) {
        saved.set(id, to)
        // An edit can leave a record as it is shown and yet have it stored, as another cut does the first one.
        if (equal(from, to) && (nodes[id] || !to)) continue
        if (to) edit.goes.put.push({ id, params: to })
        else edit.goes.remove.push(id)
      }
    }
    return isSent(edit) || [...edit.writes.values()].some(({ base, mine }) => !equal(base, mine))
  })
  edits.splice(0, edits.length, ...left)
  return shown
}

/** The single values `after` has otherwise than `before`, by their places; undefined when something was added, taken out or moved. */
function changed(before: unknown, after: unknown, place = ''): Map<string, [unknown, unknown]> | undefined {
  if (equal(before, after)) return new Map()
  const parts = partsOf(before, after)
  if (!parts) return [before, after].some((value) => typeof value === 'object') ? undefined : new Map([[place, [before, after]]])
  const found = new Map<string, [unknown, unknown]>()
  for (const [key, was, is] of parts) {
    const inner = changed(was, is, `${place}/${key}`)
    if (!inner) return undefined
    for (const [at, values] of inner) found.set(at, values)
  }
  return found
}

function partsOf(before: unknown, after: unknown): [string, unknown, unknown][] | undefined {
  if (isItems(before) && isItems(after)) {
    const same = before.length === after.length && before.every(({ id }, i) => id === after[i]!.id)
    return same ? before.map((item, i) => [item.id, item, after[i]]) : undefined
  }
  if (!isPlainObject(before) || !isPlainObject(after)) return undefined
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].map((key) => [key, before[key], after[key]])
}

/** Whether `after` may count something otherwise than `before`: a number of it is another, or it is made up of other things. */
const counts = (before: Held, after: Held): boolean =>
  [...(changed(before, after)?.values() ?? [[0]])].some((values) => values.some((value) => typeof value === 'number'))

/** Whether an edit is of typing: some words changed, with whatever single values go with them. */
export const isTyping = ({ writes }: Pick<Edit, 'writes'>): boolean => {
  const values = [...writes.values()].map(({ base, mine }) => changed(base, mine))
  const isWord = (value: unknown) => value === undefined || typeof value === 'string'
  return values.every((found) => found) && values.some((found) => [...found!.values()].some((pair) => pair.every(isWord)))
}

/**
 * Takes `next` into the one of `edits`, on all of which it was made, that it only changes again, as the next key at the
 * same place of a text or a slider's next step does; returns that one. It is the last, or one that waits for the person
 * with nothing since at the same place. Keys elsewhere in a text are an edit of their own, which goes, and goes back,
 * without the words between.
 */
export function join(edits: readonly Edit[], next: Edit): Edit | undefined {
  for (const edit of edits.toReversed()) {
    const made = [...next.writes].map(([id, { base, mine }]) => {
      const write = edit.writes.get(id)
      const made = write && place(id, base, mine, write.mine)
      return { write, mine: made?.shown, apart: !made?.clashes.length }
    })
    /** For each place, whether `edit` was at it too. */
    const again = made.flatMap(({ write, mine, apart }) => {
      if (!write) return [false]
      const [had, places] = [changed(write.base, write.mine), changed(write.mine, mine)]
      return had && places && apart ? [...places].map(([at, values]) => had.has(at) && meets(had.get(at)!, values)) : [true, false]
    })
    if (again.every(Boolean) && !isSent(edit) && (edit === edits.at(-1) || edit.clashes?.length)) {
      for (const { write, mine } of made) write!.mine = mine
      return edit
    }
    if (again.some(Boolean)) return undefined
  }
  return undefined
}

/** Whether the second change of a value begins where the first one ended; any value but a text is one place. */
function meets([first, was]: [unknown, unknown], [, is]: [unknown, unknown]): boolean {
  if (typeof first !== 'string' || typeof was !== 'string' || typeof is !== 'string') return true
  const [before, after] = [stretches(was, first), stretches(was, is)]
  return before.length === 0 || (after[0]!.start <= before.at(-1)!.end && after.at(-1)!.end >= before[0]!.start)
}

/** What becomes of a record that was made `mine` of `on` while the page showed `now`, one's own values standing. */
export const madeOn = (id: string, on: Held, mine: Held, now: Held): Held => place(id, on, mine, now).shown

/** Whether two clashes are about the same value of others in one place. */
const isSame = (a: Asked, b: Asked): boolean => a.id === b.id && equal(a.clash.path, b.clash.path) && equal(a.clash.theirs, b.clash.theirs)

/**
 * Has `whose` value stand at the clashes `asked`, as far as they still are. What one did later to the same goes the same
 * way, and to anything else around it stands: it was made on one's own value and now meets the others', which is no
 * question. To let others have what one deleted is to delete nothing: the rest that went with it would else stay gone.
 */
export function settle(edits: Edit[], nodes: Nodes, rev: number, asked: readonly Asked[], whose: 'mine' | 'theirs'): Map<string, Held> {
  const isIn = (all: readonly Asked[], clash: Asked) => all.some((one) => isSame(one, clash) && equal(one.clash.base, clash.clash.base))
  const isDeletion = ({ clash }: Asked) => clash.path.length === 0 && clash.mine === undefined
  const others = edits.flatMap(({ clashes }) => clashes ?? []).filter((clash) => !isIn(asked, clash))
  const left = edits.filter((edit) => whose === 'mine' || !edit.clashes?.some((clash) => isDeletion(clash) && isIn(asked, clash)))
  edits.splice(0, edits.length, ...left)
  return lay(edits, nodes, rev, (clash) => {
    if (isIn(others, clash)) return undefined
    return asked.some((one) => isSame(one, clash)) ? whose : 'mine'
  })
}
