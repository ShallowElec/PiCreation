/**
 * Short handles for the records an agent talks about: `p12` for a picture, `f3` for a frame, `x4` for a text, `n2` for a
 * note, `r7` for a run, `s5` for an edit step, `t2` for a task, `d4` for a provider draft. A model copies a short handle
 * reliably where it garbles a UUID, and each one says what it stands for. Handles are made on first mention and keep
 * their meaning for the actor's whole conversation with the project.
 */
import { equal, type Change, type NodeRecord, type ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { KernelError } from '../shared/rpc'
import { withOwn } from './fresh'

const KINDS = {
  p: 'picture',
  f: 'frame',
  x: 'text',
  n: 'note',
  r: 'run',
  s: 'edit step',
  t: 'task',
  d: 'provider draft',
  e: 'film episode',
  c: 'cut',
  h: 'shot',
  b: 'setting',
  v: 'version',
  m: 'material',
  a: 'media file',
  i: 'timeline item',
  j: 'film job',
  w: 'review',
} as const
export type HandleKind = keyof typeof KINDS

/** The JSON Schema keyword that marks a field as taking handles of a kind; kept out of the schemas a model is shown. */
export const HANDLE_KEYWORD = 'x-picreation-handle'

/** A tool input field that takes a handle of `kind`; the dispatcher hands the tool the id it stands for. */
export const handle = (kind: HandleKind) =>
  z.string().meta({ [HANDLE_KEYWORD]: kind, description: `A ${KINDS[kind]} handle such as ${kind}12` })

const SHAPE = /^([a-z])(\d+)$/

/**
 * One actor's handles in one project, both ways, and what the actor last read of each record: the revision, and of a
 * card what it held. A write is refused where it goes over what changed after that, so the actor never writes over what
 * it has not seen.
 */
export class Handles {
  readonly #byId = new Map<string, string>()
  readonly #byHandle = new Map<string, string>()
  readonly #next: Partial<Record<HandleKind, number>> = {}
  readonly #read = new Map<string, number>()
  readonly #seen = new Map<string, NodeRecord>()
  #base?: { read: ReadonlyMap<string, number>; seen: ReadonlyMap<string, NodeRecord> }
  #prefixes?: { rev: number; pages: Map<string, { end: number; version?: string }> }

  /** Draft writes update only this preview. Untouched records still use the actor's real reads. */
  previewReads(): Handles {
    const draft = new Handles()
    draft.#base = { read: this.#read, seen: this.#seen }
    return draft
  }

  /** The task slot recorded in the ledger survives a restart, unlike handles for in-memory work. */
  restoreTask(id: string, slot: number): void {
    const handle = `t${slot}`
    this.#byId.set(`t:${id}`, handle)
    this.#byHandle.set(handle, id)
    this.#next.t = Math.max(this.#next.t ?? 0, slot)
  }

  /** The handle of the `kind` with id `id`, the same one each time. */
  of(kind: HandleKind, id: string): string {
    const key = `${kind}:${id}`
    const known = this.#byId.get(key)
    if (known !== undefined) return known
    const next = (this.#next[kind] ?? 0) + 1
    this.#next[kind] = next
    const made = `${kind}${next}`
    this.#byId.set(key, made)
    this.#byHandle.set(made, id)
    return made
  }

  /** A catalogue argument may also be a literal id, including the agent's choice of id for a new edit step. */
  lookup(value: string): string | undefined {
    return this.#byHandle.get(value)
  }

  /**
   * The id `value` stands for, given where a `kind` is wanted (`at` names the field). Anything else is refused in words
   * that tell the model how to get a right one.
   */
  id(kind: HandleKind, value: string, at: string): string {
    const shape = SHAPE.exec(value)
    if (!shape) {
      const label = /^[\w-]{1,64}$/.test(value) ? `"${value}"` : 'This value'
      throw new KernelError('invalid', `${at}: ${label} is not a handle. Use the short handles tools return, such as ${kind}12.`)
    }
    const given = shape[1] as string
    if (given !== kind) {
      const what = given in KINDS ? `a ${KINDS[given as HandleKind]}` : 'no kind of record'
      throw new KernelError('invalid', `${at}: ${value} names ${what}, but a ${KINDS[kind]} handle (${kind}…) is wanted here.`)
    }
    const id = this.#byHandle.get(value)
    if (id === undefined)
      throw new KernelError(
        'invalid',
        `${at}: ${value} is not a ${KINDS[kind]} handle any tool has given. Look the ${KINDS[kind]} up again for its handle.`,
      )
    return id
  }

  /**
   * Notes that the actor has read the records `ids` of `document` as they were at revision `rev`: a tool showed what they
   * hold, or the actor just made them. Handing out a handle is not reading, since a message may name a record it does not show.
   */
  saw(ids: Iterable<string>, { rev, document }: { rev: number; document: ProjectDocument }): void {
    for (const id of ids) {
      this.#read.set(id, rev)
      const node = document.nodes[id]
      if (node) this.#seen.set(id, node)
      else this.#seen.delete(id)
    }
  }

  /** Interleaved chunks count as a read only when they cover the same selection from zero at one revision. */
  readThrough(rev: number, selection: readonly unknown[], start: number, next: number | undefined, version?: string): boolean {
    if (!start && next === undefined) return true
    if (this.#prefixes?.rev !== rev) this.#prefixes = { rev, pages: new Map() }
    const { pages } = this.#prefixes
    const key = JSON.stringify(selection)
    const page = pages.get(key)
    if (start && page && page.version !== version)
      throw new KernelError('conflict', 'The inspection changed. Start again at textOffset: 0.')
    const end = page?.version === version ? (page?.end ?? 0) : 0
    if (start > end) return false
    if (next !== undefined) {
      if (next > end) pages.set(key, { end: next, version })
      return false
    }
    pages.delete(key)
    return true
  }

  /** What the actor knows of card `id`: as it last read it, with what it wrote there since. */
  seen(id: string): NodeRecord | undefined {
    return this.#seen.get(id) ?? (this.#base && !this.#read.has(id) ? this.#base.seen.get(id) : undefined)
  }

  /** Whether card `id`, which is `now`, is as the actor knows it; one it never read is none but one nobody `wrote`. */
  knows(id: string, now: NodeRecord | undefined, wrote: number): boolean {
    const seen = this.seen(id)
    return seen ? equal(seen, now) : wrote === 0
  }

  /** The actor was told what card `id` holds, as far as `node` differs from what it knew of it. */
  told(id: string, node: NodeRecord): void {
    this.#seen.set(id, node)
  }

  /**
   * The actor itself made `changes` at revision `rev`. Of a card it knows it has seen those alone: what anyone else
   * changed of it since it was read stays unseen, and then it still counts as read before that. One it never read, as a
   * picture a frame carried along, is as it left it, and as unread as before (`knows`).
   */
  wrote(changes: readonly Change[], rev: number): void {
    for (const { table, id, before, after } of changes) {
      if (table === 'edges') this.#read.set(id, rev)
      else {
        const seen = this.seen(id)
        if (!before || !after) continue
        if (!seen || equal(seen, before)) this.#read.set(id, rev)
        if (seen) this.#seen.set(id, withOwn(seen, before as NodeRecord, after as NodeRecord))
      }
    }
  }

  /** The oldest revision at which the actor last read any of `ids`, or wrote it where it is a line. */
  readAt(ids: readonly string[]): number {
    // A record the actor never read counts as read before anything was written, so any change to it refuses the write.
    return Math.min(...ids.map((id) => this.#read.get(id) ?? this.#base?.read.get(id) ?? 0))
  }
}

type Schema = z.core.JSONSchema.JSONSchema
type Sub = Schema | boolean
type Path = (string | number)[]
interface Found {
  path: Path
  kind: HandleKind
  handle: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isKind = (kind: unknown): kind is HandleKind => typeof kind === 'string' && Object.hasOwn(KINDS, kind)

/**
 * `value` with every field that `schema` marks with `HANDLE_KEYWORD` turned from handles into ids, before the value is
 * checked against the tool's own schema. `schema` is the input as zod reads it (objects not closed for the model), so
 * of the branches of a union the first one the value fits is followed, as zod takes the first branch that parses.
 * Fitting looks at types, constants, required and extra fields, item counts, string patterns and the kind of a handle.
 * A string pattern can tell a displayed shot number from a raw id, which must not slip through a handle branch unchecked.
 */
export function resolveHandles(schema: Schema, value: unknown, handles: Pick<Handles, 'id'>): unknown {
  const found: Found[] = []
  visit(schema, schema, value, ['input'], found)
  // Collected first and set afterwards: two parts of an `allOf` may name the same field, which must resolve once.
  const box: Record<string, unknown> = { input: found.length > 0 ? structuredClone(value) : value }
  for (const { path, kind, handle } of found) {
    const at = path.map((key, i) => (typeof key === 'number' ? `[${key}]` : i === 0 ? key : `.${key}`)).join('')
    const id = handles.id(kind, handle, at)
    const parent = path.slice(0, -1).reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], box)
    ;(parent as Record<string | number, unknown>)[path.at(-1) as string | number] = id
  }
  return box.input
}

/**
 * The strings `value` holds where `schema` marks a handle of `kind`: once `resolveHandles` has run, the ids the call
 * names, each once.
 */
export function markedIds(schema: Schema, value: unknown, kind: HandleKind): string[] {
  const found: Found[] = []
  visit(schema, schema, value, ['input'], found)
  return [...new Set(found.filter((f) => f.kind === kind).map((f) => f.handle))]
}

function visit(root: Schema, schema: Sub, value: unknown, path: Path, found: Found[]): void {
  if (typeof schema === 'boolean') return
  const target = schema.$ref === undefined ? undefined : deref(root, schema.$ref)
  if (target !== undefined) visit(root, target, value, path, found)
  const kind = schema[HANDLE_KEYWORD]
  if (isKind(kind) && typeof value === 'string') found.push({ path, kind, handle: value })
  if (Array.isArray(value))
    value.forEach((item, i) => {
      const sub = itemSchema(schema, i)
      if (sub !== undefined) visit(root, sub, item, [...path, i], found)
    })
  if (isRecord(value))
    for (const [key, item] of Object.entries(value)) {
      const sub = propertySchema(schema, key)
      if (sub !== undefined) visit(root, sub, item, [...path, key], found)
    }
  for (const part of schema.allOf ?? []) visit(root, part, value, path, found)
  for (const branches of [schema.anyOf, schema.oneOf]) {
    // A string no branch takes as a handle (a raw id, `q9`) still follows the first branch it fits as a plain string,
    // so it is refused there instead of reaching the tool unresolved through a branch that is only `type: string`.
    const branch = branches?.find((b) => fits(root, b, value, true)) ?? branches?.find((b) => fits(root, b, value, false))
    if (branch !== undefined) visit(root, branch, value, path, found)
  }
}

const itemSchema = (schema: Schema, i: number): Sub | undefined =>
  schema.prefixItems?.[i] ?? (Array.isArray(schema.items) ? undefined : schema.items)

const propertySchema = (schema: Schema, key: string): Sub | undefined =>
  schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : schema.additionalProperties

/** The schema a local `$ref` names; zod writes only `#` and `#/$defs/<name>`. */
export function deref(root: Schema, ref: string): Sub | undefined {
  if (ref === '#') return root
  const name = ref.startsWith('#/$defs/') ? ref.slice('#/$defs/'.length) : undefined
  return name !== undefined && root.$defs && Object.hasOwn(root.$defs, name) ? root.$defs[name] : undefined
}

/**
 * Whether `value` has the structure `schema` asks for. With `kinds`, a handle field fits only a handle of its kind, so a
 * union of handle kinds, or of a handle and a word, follows the branch the string names, not the first string branch.
 */
function fits(root: Schema, schema: Sub, value: unknown, kinds: boolean): boolean {
  if (typeof schema === 'boolean') return schema
  const target = schema.$ref === undefined ? undefined : deref(root, schema.$ref)
  if (target !== undefined && !fits(root, target, value, kinds)) return false
  const kind = schema[HANDLE_KEYWORD]
  if (kinds && isKind(kind) && (typeof value !== 'string' || SHAPE.exec(value)?.[1] !== kind)) return false
  if (typeof value === 'string' && schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) return false
  if ('const' in schema && value !== schema.const) return false
  if (schema.enum && !schema.enum.some((option) => option === value)) return false
  if (schema.type !== undefined && ![schema.type].flat().some((type) => isOfType(type, value))) return false
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return false
    if (!value.every((item, i) => fitsIfAny(root, itemSchema(schema, i), item, kinds))) return false
  }
  if (isRecord(value)) {
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false
    if (!Object.entries(value).every(([key, item]) => fitsIfAny(root, propertySchema(schema, key), item, kinds))) return false
  }
  return (
    (schema.allOf ?? []).every((part) => fits(root, part, value, kinds)) &&
    (schema.anyOf?.some((branch) => fits(root, branch, value, kinds)) ?? true) &&
    (schema.oneOf?.some((branch) => fits(root, branch, value, kinds)) ?? true)
  )
}

const fitsIfAny = (root: Schema, schema: Sub | undefined, value: unknown, kinds: boolean) =>
  schema === undefined || fits(root, schema, value, kinds)

const isOfType = (type: string, value: unknown): boolean =>
  type === 'null'
    ? value === null
    : type === 'integer'
      ? Number.isInteger(value)
      : type === 'array'
        ? Array.isArray(value)
        : type === 'object'
          ? isRecord(value)
          : typeof value === type

const named = (child: unknown) => (isRecord(child) ? Object.entries(child) : undefined)
const listed = (child: unknown) => (Array.isArray(child) ? child.map((sub, i): [string, unknown] => [String(i), sub]) : undefined)

/** The keywords whose subschemas `resolveHandles` follows, each to its subschemas by name, when in the shape it follows. */
const FOLLOWED: Record<string, (child: unknown) => [string, unknown][] | undefined> = {
  properties: named,
  $defs: named,
  additionalProperties: (child) => [['', child]],
  items: (child) => (Array.isArray(child) ? undefined : [['', child]]),
  prefixItems: listed,
  allOf: listed,
  anyOf: listed,
  oneOf: listed,
}

const marks = (node: unknown): boolean =>
  Array.isArray(node) ? node.some(marks) : isRecord(node) && (HANDLE_KEYWORD in node || Object.values(node).some(marks))

/**
 * Where `schema` marks a handle that `resolveHandles` would not reach, as a JSON pointer, or undefined when it reaches
 * them all. A tool with such a field must be refused: a handle there would reach the tool unresolved, as if an id.
 */
export function unreachedHandle(schema: Schema, root: Schema = schema, at = '#'): string | undefined {
  const kind = schema[HANDLE_KEYWORD]
  if (kind !== undefined && !isKind(kind)) return `${at}/${HANDLE_KEYWORD}`
  if (schema.$ref !== undefined && deref(root, schema.$ref) === undefined) return `${at}/$ref`
  for (const [key, child] of Object.entries(schema)) {
    if (key === HANDLE_KEYWORD) continue
    const subs = Object.hasOwn(FOLLOWED, key) ? FOLLOWED[key]?.(child) : undefined
    if (subs === undefined) {
      if (marks(child)) return `${at}/${key}`
      continue
    }
    for (const [name, sub] of subs) {
      const found = isRecord(sub) ? unreachedHandle(sub, root, name === '' ? `${at}/${key}` : `${at}/${key}/${name}`) : undefined
      if (found !== undefined) return found
    }
  }
  return undefined
}
