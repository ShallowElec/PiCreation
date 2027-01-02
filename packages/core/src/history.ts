import type { Actor } from './commands'
import {
  compact,
  deepFreeze,
  equal,
  isItems,
  isPlainObject,
  share,
  withRecord,
  type AnyRecord,
  type Change,
  type EdgeRecord,
  type ProjectDocument,
  type Table,
} from './document'
import { merge, type Clash } from './merge'
import type { Remainder, Texts, Words } from './words'

export interface HistoryEntry {
  /** The revision its first write was made at, which an undo and a redo keep: it names the step while the document is open. */
  id: number
  /** The other steps it holds writes of, by their ids, once an undo of parts of several took them back as one. */
  also?: readonly number[]
  /** For a part of a step taken back and brought back, the nodes it is of. */
  nodes?: readonly string[]
  actor: Actor
  label: string
  /** Set for a turn's commands; they form one entry until the turn ends. */
  turn?: string
  /** The person the step is kept under (`Invocation.account`). */
  account?: string
  /**
   * The person who took back this step of an agent's. That was a step of their own: among the undone ones it is theirs to
   * undo, which brings the agent's step back, and then among the others theirs to redo.
   */
  by?: TakenBack
  /** The revision it was last undone or redone at, if it was. */
  at?: number
  /** Of an undone step: what went with the records it had made (`Carried`). */
  carried?: readonly Carried[]
  changes: Write[]
}

/** The revision the step was last made, undone or redone at. */
export const lastOf = ({ at, changes }: HistoryEntry): number => at ?? changes.at(-1)?.rev ?? 0

export interface TakenBack {
  actor: Actor
  account?: string
  /** What they said should become of what was changed since the step; a redo does the same again. */
  edited?: 'keep' | 'replace'
  /** What undoing that changed: where all is still as it left it, a redo puts back just what there was before. */
  back?: readonly Change[]
}

/** A change as history keeps it, with the revision it was made at: a turn's entry holds writes older than steps below it. */
export interface Write extends Change {
  rev: number
  /** The revisions of the earlier writes of its step that it stands for too (`joined`). */
  earlier?: readonly number[]
  /**
   * What the document shows in the record's place while it holds none (`BusOptions.shown`): before a step that stores it
   * first, and for a redo in a record that is stored no longer.
   */
  shown?: AnyRecord
  /** What the write replaced, kept once `rebase` has put in `before` a value the record as a whole may never have had. */
  replaced?: AnyRecord
  /**
   * Someone else had written the record on after the step did, and history has that no more: an undo took it back with the
   * step's own, and a redo brought back both. The write then leaves what the step itself did, as others' writes follow it.
   */
  edited?: true
  /** In a step to redo, what the step itself had left of a record whose later writes by others its undo took back too. */
  left?: AnyRecord
}

/**
 * A later write to a record an undo deleted, with the step it is of, which has it no more: a redo that makes the record
 * again puts it back there, so that what others did to the record is theirs to undo as before.
 */
export interface Carried {
  step: HistoryEntry
  write: Write
  /** The revision of the write that made the record, which it goes by again, as it is older than `write`. */
  made: number
}

/** `changes` made at `rev` as history keeps them, `shown` giving each its `Write.shown`, if it has one. */
export const written = (changes: Change[], rev: number, shown: (change: Change) => AnyRecord | undefined): Write[] =>
  deepFreeze(
    changes.map((change) => {
      const was = shown(change)
      return { ...change, rev, ...(was ? { shown: was } : {}) }
    }),
  )

/**
 * `undone`, what an undo of `step` wrote, with what the step itself had left of each record in `lost`, by `keyOf`: those
 * whose later writes by others went back too, so that a redo can tell theirs from the step's (`edited`).
 */
export function telling(undone: Write[], step: readonly Write[], lost: ReadonlySet<string>): Write[] {
  const writes = Map.groupBy(step, keyOf)
  return undone.map((write) => {
    const [own, now] = [writes.get(keyOf(write)) ?? [], write.after]
    if (!write.before || !lost.has(keyOf(write))) return write
    const last = own.at(-1)?.after
    // Write by write, as what others wrote between two of the step's is in the later one too.
    const did = (record: AnyRecord, { before, after }: Write) =>
      before && after ? (merge(before, after, record, { clash: ({ mine }) => mine }) as AnyRecord) : (after ?? record)
    // Of a line someone drew to a card of the step's the step wrote nothing: all of it is theirs.
    const left = last && (now ?? (own[0]!.before ? undefined : last)) ? own.reduce(did, now ?? last) : (last ?? write.before)
    return deepFreeze({ ...write, left })
  })
}

/** `redone`, what a redo of `step` wrote: of the records others had written on since the step did, no more than the step did. */
export function parted(redone: Write[], step: readonly Write[]): Write[] {
  const writes = new Map(step.map((write) => [keyOf(write), write]))
  return redone.map((write) => {
    const { before, left } = writes.get(keyOf(write)) ?? {}
    if (!before || !left || !write.after) return write
    const after = merge(before, left, write.after, { clash: ({ theirs }) => theirs }) as AnyRecord
    return deepFreeze({ ...write, after, edited: true })
  })
}

/** What the host knows of its records, which decides what of a step can go back beside later writes; see `BusOptions`. */
export interface Rules {
  check: (changes: readonly Change[], document: ProjectDocument) => string | null
  canRestore?: (change: Change, writes: readonly Change[]) => boolean
  occupied: (document: ProjectDocument, edge: EdgeRecord) => EdgeRecord | undefined
  basis: (record: AnyRecord) => unknown
  restate: (record: AnyRecord) => Restate | undefined
  prose: (record: AnyRecord) => readonly string[] | undefined
  texts: Texts
  shown: (record: AnyRecord, document: ProjectDocument) => AnyRecord | undefined
  /** Whether a record the step made stays though the step goes back; none does without it. */
  holds?: (record: AnyRecord) => boolean
}

/** `ends`, which say things as the first of `versions` does, with the same said the way the last does; see `BusOptions.restate`. */
export type Restate<T = AnyRecord> = (ends: readonly [before: T, after: T], versions: readonly T[]) => readonly [before: T, after: T]

/** The writes the undo history holds to a record, the oldest first. */
export type Writes = (table: Table, id: string) => readonly Write[]

/**
 * A record whose undo meets someone else's later write. `kept`: a value the step wrote now holds a later one, which
 * stays, or the step's old values do not go with the later ones (`Rules`), and the record stays whole.
 * `removes-edited`: the undo deletes a record that another step changed after the step made it, or that another step made.
 * `held`: a record the step made stays, as the host will not have an undo delete it (`Rules.holds`).
 */
export interface Conflict {
  table: Table
  id: string
  kind: 'kept' | 'removes-edited' | 'held'
}

export const keyOf = ({ table, id }: Pick<Change, 'table' | 'id'>): string => `${table}:${id}`

/** The revisions of the writes `write` stands for, its own the last. */
const revsOf = ({ rev, earlier = [] }: Write): readonly number[] => [...earlier, rev]

/** What an undo or redo took back of one write of its step: it made `to` of `from`, the record as it was by then. */
interface Taken {
  write: Write
  from?: AnyRecord
  to?: AnyRecord
}

/** What an undo or redo takes of the words of one text: that of the record `key` (`keyOf`) at `path`. */
interface TakenWords extends Remainder {
  key: string
  path: readonly string[]
  words: Words
}

/** An undo or redo of a step, as it would leave the document. */
export interface Reverted {
  /**
   * What comes of it. `nothing`: all the step wrote is gone or written over. `conflict`: nothing goes back either, and
   * whoever asked is told, as a record stays whole, or others changed the same in one the step was the first to store.
   */
  outcome: 'done' | 'nothing' | 'conflict'
  doc: ProjectDocument
  applied: Change[]
  /** The later writes it meets, one per record. */
  conflicts: Conflict[]
  /** Inputs that could not go back and the writes that have to stay with them. */
  blocked?: { nodes: ReadonlySet<string>; keeps: (write: Write) => boolean }
  /** What it took back, the step's newest write first, for `rebase` and `release`. */
  taken: Taken[]
  /** The same of the texts whose words are kept (`Texts`), in which all writes of the step go back at once. */
  words: TakenWords[]
}

/**
 * The writes of a step, those to one record with nobody's between them as one: they go back together, and a turn of
 * hundreds costs no more than one. `others` gives what other steps wrote to a record since a write.
 */
function joined(changes: readonly Write[], others: (write: Write) => readonly Write[]): Write[] {
  const runs: Write[] = []
  /** Where the newest run of each record stands. */
  const newest = new Map<string, number>()
  for (const write of changes) {
    const at = newest.get(keyOf(write)) ?? -1
    const run = runs[at]
    if (run?.after && write.after && equal(run.after, write.before) && !others(run).some(({ rev }) => rev < write.rev))
      runs[at] = { ...run, after: write.after, rev: write.rev, earlier: [...revsOf(run), ...(write.earlier ?? [])] }
    else newest.set(keyOf(write), runs.push(write) - 1)
  }
  return runs
}

/**
 * Reverts `changes` against the current document. A record another actor deleted meanwhile stays deleted, an edge
 * whose node is gone is not brought back, and removing a node removes the edges others connected to it since. A record
 * the document showed before the step stored it was changed by the step and not made: it goes back to what was shown.
 * A record the undo deletes counts as `removes-edited` only when another step is among its `writes` since, as writes
 * outside history (a run storing its results) are nobody's work to lose.
 * Of a text whose words are kept (`Rules.texts`) the words of all writes of the step go back at once.
 * Even an exact copy of a line needs its input free. Other records restored exactly need no validation, but values
 * beside someone else's later ones may make a record its type cannot read, and that record stays whole.
 */
export function revert(doc: ProjectDocument, changes: Write[], writes: Writes, rules: Rules): Reverted {
  let blocked: Map<string, string> | undefined
  let paired: Set<string> | undefined
  const keeps = ({ table, id, rev, before, after }: Write) =>
    table === 'edges' ? !!blocked?.has(id) : !!(before && after && paired?.has(`${rev}:${id}`))
  let pending = changes
  for (;;) {
    const result = proposed(doc, pending, writes, rules)
    // A swap can use a spare input that disappears from the joined writes. Only the final destinations must be free.
    const previous = blocked?.size
    for (const { id, before, after } of result.applied) {
      if (!after || !('to' in after) || !doc.nodes[after.to.node] || !rules.occupied(result.doc, after)) continue
      blocked ??= new Map()
      blocked.set(id, before && 'to' in before ? before.to.node : after.to.node)
    }
    if (!blocked) return result
    if (blocked.size === previous) {
      result.blocked = { nodes: new Set(blocked.values()), keeps }
      for (const id of blocked.keys()) result.conflicts.push({ table: 'edges', id, kind: 'kept' })
      if (!result.applied.length) result.outcome = 'conflict'
      return result
    }
    // A command can store how a line is used on its destination. Keep that write, not unrelated edits to the node.
    // Leaving a line where it is may in turn block another move in this step.
    paired ??= new Set()
    for (const { table, id, rev, before, after } of pending) {
      if (table !== 'edges' || !blocked.has(id)) continue
      for (const line of [before, after]) if (line && 'to' in line) paired.add(`${rev}:${line.to.node}`)
    }
    pending = pending.filter((write) => !keeps(write))
  }
}

function proposed(doc: ProjectDocument, changes: Write[], writes: Writes, rules: Rules): Reverted {
  const { check, basis, restate, prose, texts } = rules
  const start = doc
  const applied: Change[] = []
  const taken: Taken[] = []
  const conflicts = new Map<string, Conflict>()
  /** The records that stay whole, by `keyOf`. */
  const refused = new Set<string>()
  const spoken = new Map<Words, TakenWords>()
  const own = new Set(changes)
  /** The lines the step drew. */
  const drawn = new Set(changes.flatMap(({ table, id, before }) => (table === 'edges' && !before ? [id] : [])))
  /** What other steps wrote to a record since. */
  const since = ({ table, id, rev }: Pick<Write, 'table' | 'id' | 'rev'>) =>
    writes(table, id).filter((other) => other.rev > rev && !own.has(other))
  const linked = (record: AnyRecord) => !('from' in record) || !!(doc.nodes[record.from.node] && doc.nodes[record.to.node])
  // Nothing of a record the undo deletes is kept, so `removes-edited` wins over `kept`.
  const conflict = (table: Table, id: string, kind: Conflict['kind']) => {
    const key = keyOf({ table, id })
    if (kind !== 'kept' || !conflicts.has(key)) conflicts.set(key, { table, id, kind })
  }
  for (const write of joined(changes, since).reverse()) {
    const { table, id } = write
    const stored = doc[table][id]
    const current = stored ?? (write.before && write.after ? write.shown : undefined)
    const [was, left] = ends(write)
    const versions = () => [left, ...since(write).flatMap(ends), current]
    const [before, after] = equal(current, left) ? [was, left] : restated([was, left], versions, restate)
    let next: AnyRecord | undefined
    /** Whether someone else's later value stands where the write put its own. */
    let stays = false
    // On a card that stays, a line of the step's own that it took away again is not put back.
    const gone = before && !after && !stored && 'from' in before && drawn.has(id) && rules.holds?.(before)
    if ((!before && stored && rules.holds?.(stored)) || gone) {
      next = stored
      stays = true
      conflict(table, id, 'held')
      refused.add(keyOf(write))
    } else if (!before || (!write.before && !stored)) {
      // The record ends up gone, whoever deleted it, so nothing of it stays. A step may have made it more than once: a redo
      // stores anew a line that went with the card at its other end.
      if (conflicts.get(keyOf(write))?.kind !== 'removes-edited') conflicts.delete(keyOf(write))
      refused.delete(keyOf(write))
      // Changes go back newest first, so `current` no longer holds the step's own later edits to this record.
      if (current && (write.edited || (!equal(current, after) && since(write).length > 0))) conflict(table, id, 'removes-edited')
    } else if (!current || !after) {
      next = current ?? (write.after ? undefined : before)
      stays = true
      if (!next) conflict(table, id, 'kept')
    } else if (refused.has(keyOf(write)) || !(equal(current, after) || portable(after, before, [current], basis))) {
      next = current
      conflict(table, id, 'kept')
      refused.add(keyOf(write))
    } else {
      const kept = () => {
        stays = true
        conflict(table, id, 'kept')
      }
      const clash = ({ theirs }: Clash) => (kept(), theirs)
      const words = ({ path }: Clash) => {
        // A redo wrote others' words with the step's, so they cannot be told by who wrote them.
        const text = write.edited ? undefined : texts.of(write, path)
        if (!text) return undefined
        const step = () => new Set(changes.flatMap((one) => (keyOf(one) === keyOf(write) ? revsOf(one) : [])))
        const rest = spoken.get(text) ?? { key: keyOf(write), path, words: text, ...text.without(step()) }
        spoken.set(text, rest)
        if (revsOf(write).some((rev) => rest.stay.has(rev))) kept()
        return rest.text
      }
      next = share(current, merge(after, before, current, { prose: prose(current), words, clash })) as AnyRecord
    }
    if (next && !linked(next)) {
      conflict(table, id, 'kept')
      continue
    }
    const changed = !equal(current, next)
    if (changed || !stays) taken.push({ write, from: current, to: next })
    if (!changed) continue
    if (table === 'nodes' && !next) {
      for (const edge of Object.values(doc.edges)) {
        if (edge.from.node !== id && edge.to.node !== id) continue
        doc = withRecord(doc, 'edges', edge.id, undefined)
        applied.push({ table: 'edges', id: edge.id, before: edge })
        const theirs = changes.some((one) => one.table === 'edges' && one.id === edge.id && one.edited)
        if (theirs || since({ table: 'edges', id: edge.id, rev: revsOf(write)[0]! }).length > 0)
          conflict('edges', edge.id, 'removes-edited')
      }
    }
    doc = withRecord(doc, table, id, next ? deepFreeze(next) : undefined)
    applied.push({ table, id, ...(stored ? { before: stored } : {}), ...(next ? { after: next } : {}) })
  }
  const steps = Map.groupBy(changes, keyOf)
  /** The deletions taken back of records that otherwise stay whole. */
  const undeleted: Taken[] = []
  for (const change of compact(applied)) {
    const { table, id, before: current, after: next } = change
    const step = steps.get(keyOf(change)) ?? []
    const [first, last] = [step[0], step.at(-1)]
    if (!next || !first || !last) continue
    const exact = !first.replaced && equal(next, first.before)
    if (!refused.has(keyOf(change)) && rules.canRestore?.(change, step) !== false && (exact || check([change], doc) === null)) continue
    // One the step deleted comes back as it was deleted: left as it is now, it would stay gone for good.
    const whole = current ?? (last.after ? undefined : (last.replaced ?? last.before))
    const stays = whole && linked(whole)
    if (stays && !current) undeleted.push({ write: last, to: whole })
    doc = withRecord(doc, table, id, stays ? whole : undefined)
    applied.push({ table, id, before: next, ...(stays ? { after: whole } : {}) })
    conflict(table, id, 'kept')
    refused.add(keyOf(change))
  }
  const made = compact(applied)
  const words = [...spoken.values()].filter(({ key }) => !refused.has(key))
  const told = refused.size > 0 || words.some(({ holds }) => holds) || changes.some((write) => write.shown && conflicts.has(keyOf(write)))
  return {
    outcome: made.length > 0 ? 'done' : told ? 'conflict' : 'nothing',
    // A record written and put back leaves an equal copy, which whoever compares documents would take for a change.
    doc: made.length > 0 ? doc : start,
    applied: made,
    conflicts: [...conflicts.values()],
    taken: [...undeleted, ...taken.filter(({ write }) => !refused.has(keyOf(write)))],
    words,
  }
}

/** What `replace` put back. */
export interface Replaced {
  doc: ProjectDocument
  applied: Change[]
  /** The writes of the step to the records it put back, by `keyOf`, by their revisions: nothing of them stands any more. */
  revs: ReadonlyMap<string, ReadonlySet<number>>
  /** The same for `rebase`: what others wrote after is to go back to what the step had replaced, and not to the step's. */
  taken: Taken[]
}

/**
 * Puts back in `doc`, the document an undo of `changes` leaves, what the step replaced in the `kept` records, whatever was
 * written there since: the values the undo let stand. A record that would be one its type cannot read stays.
 */
export function replace(doc: ProjectDocument, changes: Write[], kept: readonly Conflict[], rules: Rules): Replaced {
  const applied: Change[] = []
  const revs = new Map<string, ReadonlySet<number>>()
  const taken: Taken[] = []
  for (const { table, id, kind } of kept) {
    const current = doc[table][id]
    if (kind !== 'kept' || !current) continue
    const own = changes.filter((one) => one.table === table && one.id === id)
    let next = current
    for (const write of own.toReversed()) {
      const [before, after] = ends(write)
      if (before && after) next = share(next, merge(after, before, next, { clash: ({ mine }) => mine })) as AnyRecord
    }
    if (equal(current, next) || ('from' in next && rules.occupied(doc, next))) continue
    const change: Change = { table, id, before: current, after: next }
    const changed = withRecord(doc, table, id, deepFreeze(next))
    if (rules.canRestore?.(change, own) === false || rules.check([change], changed) !== null) continue
    doc = changed
    applied.push(change)
    revs.set(keyOf(change), new Set(own.flatMap(revsOf)))
    for (const write of own.toReversed()) {
      const [to, from] = ends(write)
      if (from && to) taken.push({ write, from, to })
    }
  }
  return { doc, applied, revs, taken }
}

/** What a write replaced and what it left. A record the document showed without holding it was there all the same. */
const ends = ({ before, after, shown }: Write) => [before ?? shown, after ?? shown] as const

/** The ends of a write, which say things as the first of `versions` does, said the way the last does if their type knows how. */
function restated(
  [before, after]: ReturnType<typeof ends>,
  versions: () => (AnyRecord | undefined)[],
  restate: Rules['restate'],
): ReturnType<typeof ends> {
  const anew = before && after && restate(after)
  if (!anew) return [before, after]
  return anew(
    [before, after],
    versions().filter((version) => version !== undefined),
  )
}

/**
 * Whether what made `to` of `from` can be done to these versions of the record too. All must be counted in the same for
 * values of both to go side by side, unless it changed nothing, as a write that stores a record as it was shown.
 */
const portable = (from: AnyRecord | undefined, to: AnyRecord, versions: (AnyRecord | undefined)[], basis: Rules['basis']): boolean => {
  const [first, ...others] = [from, to, ...versions].flatMap((record) => (record ? [basis(record)] : []))
  return equal(from, to) || others.every((other) => equal(other, first))
}

/** `value` with `text` in the place of the one at `path`, if there is one. */
function withText(value: unknown, [key, ...path]: readonly string[], text: string): unknown {
  if (key === undefined) return typeof value === 'string' ? text : value
  if (isItems(value)) return value.map((item) => (item.id === key ? withText(item, path, text) : item))
  return isPlainObject(value) && key in value ? { ...value, [key]: withText(value[key], path, text) } : value
}

/** `write` with its texts as they read once the words in `spoken` are taken back. */
function retold(write: Write, spoken: readonly TakenWords[]): Write {
  let [was, left] = ends(write)
  for (const { key, path, went, words } of spoken) {
    if (key !== keyOf(write) || ![...went].some((rev) => rev <= write.rev)) continue
    const texts = words.at(revsOf(write))
    was = share(was, withText(was, path, texts[0])) as typeof was
    left = share(left, withText(left, path, texts[1])) as typeof left
  }
  const { before, after, shown, replaced } = write
  // An unchanged history write still identifies the same work for the turn's name. A joined run can be temporary.
  if (was === (before ?? shown) && left === (after ?? shown) && Object.isFrozen(write)) return write
  return {
    ...write,
    ...(before ? { before: was, replaced: was === before ? replaced : (replaced ?? before) } : {}),
    ...(after ? { after: left } : {}),
    ...(shown && !(before && after) ? { shown: before ? left : was } : {}),
  }
}

/**
 * Takes out of the steps in `history`, in place, what an undo took back, so that undoing those later does not bring it
 * back: each write to one of its records since has what it replaced and what it left go back as the record itself did, and
 * its texts read as they do without the words that went. The undone step is among them, and what others had written over
 * stays of it. A write that no longer changes anything is dropped, and so are the later writes to a record the undo
 * deleted. One counted at another `basis` stays as it is, since it only ever goes back whole. When nothing is left of the
 * write that first stored a record, the next one becomes the first. Returns the writes of others it dropped with a record.
 */
export function rebase(history: HistoryEntry[], taken: readonly Taken[], spoken: readonly TakenWords[], rules: Rules): Carried[] {
  const { basis, restate, prose } = rules
  const writes = Map.groupBy(taken, ({ write }) => keyOf(write))
  const others = history.flatMap((entry) => entry.changes.filter((other) => writes.has(keyOf(other)))).sort((a, b) => a.rev - b.rev)
  /** What becomes of each of `others`; undefined for one that is dropped, or stands in the last of those joined with it. */
  const rewritten = new Map<Write, Write | undefined>(
    others.map((other) => {
      const { write: run = other } = writes.get(keyOf(other))!.find(({ write }) => revsOf(write).includes(other.rev)) ?? {}
      return [other, run.rev === other.rev ? retold(run, spoken) : undefined]
    }),
  )
  const dropped = new Map<Write, number>()
  for (const [key, same] of Map.groupBy(others, keyOf)) {
    const undone = new Set(writes.get(key)!.flatMap(({ write }) => revsOf(write)))
    for (const { write, from, to } of writes.get(key)!) {
      const since = same.flatMap((other) => (other.rev < write.rev ? [] : (rewritten.get(other) ?? [])))
      /** The record from the undo back to the write, as what stays of the writes since has it. */
      const versions = [from, ...since.flatMap(ends).reverse()]
      const without = (record: AnyRecord | undefined) => {
        if (!record || !from || !to) return equal(record, from) ? to : record
        if (from === to) return record
        const [put, was] = restated([to, from], () => versions.slice(0, versions.indexOf(record) + 1), restate)
        const theirs = (met: Clash) => met.theirs
        return share(record, merge(was, put, record, { prose: prose(record), words: theirs, clash: theirs })) as AnyRecord
      }
      let stores = !write.before
      for (const kept of same) {
        const other = rewritten.get(kept)
        if (!other || other.rev < write.rev) continue
        const own = kept.rev === write.rev
        if (!own && !stores && from === to) continue
        if (to && !own && !portable(from, to, [other.before, other.after], basis)) continue
        rewritten.set(kept, undefined)
        // One of a record that was gone already goes too, also the step's own: it stands again once that is made again.
        if (!to && (!from || !undone.has(kept.rev))) dropped.set(kept, write.rev)
        if (!to) continue
        const was = own ? ends(other)[0] : without(other.before)
        const put = { ...other, after: share(was, without(other.after)) as typeof was }
        if (was && equal(was, put.after)) continue
        const replaced = was === other.before ? other.replaced : (other.replaced ?? other.before)
        if (own) rewritten.set(kept, put)
        else if (!was && other.shown) rewritten.set(kept, { ...put, shown: without(other.shown) })
        else if (stores && other.after) rewritten.set(kept, { ...put, before: undefined, shown: was })
        else rewritten.set(kept, { ...put, before: was, replaced })
        stores = false
      }
    }
  }
  const carried = history.flatMap((step) =>
    step.changes.flatMap((write) => (dropped.has(write) ? { step, write, made: dropped.get(write)! } : [])),
  )
  for (const entry of history) {
    if (!entry.changes.some((write) => rewritten.has(write))) continue
    entry.changes = deepFreeze(entry.changes.flatMap((write) => (rewritten.has(write) ? (rewritten.get(write) ?? []) : [write])))
  }
  return carried
}

/**
 * Puts the writes `carried` by an undone step back in the steps of `history` they are of, now that its redo left `doc` and
 * is `again` in history, but for those to a record that was made anew without it. A step that had left stands where it did.
 */
export function restore(history: HistoryEntry[], again: HistoryEntry, carried: readonly Carried[], doc: ProjectDocument): void {
  const back = new Set(again.changes.flatMap((write) => (!write.before && write.after ? [keyOf(write)] : [])))
  const made = new Map(carried.map((one) => [keyOf(one.write), one.made]))
  // What others did to the record is in history again, so it needs no note of its own that they did.
  again.changes = again.changes.map((write) => {
    const rev = made.get(keyOf(write))
    if (rev === undefined || !back.has(keyOf(write))) return write
    const { edited: _, ...rest } = write
    return { ...rest, rev }
  })
  for (const { step: of, write } of carried) {
    if (!back.has(keyOf(write)) && doc[write.table][write.id]) continue
    const step = of.id === again.id ? again : of
    step.changes = [...step.changes, write].sort((a, b) => a.rev - b.rev)
  }
  for (const { step } of carried) {
    if (!step.changes.length || step.id === again.id || history.includes(step)) continue
    const later = history.findIndex((other) => lastOf(other) > lastOf(step))
    history.splice(later < 0 ? history.length : later, 0, step)
  }
  for (const step of [again, ...carried.map(({ step }) => step)]) deepFreeze(step.changes)
}

/**
 * Takes out of `doc` the records it stores for nobody any more: an undo took back what is in `taken`, no step in `undo`
 * has written the same record, and it holds just what the document shows there without it. Returns the document and the
 * records taken out. One the document would not show, because of others stored beside it since, stays.
 *
 * History learns of it in both cases. The steps in `redo` that wrote such a record find what is shown there
 * (`Write.shown`). And a step that added or removed another beside which this one is not shown by itself, as a second cut
 * beside the first, would have stored or removed this one too without the step taken back, so now it does.
 */
export function release(
  doc: ProjectDocument,
  taken: readonly Taken[],
  undo: HistoryEntry[],
  redo: HistoryEntry[],
  shown: Rules['shown'],
): { doc: ProjectDocument; released: Change[] } {
  const released: Change[] = []
  for (const { table, id, shown: first } of taken.map(({ write }) => write)) {
    const record = doc[table][id]
    const instead = record && shown(record, doc)
    if (!record || !(equal(record, first) || equal(record, instead))) continue
    const same = (write: Write) => write.table === table && write.id === id
    if (undo.some((entry) => entry.changes.some(same))) continue
    if (instead) {
      doc = withRecord(doc, table, id, undefined)
      released.push({ table, id, before: record })
    }
    const hides = ({ before, after }: Write) => {
      const other = before && after ? undefined : (before ?? after)
      return !!other && 'type' in other && !shown(record, { nodes: { [other.id]: other }, edges: {} })
    }
    for (const entry of [...undo, ...redo]) {
      const held = new Set(entry.changes.filter(same).map(({ rev }) => rev))
      const changes = entry.changes.flatMap((write): Write[] => {
        if (same(write)) return [{ ...write, shown: write.shown ?? record }]
        if (held.has(write.rev) || !hides(write)) return [write]
        held.add(write.rev)
        return [write, { table, id, rev: write.rev, ...(write.before ? { before: record } : { after: record }), shown: record }]
      })
      entry.changes = deepFreeze(changes)
    }
  }
  return { doc, released }
}
