import { byId, isItems, isPlainObject, type AnyRecord, type Change } from './document'
import { stretch } from './merge'

/** Words that came into a text together: the write that put them there, and those that took them out. */
interface Piece {
  text: string
  by: number
  out: readonly number[]
}

/** What is left of a text once the writes of a step are taken back, as many of them as can be. */
export interface Remainder {
  text: string
  /** The writes that go. */
  went: ReadonlySet<number>
  /** The revisions of those that stay, as others have changed the same words since. */
  stay: ReadonlySet<number>
  /** Whether words of those that stay are still there. */
  holds: boolean
}

const NONE: ReadonlySet<number> = new Set()

/**
 * A text with every word ever written in it, each in its place also while it is not there. Three versions of a text do
 * not tell where one write's words are among those others wrote before and after them since, nor where they belong once
 * they were taken out. With this an undo takes out just them, and a redo puts them back where they were.
 *
 * A write goes by the revision it was made at. History knows it by another once it was undone or redone, that of the last
 * time (`#known`), and it does not stand while the number of times is odd.
 */
export class Words {
  #pieces: Piece[]
  /** The revisions of the undos and redos of each write that had any, oldest first. */
  readonly #turned = new Map<number, number[]>()
  /** The writes an undo or redo made itself, over the words of others. Taken back they are gone for good. */
  readonly #passing = new Set<number>()

  constructor(text: string) {
    this.#pieces = [{ text, by: 0, out: [] }]
  }

  /**
   * The text before and after what history knows as the writes `revs`, with nobody's between them, as it keeps it: of the
   * writes that stand now, each in the place of its last redo.
   */
  at(revs: readonly number[]): [before: string, after: string] {
    const last = Math.max(...revs)
    const text = (own: boolean) =>
      this.#text((write) => {
        const known = this.#known(write)
        return known <= last && this.#stands(write) !== (own && revs.includes(known))
      })
    return [text(true), text(false)]
  }

  #text(stands: (write: number) => boolean): string {
    return this.#pieces.flatMap((piece) => (isThere(piece, stands) ? piece.text : [])).join('')
  }

  /** Whether `write` stood at revision `at`, or would with the writes `back` undone or redone. */
  #stands(write: number, back = NONE, at = Infinity): boolean {
    const turned = this.#turned.get(write)
    return write <= at && (!turned || turned.filter((rev) => rev <= at).length % 2 === 0) !== back.has(write)
  }

  /** The revision history knows `write` by. */
  #known(write: number): number {
    return this.#turned.get(write)?.at(-1) ?? write
  }

  /** Takes in that write `rev`, of an undo or redo if `travels`, made `next` of the text. */
  write(rev: number, next: string, travels = false): void {
    if (travels) this.#passing.add(rev)
    const stands = (write: number) => this.#stands(write)
    const { start, end, text } = stretch(this.#text(stands), next)
    const pieces: Piece[] = []
    let at = 0
    /** Where the new words go: after those they stand in for, or right after what they follow. */
    let place = 0
    for (const piece of this.#pieces) {
      const length = isThere(piece, stands) ? piece.text.length : 0
      const [from, to] = [start, end].map((edge) => Math.min(Math.max(edge - at, 0), length)) as [number, number]
      const part = (first: number, last?: number, out = piece.out) => ({ ...piece, text: piece.text.slice(first, last), out })
      const parts = length ? [part(0, from), part(from, to, [...piece.out, rev]), part(to)] : [piece]
      for (const [i, one] of parts.entries()) {
        if (one.text) pieces.push(one)
        if (to > 0 && i === 1) place = pieces.length
      }
      at += length
    }
    if (text) pieces.splice(place, 0, { text, by: rev, out: [] })
    this.#pieces = pieces
  }

  /** The writes history knows as `revs`. */
  made(revs: ReadonlySet<number>): Set<number> {
    return new Set(this.#pieces.flatMap(({ by, out }) => [by, ...out]).filter((write) => revs.has(this.#known(write))))
  }

  /** What taking back what history knows as the writes `step` would leave of the text. */
  without(step: ReadonlySet<number>): Remainder {
    /** The first and the last piece each of them wrote or took out. */
    const places = new Map<number, [first: number, last: number]>()
    for (const [i, { by, out }] of this.#pieces.entries())
      for (const write of [by, ...out]) if (step.has(this.#known(write))) places.set(write, [places.get(write)?.[0] ?? i, i])
    const went = new Set<number>()
    // The newest first, and those that an undo or redo took at once go so again.
    for (const [rev, writes] of [...Map.groupBy(places.keys(), (write) => this.#known(write))].sort(([a], [b]) => b - a))
      for (const write of writes.filter((write) => !this.#changed(rev, places.get(write)!, went))) went.add(write)
    // Words the step both wrote and took out again are no part of what it did, so neither goes without the other.
    for (let size = -1; size !== went.size;) {
      size = went.size
      for (const { by, out } of this.#pieces) {
        const own = [by, ...out].filter((write) => places.has(write))
        if (!own.every((write) => went.has(write))) for (const write of own) went.delete(write)
      }
    }
    const stay = new Set([...places.keys()].flatMap((write) => (went.has(write) ? [] : this.#known(write))))
    const stands = (write: number) => this.#stands(write, went)
    const holds = stay.size > 0 && this.#pieces.some((piece) => stay.has(this.#known(piece.by)) && isThere(piece, stands))
    return { text: this.#text(stands), went, stay, holds }
  }

  /**
   * Whether others have changed the words from piece `first` to `last` since revision `rev`, or one of them has taken away
   * what stood on both sides of these. The writes `back` are the later ones of the same step, which go too.
   */
  #changed(rev: number, [first, last]: [number, number], back: ReadonlySet<number>): boolean {
    const then = (piece: Piece) => isThere(piece, (write) => this.#stands(write, NONE, rev))
    const now = (piece: Piece) => isThere(piece, (write) => this.#stands(write, back))
    if (this.#pieces.slice(first, last + 1).some((piece) => then(piece) !== now(piece))) return true
    const [before, after] = [this.#pieces.slice(0, first).findLast(then), this.#pieces.slice(last + 1).find(then)]
    if (!before || !after || now(before) || now(after)) return false
    /** The revisions at which a piece was taken away since. */
    const gone = ({ by, out }: Piece) =>
      [...out.filter((write) => this.#stands(write, back)), ...(this.#stands(by, back) ? [] : [by])]
        .map((write) => this.#known(write))
        .filter((known) => known > rev)
    const same = gone(after)
    return gone(before).some((known) => same.includes(known))
  }

  /**
   * The writes `went` are taken back at revision `at`: those that stood do not any more, and those undone stand again. What
   * an undo wrote over others' words is left out for good: the next undo of the same step may be told to keep them.
   */
  take(went: ReadonlySet<number>, at: number): void {
    const gone = new Set([...went].filter((write) => this.#passing.delete(write)))
    if (gone.size)
      this.#pieces = this.#pieces.flatMap((piece) =>
        gone.has(piece.by) ? [] : { ...piece, out: piece.out.filter((write) => !gone.has(write)) },
      )
    for (const write of went) if (!gone.has(write)) this.#turned.set(write, [...(this.#turned.get(write) ?? []), at])
  }
}

/** Whether the words of a piece are in the text while just the writes for which `stands` is true stand. */
const isThere = ({ by, out }: Piece, stands: (write: number) => boolean): boolean => stands(by) && !out.some(stands)

/** The words of each text of prose somebody has changed, by its record and the path to it. */
export class Texts {
  readonly #of = new Map<string, Map<string, Words>>()
  readonly #prose: (record: AnyRecord) => readonly string[] | undefined

  /** `prose` names the fields of a record that hold prose, as `MergeOptions.prose` does. */
  constructor(prose: (record: AnyRecord) => readonly string[] | undefined) {
    this.#prose = prose
  }

  of({ table, id }: Pick<Change, 'table' | 'id'>, path: readonly string[]): Words | undefined {
    return this.#of.get(`${table}:${id}`)?.get(path.join('\n'))
  }

  /** The words of every text of the record `key` (`keyOf`). */
  all(key: string): Words[] {
    return [...(this.#of.get(key)?.values() ?? [])]
  }

  /** Takes in that write `rev`, of an undo or redo if `travels`, made the record of `change` what it left. */
  write({ before, after, ...record }: Change, rev: number, travels: boolean): void {
    for (const [path, was, now] of this.#changed(before, after)) {
      const words = this.of(record, path) ?? (was === undefined ? undefined : new Words(was))
      // What is gone may come back, and then as it was.
      if (!words || now === undefined) continue
      words.write(rev, now, travels)
      const key = `${record.table}:${record.id}`
      const texts = this.#of.get(key) ?? new Map<string, Words>()
      this.#of.set(key, texts.set(path.join('\n'), words))
    }
  }

  #changed(before: AnyRecord | undefined, after: AnyRecord | undefined): [path: string[], was?: string, now?: string][] {
    const record = after ?? before
    const fields = record && this.#prose(record)
    return fields ? changed(before, after, fields) : []
  }
}

/** The texts in `fields` that two versions of a value hold differently, each with the path to it, an item by its id. */
function changed(was: unknown, now: unknown, fields: readonly string[], path: string[] = [], field = ''): [string[], string?, string?][] {
  if (was === now || !fields.some((prose) => `${prose}.`.startsWith(field && `${field}.`))) return []
  if (fields.includes(field)) {
    const [a, b] = [was, now].map((value) => (typeof value === 'string' ? value : undefined))
    return a === b ? [] : [[path, a, b]]
  }
  const [a, b] = [was, now].map((value) =>
    isItems(value) ? byId(value) : isPlainObject(value) ? new Map(Object.entries(value)) : new Map(),
  )
  const inner = isItems(was ?? now) ? field : undefined
  return [...new Set([...a!.keys(), ...b!.keys()])].flatMap((key: string) =>
    changed(a!.get(key), b!.get(key), fields, [...path, key], inner ?? (field ? `${field}.${key}` : key)),
  )
}
