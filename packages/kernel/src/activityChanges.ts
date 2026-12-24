/** What an entry of 活动 says of changes and arguments: the names of cards, the fields that changed and their values, cut short. */
import { equal, type Change, type EdgeRecord, type NodeRecord, type ProjectDocument } from '@picreation/core'
import type { z } from 'zod'
import type { ActivityChange, ActivityEntry, ActivityValue } from './shared/activity'
import { filmName, filmPlace } from './shared/film'
import { readImage, RECIPE_TITLES, shownResult, stillOf } from './shared/image'
import { deref } from './tools/handles'

/** The longest text kept whole, and what is kept of a longer one at each end. */
const LONG = 160
const HEAD = 100
const TAIL = 40
/** The most changes one entry holds, and items of a list in a call's arguments. */
const MOST = 40

/** Takes the paths, keys and tokens out of a text (`ActivityOptions.cut`): before it is cut short, as half a key is not known for one. */
type Cut = (text: string) => string

function short(given: string, cut: Cut): { text: string; length?: number } {
  const text = cut(given)
  return text.length <= LONG ? { text } : { text: `${text.slice(0, HEAD)}…${text.slice(-TAIL)}`, length: text.length }
}

/** A value of a param as it is kept: words and numbers, and of anything larger only that it changed. */
function valueOf(value: unknown, cut: Cut): ActivityValue | undefined {
  if (typeof value === 'string') return short(value, cut)
  return typeof value === 'number' || typeof value === 'boolean' ? { value } : undefined
}

const pictureOf = (node: NodeRecord | undefined): ActivityValue | undefined => {
  const p = readImage(node)
  const result = p && shownResult(p)
  const asset = result && stillOf(result)
  return asset === undefined || !asset ? undefined : { asset }
}

/** The name people know record `id` by, in `document` or as `was` when it is gone from there. */
export function nameOf(document: ProjectDocument, id: string, was?: NodeRecord): string {
  const node = document.nodes[id] ?? was
  if (filmPlace(id)) return filmName(document.nodes[id] || !was ? document.nodes : { ...document.nodes, [id]: was }, id)
  const name = node?.params['name']
  return typeof name === 'string' ? name : ''
}

/** `field` of `before` and `after` where they differ. */
function differs(node: string, field: string, before: unknown, after: unknown, cut: Cut): ActivityChange[] {
  if (equal(before, after)) return []
  const [was, is] = [valueOf(before, cut), valueOf(after, cut)]
  return [{ node, field, ...(was ? { before: was } : {}), ...(is ? { after: is } : {}) }]
}

function nodeChanges(id: string, before: NodeRecord | undefined, after: NodeRecord | undefined, cut: Cut): ActivityChange[] {
  const [was, is] = [pictureOf(before), pictureOf(after)]
  if (!before || !after) return [{ node: id, field: 'card', ...(was ? { before: was } : {}), ...(is ? { after: is } : {}) }]
  const [old, now] = [readImage(before), readImage(after)]
  const picture = equal(was, is) ? [] : [{ node: id, field: 'picture', ...(was ? { before: was } : {}), ...(is ? { after: is } : {}) }]
  const recipe = Object.keys(old && now ? RECIPE_TITLES : {}).flatMap((key) =>
    differs(id, `recipe.${key}`, old!.recipe?.[key as keyof typeof RECIPE_TITLES], now!.recipe?.[key as keyof typeof RECIPE_TITLES], cut),
  )
  const own = [...new Set([...Object.keys(before.params), ...Object.keys(after.params)])]
    // Said above, or by the picture it shows.
    .filter((key) => !(old && ['recipe', 'results', 'current', 'outputs'].includes(key)))
    .flatMap((key) => differs(id, key, before.params[key], after.params[key], cut))
  return [...picture, ...recipe, ...own, ...(equal(before.position, after.position) ? [] : [{ node: id, field: 'position' }])]
}

/** What `changes` of a document that is `document` now changed, field by field, and the records they are of by name. */
export function changesOf(changes: readonly Change[], document: ProjectDocument, cut: Cut): Pick<ActivityEntry, 'targets' | 'changes'> {
  const names = new Map<string, string>()
  const found = changes.flatMap(({ table, id, before, after }): ActivityChange[] => {
    if (table === 'nodes') {
      const [was, is] = [before as NodeRecord | undefined, after as NodeRecord | undefined]
      names.set(id, nameOf(document, id, is ?? was))
      return nodeChanges(id, was, is, cut)
    }
    const [was, is] = [before as EdgeRecord | undefined, after as EdgeRecord | undefined]
    const edge = (is ?? was)!
    if (!names.has(edge.to.node)) names.set(edge.to.node, nameOf(document, edge.to.node))
    const from = (e: EdgeRecord) => ({ text: nameOf(document, e.from.node) })
    return [
      { node: edge.to.node, field: `input.${edge.to.port}`, ...(was ? { before: from(was) } : {}), ...(is ? { after: from(is) } : {}) },
    ]
  })
  return { targets: [...names].map(([id, name]) => ({ id, name })), changes: found }
}

/** `changes` with `later` ones of the same entry: a field keeps the value it had first and gets the one it has now. */
export function joined(changes: readonly ActivityChange[], later: readonly ActivityChange[]): ActivityChange[] {
  const all = [...changes]
  for (const change of later) {
    const at = all.findIndex((c) => c.node === change.node && c.field === change.field)
    if (at < 0) all.push(change)
    else {
      const { after: _was, ...first } = all[at]!
      all[at] = { ...first, ...(change.after === undefined ? {} : { after: change.after }) }
    }
  }
  return all
}

/** `changes` as an entry holds them, which says how many it leaves out. */
export const atMost = (changes: ActivityChange[]): Pick<ActivityEntry, 'changes' | 'more'> => ({
  ...(changes.length ? { changes: changes.slice(0, MOST) } : {}),
  ...(changes.length > MOST ? { more: changes.length - MOST } : {}),
})

/** The words in the name of a field that holds a secret, whatever tool declares it, and such words written as part of one. */
const SECRET = new Set(['auth', 'bearer', 'jwt', 'otp', 'pass', 'passcode', 'pin', 'pwd', 'sig', 'signature'])
const SECRET_IN = /token|secret|passw|passphrase|credential|authori[sz]ation|cookie|(?:api|access|private|licen[cs]e)key/
/** What stands before the `key` that is none to anything. */
const PLAIN_KEY = new Set(['cache', 'foreign', 'group', 'idempotency', 'primary', 'public', 'sort'])
/** The fields that name what a `value` beside them is, as in a list of headers. */
const NAMES = ['name', 'key', 'header', 'field']

/** Whether a field or header called `name` holds a secret: `apiKey`, `hf_key`, `X-Auth-Token`, `passphrase`. */
function isSecret(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
  const key = /^keys?$/.test(words.at(-1) ?? '') && !PLAIN_KEY.has(words.at(-2) ?? '')
  return key || words.some((word) => SECRET.has(word)) || SECRET_IN.test(words.join(''))
}

/** Whether field `key` of `value` is to be left out: never a number or a switch, which are no secrets, as `maxTokens` is none. */
function hides(value: Record<string, unknown>, key: string): boolean {
  if (typeof value[key] === 'number' || typeof value[key] === 'boolean') return false
  if (key === 'value') return NAMES.some((name) => typeof value[name] === 'string' && isSecret(value[name]))
  return isSecret(key) && !(key === 'key' && 'value' in value)
}

type Schema = z.core.JSONSchema.JSONSchema

/**
 * The arguments `value` a model gave a tool whose input is `schema`, as an entry keeps them: only the fields that schema
 * declares, each text cut short, and of a secret one that it was there.
 */
export function declared(root: Schema, value: unknown, cut: Cut, schema: z.core.JSONSchema._JSONSchema = root): unknown {
  if (typeof schema === 'boolean') return undefined
  const target = schema.$ref === undefined ? undefined : deref(root, schema.$ref)
  const branches = [target, ...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])].filter((s) => s !== undefined)
  if (typeof value === 'string') return schema.type === undefined && !branches.length ? undefined : short(value, cut).text
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) {
    const items = [schema, ...branches].find((s) => typeof s === 'object' && s.items !== undefined)
    const of = typeof items === 'object' && !Array.isArray(items.items) ? items.items : undefined
    if (of !== undefined) return value.slice(0, MOST).map((v) => declared(root, v, cut, of))
    return undefined
  }
  const kept: Record<string, unknown> = {}
  for (const branch of branches) Object.assign(kept, declared(root, value, cut, branch))
  for (const [key, of] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(value, key)) continue
    const given = value as Record<string, unknown>
    const read = hides(given, key) ? '••••' : declared(root, given[key], cut, of)
    if (read !== undefined) kept[key] = read
  }
  return kept
}

/** The value of a setting, which 撤销 puts back; `cut` says what may be kept of its texts, and one that loses any is words alone. */
export function settingValue(value: unknown, cut: Cut): ActivityValue | undefined {
  if (value === undefined) return undefined
  const text = JSON.stringify(value)
  if (text.length <= 2_000 && cut(text) === text) return { value }
  return typeof value === 'string' ? short(value, cut) : undefined
}
