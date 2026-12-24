/**
 * The edits of a film and of cards that wait to be saved. Each holds what it was made of and what it became, record by
 * record, so that it is a change and no copy: it can be made anew on whatever the project holds by now. The parts of a
 * card are records like those of a film (`actions/cards.ts`).
 */
import { equal, isItems, isPlainObject, merge, origin, stretches, type Clash, type NodeRecord } from '@picreation/core'
import {
  filmId,
  filmPlace,
  filmProse,
  filmRecords,
  readFilm,
  restateJoins,
  restateStarts,
  shownRecord,
  type FilmEdit,
  type JoinedShot,
} from '@picreation/kernel/shared/film'
import { withDrafts, type Step } from '@picreation/kernel/shared/steps'
import { CARD_PROSE, cardOf, changesOf, named, stepsIn, unnamed } from '../actions/cards'

/** What a record holds; undefined where there is no such record. */
export type Held = Record<string, unknown> | undefined
export type Nodes = Readonly<Record<string, unknown>>
export const paramsOf = (nodes: Nodes, id: string): Held => (nodes[id] as { params: Record<string, unknown> } | undefined)?.params

/** What the film of `nodes` has in a record's place: one not stored yet it may show by itself, made when `like` says. */
export const shownIn = (nodes: Nodes, id: string, like: Held): Held => paramsOf(nodes, id) ?? shownRecord({ id, params: like ?? {} }, nodes)

/** The nodes that stand for records not stored yet, one for each version, so that `readFilm` checks each once. */
const made = new WeakMap<object, object>()

/** `nodes` with those of `records` that are of a film in place of theirs. */
export function withRecords(nodes: Nodes, records: ReadonlyMap<string, Held>): Nodes {
  const all: Record<string, unknown> = { ...nodes }
  for (const [id, params] of records) {
    const place = filmPlace(id)
    if (!place) continue
    if (!params) delete all[id]
    else {
      const node = made.get(params) ?? { id, type: place.type, params }
      made.set(params, node)
      all[id] = node
    }
  }
  return all
}

/** What an edit made of one record. */
export interface Write {
  /** The record without the edit. */
  base: Held
  mine: Held
  /** What stood there as these were made on it: `base`, but where others changed the same and the person is to say. */
  was: Held
  /** `base` with what was sent of the edit. */
  sent?: Held
  /** The same with what of it would be sent now. */
  next?: Held
  /** Whether others may have made what they did of `mine`: nobody knows if the project had it. */
  doubt?: boolean
}

/** A save on its way. Sent again it is the same, so that the answer tells of whichever of them came through. */
interface Flight {
  id: string
  baseRev: number
  /** The revision the project has it since, once that was answered. */
  rev?: number
  /** Whether the project's file has it too. */
  stored?: boolean
  /** Whether its kernel is gone. */
  over?: boolean
}

/** What is set of an edit step saved at an older version of its plugin, which the plugin is to bring up to date with it. */
export interface Older {
  /** The version `settings` are of, and what the step was set to before them. */
  version: number
  settings: Step['settings']
  had: Step['settings']
}

export interface Edit {
  /** By the record's id. */
  writes: Map<string, Write>
  /** The shots it makes one with another. */
  joined?: JoinedShot[]
  /** The visit of a card's field it was typed in: all edits of one are one undo step. */
  visit?: string
  /** The setting of a step it changed first, which an undo step is named for. */
  set?: string
  /** By the id of the step. It goes nowhere before those are whole. */
  older?: Record<string, Older>
  /** It gives way where others changed the same, and nobody is asked: the page tidies up with it, which no one chose. */
  yields?: true
  /** When it is to be saved, in ms as `Date.now` tells them. */
  due: number
  /** When the typing it is of began, if it is of any. */
  since?: number
  /** Set while it is on its way, and until the page shows what came of it: it stays as it was sent. */
  flight?: Flight
  /** Where others changed the same since: the person is to say what stands there. */
  clashes?: Asked[]
  /** The records in which something of it meets what an earlier edit waits for, and waits with it. */
  met?: ReadonlySet<string>
  /** How often in a row the project refused it, set back as the person has it tried again: it waits longer each time. */
  refused?: number
  /** What of it can be saved; none while all of it waits for the person, or for what comes of an edit before it. */
  goes?: FilmEdit
}

/** A clash in the record `id`. */
export interface Asked {
  id: string
  clash: Clash
}

/** Whether something of `edit` can be saved, or was sent without an answer. */
export const canGo = ({ goes }: Edit): boolean => !!goes && goes.put.length + goes.remove.length > 0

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

/** What a comment holds but for where it is. */
const withoutPlace = ({ time: _time, clip: _clip, ...said }: Record<string, unknown>) => said

/** Makes the edit that turned `on` into `mine` on `theirs`, another version of the record `id`. */
function place(id: string, on: Held, mine: Held, theirs: Held, answered: Answer<Clash> = () => undefined, touching = false): Placed {
  if (equal(theirs, on)) return { shown: mine, held: mine, base: theirs, goes: mine, clashes: [], waits: false }
  if (equal(mine, on)) return { shown: theirs, held: theirs, base: theirs, goes: mine, clashes: [], waits: false }
  const type = filmPlace(id)?.type
  if (!type) {
    const tools = placeTools(id, on, mine, theirs, answered, touching)
    if (tools) return tools
    const [was, my, their] = [on, mine, theirs].map(unnamed)
    if (was !== on || my !== mine || their !== theirs) {
      const placed = place(id, was, my, their, answered, touching)
      const [shown, held, base, goes] = [placed.shown, placed.held, placed.base, placed.goes].map(named)
      return { ...placed, shown, held, base, goes }
    }
  }
  // Where a comment is follows from what happens to its picture. Nobody chose it, so nobody is asked about it, and it brings
  // back no comment that the other side deleted.
  const wasOnlyPlaced = (params: Held) => !!params && equal(withoutPlace(params), withoutPlace(on ?? {}))
  const placed = ({ path: [field] }: Clash) => {
    if (type !== 'review') return undefined
    if (field === undefined) return !theirs && wasOnlyPlaced(mine) ? 'theirs' : !mine && wasOnlyPlaced(theirs) ? 'mine' : undefined
    return field === 'time' || field === 'clip' ? 'mine' : undefined
  }
  const answer: Answer<Clash> = (clash) => answered(clash) ?? placed(clash)
  const whole = (): Placed => {
    const clash = { path: [], field: '', base: on, mine, theirs }
    const said = answer(clash)
    if (!said) return { shown: mine, held: theirs, base: on, goes: on, clashes: [clash], waits: true }
    return { shown: clash[said], held: clash[said], base: theirs, goes: clash[said], clashes: [], waits: false }
  }
  // Frames counted at another rate are other frames, so then no number goes from one version to another.
  const rates = new Set([on, mine, theirs].flatMap((params) => params?.['fps'] ?? []))
  if (rates.size > 1 && counts(on, mine) && counts(on, theirs)) return whole()
  const [was, my, their] = type === 'shot' || (type === 'cut' && rates.size === 1) ? alike(type, on, mine, theirs) : [on, mine, theirs]
  const how = { prose: type ? (filmProse[type] ?? []) : CARD_PROSE, touching }
  const clashes: Clash[] = []
  const beside = (side: 'mine' | 'theirs') =>
    merge(was, my, their, {
      ...how,
      clash: (clash) => {
        const said = answer(clash)
        if (!said && side === 'mine') clashes.push(clash)
        return clash[said ?? side]
      },
    }) as Held
  const shown = beside('mine')
  const held = clashes.length > 0 ? beside('theirs') : shown
  const fits = (params: Held) => !params || !type || filmRecords[type].safeParse(params).success
  if (clashes.some(({ path }) => path.length === 0) || !fits(shown) || !fits(held)) return whole()
  if (clashes.length === 0) return { shown, held, base: theirs, goes: my, clashes, waits: false }
  const base = merge(was, my, their, { ...how, leave: true, clash: (clash) => (answer(clash) ? clash.theirs : clash.base) }) as Held
  const goes = merge(was, their, my, { ...how, leave: true, clash: (clash) => clash.base }) as Held
  // What one edit does to a cut belongs together: with half of a split saved, it would show the same picture twice. So
  // does what it sets on a card: a model comes with the size and the values it takes.
  const isOne = type === 'cut' || !type
  return { shown, held, base, goes, clashes, waits: isOne && clashes.some(({ field }) => !how.prose.includes(field)) }
}

/**
 * `place` where a tool of the person's gave way to another: they have one at a time, so that nobody chose to take out what
 * the one before was set to. Where both sides set another by now, one of them has to go: the person says which. Undefined
 * where neither is so.
 */
function placeTools(id: string, on: Held, mine: Held, theirs: Held, answered: Answer<Clash>, touching: boolean): Placed | undefined {
  const toolIn = (params: Held) => stepsIn(params).find(({ draft }) => draft !== undefined)
  const has = (params: Held, step: Step) => stepsIn(params).some((one) => one.id === step.id)
  const without = (params: Held, step: Step | undefined): Held => step && { ...params, steps: stepsIn(params).filter((s) => s !== step) }
  const [was, my, their] = [on, mine, theirs].map(toolIn)
  // Pressed to run, a tool is a step by the time the page hears of it: what the person set since is of that step.
  const ran = my && !has(on, my) && stepsIn(theirs).find((s) => s.id === my.id && s.draft === undefined)
  if (ran) {
    const at = stepsIn(mine).indexOf(my)
    const withRun = (params: Held, step: Step): Held => ({ ...params, steps: stepsIn(without(params, my)).toSpliced(at, 0, step) })
    return place(id, withRun(on, ran), withRun(mine, { ...ran, version: my.version, settings: my.settings }), theirs, answered, touching)
  }
  const isNew = (tool: Step | undefined, other: Held): tool is Step => !!tool && !equal(tool, was) && !has(other, tool)
  if (!isNew(my, theirs) || !isNew(their, mine)) {
    const isKept = was && !has(mine, was) && stepsIn(theirs).some((s) => s.id === was.id && !equal(s, was))
    return isKept ? place(id, without(on, was), mine, theirs, answered, touching) : undefined
  }
  const placed = place(id, without(on, was) ?? on, without(mine, my), without(theirs, their), answered, touching)
  const clash: Clash = { path: ['steps', my.id], field: 'steps', base: was, mine: my, theirs: their }
  const said = answered(clash)
  const withTool = (params: Held, from: Held): Held => ({ ...params, steps: withDrafts(stepsIn(params), stepsIn(from)) })
  const stands = said === 'theirs' ? theirs : mine
  return {
    shown: withTool(placed.shown, stands),
    held: withTool(placed.held, said ? stands : theirs),
    base: withTool(placed.base, said ? theirs : on),
    goes: withTool(placed.goes, said ? stands : on),
    clashes: said ? placed.clashes : [...placed.clashes, clash],
    waits: placed.waits || !said,
  }
}

/**
 * Three versions of a record, so said that nobody is asked about what nobody chose: a shot has all that were joined to it by
 * either, and a cut has every start nobody moved said one way, whichever clip each of them says it by.
 */
function alike(type: 'shot' | 'cut', on: Held, mine: Held, theirs: Held): Held[] {
  if (!on || !mine || !theirs) return [on, mine, theirs]
  const node = (params: Held) => ({ params }) as NodeRecord
  const first = node(on)
  if (type === 'shot') return [...restateJoins([first, node(mine)], [first, node(theirs)]).map(({ params }) => params), theirs]
  const [was, my] = restateStarts([first, node(mine)], [first, node(theirs)])
  const [same, their] = restateStarts([was, node(theirs)], [was, my])
  return [same.params, my.params, their.params]
}

/**
 * Makes what turned `on` into `write.mine` anew on `now`. What came in since the last time first goes into all of it
 * alike, but for the place the person is asked about: else it would count as the others' answer there, words of one's own
 * that were saved meanwhile among them. `on` says what the project had of it then: `write.base`, what was `sent`, or,
 * where no answer tells, what the record itself does, as a `guess` while one can still come, and `certain` once none can.
 */
function carry(id: string, write: Write, on: 'base' | 'sent' | 'guess' | 'certain', now: Held, answer?: Answer<Clash>) {
  const stands = place(id, write.was, now, write.base).held
  let isUnclear = false
  const had = () =>
    // A record that was not there before came of what was sent.
    write.base ? (origin(write.base, write.sent, stands, () => (isUnclear = true)) as Held) : stands && write.sent
  const made = on === 'guess' || on === 'certain' ? had() : write[on]
  const isAsked = on === 'certain' && isUnclear
  const doubt = write.doubt || isAsked
  if (equal(stands, now)) return { ...place(id, made, write.mine, now, answer, doubt), doubt, isUnclear }
  const { base, shown } = place(id, made, write.mine, stands, undefined, isAsked)
  return { ...place(id, base, shown, now, answer, doubt), doubt, isUnclear }
}

/**
 * Whether the person is asked about something `edit` stands or falls with: a record it deletes and others changed, or
 * either of two shots it makes one.
 */
const isWhole = ({ joined = [] }: Edit, { clash: { path, mine } }: Asked): boolean =>
  path.length === 0
    ? mine === undefined
    : path.length === 2 && path[0] === 'shots' && joined.some(({ shot, to }) => path[1] === shot || path[1] === to)

/**
 * Has an edit that asks something take in a later one that changes what it asks about, with those that one was made
 * after: they wait for the same answer, so the person is to see them. Whether there was one.
 */
function gather(edits: Edit[]): boolean {
  for (const [first, edit] of edits.entries()) {
    const { flight, clashes = [], writes } = edit
    if (flight || clashes.some((asked) => isWhole(edit, asked))) continue
    const last = edits.findLastIndex(({ met }, i) => i > first && clashes.some(({ id }) => met?.has(id)))
    const [later, records] = [[] as Edit[], new Set<string>()]
    for (const one of edits.slice(first + 1, last + 1).reverse()) {
      const ids = [...one.writes.keys()]
      if (later.length && !ids.some((id) => records.has(id))) continue
      later.unshift(one)
      for (const id of ids) records.add(id)
    }
    if (!later.length || later.some((one) => one.flight)) continue
    for (const one of later) {
      for (const [id, write] of one.writes) {
        const had = writes.get(id)
        if (had) {
          // It was made of what others wrote since, which would else count as one's own.
          had.base = place(id, write.was, write.base, had.base).shown
          had.mine = place(id, write.base, write.mine, had.mine).shown
        } else writes.set(id, write)
      }
      if (one.joined) edit.joined = [...(edit.joined ?? []), ...one.joined]
      takeOlder(edit, one)
      edit.due = Math.max(edit.due, one.due)
      edits.splice(edits.indexOf(one), 1)
    }
    return true
  }
  return false
}

/**
 * Makes `edits`, the oldest first, anew on the film `nodes` hold at revision `rev`, each on what those before it make of
 * it. Takes out those of which nothing is left, and returns what the rest make of the records they write.
 */
export function lay(edits: Edit[], nodes: Nodes, rev: number, answer?: Answer): Map<string, Held> {
  let shown = layOnce(edits, nodes, rev, answer)
  while (gather(edits)) shown = layOnce(edits, nodes, rev)
  // What is asked says what stands on the screen, which later edits have a part in.
  for (const { flight, writes, clashes = [] } of edits)
    for (const one of flight ? [] : clashes) {
      const { base, mine, was, doubt } = writes.get(one.id)!
      const now = shown.get(one.id)
      const same =
        now !== mine && place(one.id, base, now, was, undefined, doubt).clashes.find((clash) => isSame({ id: one.id, clash }, one))
      if (same) one.clash = { ...one.clash, mine: same.mine }
    }
  return shown
}

function layOnce(edits: Edit[], nodes: Nodes, rev: number, said: Answer = () => undefined): Map<string, Held> {
  /** The records with all edits so far made on them, and with what can be saved of those. */
  const [shown, saved] = [new Map<string, Held>(), new Map<string, Held>()]
  /** The records in which nobody knows yet whether the project has what an edit so far made of them. */
  const unsure = new Set<string>()
  /** The records in which something waits for the person, and with it what later edits have right beside it: it has no place without. */
  const asking = new Set<string>()
  /** What the project has where `writes` are the first to change it. */
  const first = (id: string, writes: Edit['writes']): Held => {
    const { base, mine } = writes.get(id)!
    const place = filmPlace(id)
    if (nodes[id] || !base || !mine || !place) return paramsOf(nodes, id)
    // What was changed is not stored: the film shows it by itself, as before it ever was, or it went with its episode.
    const { episode } = place
    const itself = shownIn(withRecords(nodes, shown), id, mine)
    const isThere = (film: Nodes) => readFilm(film).film.episodes.some((e) => e.id === episode)
    return !episode || writes.get(filmId('episode', episode))?.mine || isThere(nodes) || equal(base, itself) ? itself : undefined
  }
  const left = edits.filter((edit) => {
    const { flight, writes, yields } = edit
    const answer: Answer = yields ? () => 'theirs' : said
    const [clashes, met]: [Asked[], Set<string>] = [[], new Set()]
    const firsts = [...writes.keys()].flatMap((id) => (shown.has(id) ? [] : [[id, first(id, writes)] as const]))
    for (const [id, params] of firsts) for (const records of [shown, saved]) records.set(id, params)
    let waits = [...writes.keys()].some((id) => unsure.has(id))
    const isHere = flight?.rev === undefined ? undefined : flight.rev <= rev
    if (flight && !flight.over && !(flight.stored && isHere)) {
      for (const [id, write] of writes) {
        // It stays as it was sent, but for an answer, which is about what stood there then.
        const settled = (clash: Clash) => answer({ id, clash })
        const { base, shown: mine, clashes: asked } = place(id, write.base, write.mine, write.was, settled, write.doubt)
        Object.assign(write, { base, mine, sent: place(id, write.base, write.sent, base).shown })
        clashes.push(...asked.map((clash) => ({ id, clash })))
        // Until it is known, what stands there tells best whether that has it: only the screen goes by it.
        const on = isHere === undefined ? 'guess' : isHere ? 'sent' : 'base'
        const placed = carry(id, write, on, shown.get(id))
        // Where that does not tell either, it stays on the screen as it was sent: made on what stands there, it could be there twice.
        shown.set(id, placed.isUnclear && firsts.some(([first]) => first === id) ? mine : placed.shown)
        unsure.add(id)
      }
      edit.clashes = clashes
      return true
    }
    if (waits) for (const id of writes.keys()) unsure.add(id)
    const steps = new Map<string, { from: Held; to: Held }>()
    for (const [id, write] of writes) {
      const [before, from] = [shown.get(id), saved.get(id)]
      // The answer to a save whose kernel is gone never comes: what stands there has to tell.
      const on = !flight ? 'base' : flight.stored ? 'sent' : 'certain'
      const placed = carry(id, write, on, before, (clash) => answer({ id, clash }))
      clashes.push(...placed.clashes.map((clash) => ({ id, clash })))
      const next = place(id, placed.base, placed.shown, from, undefined, placed.doubt || asking.has(id))
      if (placed.clashes.length) asking.add(id)
      if (next.clashes.length > placed.clashes.length) met.add(id)
      writes.set(id, { base: placed.base, mine: placed.shown, was: before, next: next.goes, doubt: placed.doubt })
      waits ||= next.waits
      steps.set(id, { from, to: next.held })
      shown.set(id, placed.shown)
    }
    // Two shots become one as a whole: with half of that saved, words would be there twice, or cards without their shot.
    if (edit.joined && (clashes.length || met.size)) waits = true
    Object.assign(edit, { clashes, met })
    delete edit.flight
    delete edit.goes
    if (!waits) {
      edit.goes = { put: [], remove: [], ...(edit.joined && { joined: edit.joined }) }
      for (const [id, { from, to }] of steps) {
        saved.set(id, to)
        // An edit can leave a record as it is shown and yet have it stored, as another cut does the first one.
        if (equal(from, to) && (nodes[id] || !to)) continue
        if (to) edit.goes.put.push({ id, params: from && cardOf(id) ? changesOf(from, to, edit.set) : to })
        else edit.goes.remove.push(id)
      }
    }
    return [...writes.values()].some(({ base, mine }) => !equal(base, mine))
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
 * without the words between; those of one visit of a card's field go back as one, and go as one too.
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
    const isOne = again.every(Boolean) || (!!next.visit && made.every(({ write, apart }) => write && apart))
    if (isOne && edit.visit === next.visit && !edit.flight && (edit === edits.at(-1) || edit.clashes?.length)) {
      for (const { write, mine } of made) write!.mine = mine
      takeOlder(edit, next)
      return edit
    }
    if (again.some(Boolean)) return undefined
  }
  return undefined
}

/** Has `edit` set of steps of an older version what the later edit `next` sets of them too. */
function takeOlder(edit: Edit, next: Edit): void {
  for (const [step, set] of Object.entries(next.older ?? {})) {
    const had = edit.older?.[step]
    edit.older = { ...edit.older, [step]: had ? { ...had, settings: { ...had.settings, ...set.settings } } : set }
  }
}

/** The first step `edit` sets something of that is not whole yet, in the record `id`. */
export function olderIn({ writes, older = {} }: Edit): { id: string; step: Step; had: Older['had'] } | undefined {
  for (const [id, { mine }] of writes)
    for (const step of stepsIn(mine)) {
      const set = older[step.id]
      if (set && step.version !== set.version) return { id, step, had: set.had }
    }
  return undefined
}

/** Has every one of `edits` hold `step` of the record `id` whole: as its plugin says its settings are by now, with those set since. */
export function bringUpToDate(edits: readonly Edit[], id: string, step: string, updated: Step['settings']): void {
  let since: Older | undefined
  const whole = (params: Held): Held =>
    since && {
      ...params,
      steps: stepsIn(params).map((s) =>
        s.id === step && s.version !== since!.version ? { ...s, version: since!.version, settings: { ...updated, ...since!.settings } } : s,
      ),
    }
  for (const { writes, older } of edits) {
    const write = writes.get(id)
    if (!write) continue
    if (since) Object.assign(write, { base: whole(write.base), was: whole(write.was) })
    const set = older?.[step]
    if (set) since = { ...set, settings: { ...since?.settings, ...set.settings } }
    if (since) write.mine = whole(write.mine)
  }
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
 * Has `whose` value stand at the clashes `asked`, as far as they still are. What one did later to the same and was not
 * shown in the question becomes one of its own; to anything else around it, it stands: it was made on one's own value and
 * now meets the others', which is no question. To let others have what one deleted is to delete nothing: the rest that
 * went with it would else stay gone.
 */
export function settle(edits: Edit[], nodes: Nodes, rev: number, asked: readonly Asked[], whose: 'mine' | 'theirs'): Map<string, Held> {
  const isIn = (all: readonly Asked[], clash: Asked) => all.some((one) => isSame(one, clash) && equal(one.clash.base, clash.clash.base))
  const others = edits.flatMap(({ clashes }) => clashes ?? []).filter((clash) => !isIn(asked, clash))
  const isThere = (a: Asked, b: Asked) => a.id === b.id && equal(a.clash.path, b.clash.path)
  const left = edits.filter((edit) => whose === 'mine' || !edit.clashes?.some((clash) => isWhole(edit, clash) && isIn(asked, clash)))
  edits.splice(0, edits.length, ...left)
  return lay(edits, nodes, rev, (clash) => {
    if (isIn(asked, clash)) return whose
    // One asked about as a whole is asked about in all its places.
    const isOpen = others.some(({ id, clash: { path } }) => id === clash.id && path.length === 0)
    return isOpen || [...others, ...asked].some((one) => isThere(one, clash)) ? undefined : 'mine'
  })
}
