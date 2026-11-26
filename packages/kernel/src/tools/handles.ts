/**
 * Short handles for the records an agent talks about: `p12` for a picture, `f3` for a frame, `r7` for a run, `t2` for a
 * task. A model copies a short handle reliably where it garbles a UUID, and each one says what it stands for. Handles
 * are made on first mention and keep their meaning for the actor's whole conversation with the project.
 */
import { z } from 'zod'
import { KernelError } from '../shared/rpc'

const KINDS = { p: 'picture', f: 'frame', r: 'run', t: 'task' } as const
export type HandleKind = keyof typeof KINDS

/** The JSON Schema keyword that marks a field as taking handles of a kind; kept out of the schemas a model is shown. */
export const HANDLE_KEYWORD = 'x-picreation-handle'

/** A tool input field that takes a handle of `kind`; the dispatcher hands the tool the id it stands for. */
export const handle = (kind: HandleKind) =>
  z.string().meta({ [HANDLE_KEYWORD]: kind, description: `A ${KINDS[kind]} handle such as ${kind}12` })

const SHAPE = /^([a-z])(\d+)$/

/** One actor's handles in one project, both ways. */
export class Handles {
  readonly #byId = new Map<string, string>()
  readonly #byHandle = new Map<string, string>()
  readonly #next: Record<HandleKind, number> = { p: 1, f: 1, r: 1, t: 1 }

  /** The handle of the `kind` with id `id`, the same one each time. */
  of(kind: HandleKind, id: string): string {
    const key = `${kind}:${id}`
    const known = this.#byId.get(key)
    if (known !== undefined) return known
    const made = `${kind}${this.#next[kind]++}`
    this.#byId.set(key, made)
    this.#byHandle.set(made, id)
    return made
  }

  /**
   * The id `value` stands for, given where a `kind` is wanted (`at` names the field). Anything else is refused in words
   * that tell the model how to get a right one.
   */
  id(kind: HandleKind, value: string, at: string): string {
    const shape = SHAPE.exec(value)
    if (!shape)
      throw new KernelError('invalid', `${at}: "${value}" is not a handle. Use the short handles tools return, such as ${kind}12.`)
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
}

type Schema = z.core.JSONSchema.JSONSchema

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * `value` with every field that `schema` marks with `HANDLE_KEYWORD` turned from handles into ids, before the value is
 * checked against the tool's own schema. It walks object properties, array items and the branches of `anyOf`, which
 * is how optional and nullable fields come out of zod.
 */
export function resolveHandles(schema: Schema | boolean, value: unknown, handles: Handles, at = 'input'): unknown {
  if (typeof schema === 'boolean') return value
  const kind = schema[HANDLE_KEYWORD]
  if (typeof kind === 'string' && kind in KINDS && typeof value === 'string') return handles.id(kind as HandleKind, value, at)
  if (Array.isArray(value) && schema.items !== undefined && !Array.isArray(schema.items)) {
    const items = schema.items
    return value.map((item, i) => resolveHandles(items, item, handles, `${at}[${i}]`))
  }
  if (isRecord(value) && schema.properties) {
    const properties = schema.properties
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const property = properties[key]
        return [key, property === undefined ? item : resolveHandles(property, item, handles, `${at}.${key}`)]
      }),
    )
  }
  const branch = schema.anyOf?.find((b) => typeof b !== 'boolean' && fits(b, value))
  return branch === undefined ? value : resolveHandles(branch, value, handles, at)
}

/** Whether `value` is of the JSON type `schema` names, so a branch of `anyOf` is followed only for values it can hold. */
function fits(schema: Schema, value: unknown): boolean {
  // Handles are strings, and only strings, arrays and objects can hold one.
  if (schema.type === 'string') return typeof value === 'string'
  if (schema.type === 'array') return Array.isArray(value)
  return schema.type === 'object' && isRecord(value)
}
