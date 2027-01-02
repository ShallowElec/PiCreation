/** What an entry of 活动 says of changes and arguments: the names of cards, the fields that changed and their values, cut short. */
import { equal, type Change, type EdgeRecord, type NodeRecord, type ProjectDocument } from '@picreation/core'
import type { z } from 'zod'
import { joined, type ActivityChange, type ActivityEntry, type ActivityValue } from './shared/activity'
import { PIA, PRIVATE_TURN } from './shared/agent'
import { filmName, filmPlace } from './shared/film'
import { cardTitle, readImage, RECIPE_TITLES, shownResult } from './shared/image'
import { kindOf, stillOf } from './shared/media'
import { cardSettings } from './shared/shotPlaces'
import { countWords, standingOf } from './shared/turnCounts'
import { deref } from './tools/handles'

/** The longest text kept whole, and what is kept of a longer one at each end. */
const LONG = 160
const HEAD = 100
const TAIL = 40
/** The same for a text of the project that was changed, which people compare word by word: most prompts are kept whole. */
const COMPARED = 2000
/** The most changes one entry holds, but for the cards that came and went, and items of a list in a call's arguments. */
const MOST = 40

/** Takes the paths, keys and tokens out of a text (`ActivityOptions.cut`): before it is cut short, as half a key is not known for one. */
type Cut = (text: string) => string

function short(given: string, cut: Cut): { text: string; length?: number } {
  const text = cut(given)
  return text.length <= LONG ? { text } : { text: `${text.slice(0, HEAD)}…${text.slice(-TAIL)}`, length: text.length }
}

/** Both sides of a changed text as they are kept: of long ones what is from just before the first difference. */
function compared(texts: [string, string?], most = COMPARED): { text: string; length?: number }[] {
  const [was, is = ''] = texts
  let same = 0
  while (same < was.length && was[same] === is[same]) same++
  const from = texts.some((text = '') => text.length > most) ? Math.max(0, same - HEAD) : 0
  return texts.map((text = '') => {
    const kept = `${from ? '…' : ''}${text.slice(from, from + most)}${text.length > from + most ? '…' : ''}`
    return kept === text ? { text } : { text: kept, length: text.length }
  })
}

/** `entry` with its changed texts no longer than any other, for where many are given at once: each with the length it had. */
export function briefly<E extends Pick<ActivityEntry, 'changes'>>(entry: E): E {
  const changes = entry.changes?.map((change) => {
    const { before, after } = change
    const texts = [before, after].flatMap((value) => (value && 'text' in value ? value : []))
    if (!texts.some(({ text }) => text.length > LONG)) return change
    const [first, second] = texts.map(({ text }) => text)
    const short = compared([first!, second], LONG)
    const brief = (value: ActivityValue | undefined): ActivityValue | undefined => {
      const at = texts.findIndex((text) => text === value)
      const { length = short[at]?.length } = texts[at] ?? {}
      return at < 0 ? value : { text: short[at]!.text, ...(length === undefined ? {} : { length }) }
    }
    const [was, is] = [brief(before), brief(after)]
    return { ...change, ...(was ? { before: was } : {}), ...(is ? { after: is } : {}) }
  })
  return changes ? { ...entry, changes } : entry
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
  return asset ? { asset } : undefined
}

/** What card `node` shows: its file, and the value it is kept as, which for a sound or a video without a still is only that there is one. */
export function shownOn(node: NodeRecord | undefined): { file: string; value: ActivityValue; still: boolean } | undefined {
  const p = readImage(node)
  const result = p && shownResult(p)
  return result ? { file: result.asset, value: pictureOf(node) ?? { value: true }, still: kindOf(result) === 'image' } : undefined
}

/** That card `node` shows `is` now and not `was`. */
export function pictureChange(node: string, was: ReturnType<typeof shownOn>, is: ReturnType<typeof shownOn>): ActivityChange[] {
  if (was?.file === is?.file) return []
  return [
    {
      ...{ node, field: 'picture' },
      ...(was && { before: was.value }),
      ...(is && { after: is.value, ...(is.still && { still: true as const }) }),
    },
  ]
}

/** Whether the card is a picture: it shows a still, or with nothing made yet makes one. */
function isStill(node: NodeRecord | undefined): boolean {
  const p = readImage(node)
  const shown = p && shownResult(p)
  return !!p && (shown ? kindOf(shown) : (p.recipe?.output ?? 'image')) === 'image'
}

/** The name people know record `id` by, in `document` or as `was` when it is gone from there. */
export function nameOf(document: ProjectDocument, id: string, was?: NodeRecord): string {
  const node = document.nodes[id] ?? was
  if (filmPlace(id)) return filmName(document.nodes[id] || !was ? document.nodes : { ...document.nodes, [id]: was }, id)
  const p = readImage(node)
  const name = p ? cardTitle(document, p) : node?.params['name']
  return typeof name === 'string' ? name : ''
}

/** `field` of `before` and `after` where they differ. */
function differs(node: string, field: string, before: unknown, after: unknown, cut: Cut): ActivityChange[] {
  if (equal(before, after)) return []
  const [was, is] =
    typeof before === 'string' && typeof after === 'string'
      ? compared([cut(before), cut(after)])
      : [before, after].map((value) => (typeof value === 'string' ? compared([cut(value)])[0] : valueOf(value, cut)))
  return [{ node, field, ...(was ? { before: was } : {}), ...(is ? { after: is } : {}) }]
}

/**
 * Which settings of the film picture `id` goes by where it was given its own or had one taken off, by the names they have
 * in `document`; where these are the same, as when one went on to its newer version, only that it changed.
 */
function castChanges(id: string, before: NodeRecord, after: NodeRecord, document: ProjectDocument, cut: Cut): ActivityChange[] {
  if (['cast', 'castOut'].every((key) => equal(before.params[key], after.params[key]))) return []
  const [was, is] = [before, after].map(({ params }) =>
    cardSettings(document.nodes, params)
      .map(({ name }) => name)
      .join('、'),
  )
  const changed = differs(id, 'cast', was || undefined, is || undefined, cut)
  return changed.length ? changed : [{ node: id, field: 'cast' }]
}

/** What a picture's card holds that is said otherwise, by the picture it shows, or nobody chose. */
const UNSAID = ['recipe', 'results', 'current', 'outputs', 'cast', 'castOut', 'lastWords', 'shotSince']

function nodeChanges(
  id: string,
  before: NodeRecord | undefined,
  after: NodeRecord | undefined,
  document: ProjectDocument,
  cut: Cut,
): ActivityChange[] {
  const [was, is] = [pictureOf(before), pictureOf(after)]
  // With no picture there is still a side the card was on, which says whether it came or went.
  if (!before || !after)
    return [
      {
        ...{ node: id, field: 'card' },
        ...(before && { before: was ?? { value: true } }),
        ...(after && { after: is ?? { value: true }, ...(isStill(after) && { still: true as const }) }),
      },
    ]
  const [old, now] = [readImage(before), readImage(after)]
  const picture = pictureChange(id, shownOn(before), shownOn(after))
  const recipe = Object.keys(old && now ? RECIPE_TITLES : {}).flatMap((key) =>
    differs(id, `recipe.${key}`, old!.recipe?.[key as keyof typeof RECIPE_TITLES], now!.recipe?.[key as keyof typeof RECIPE_TITLES], cut),
  )
  const own = [...new Set([...Object.keys(before.params), ...Object.keys(after.params)])]
    .filter((key) => !(old && UNSAID.includes(key)))
    .flatMap((key) => differs(id, key, before.params[key], after.params[key], cut))
  const cast = old && now ? castChanges(id, before, after, document, cut) : []
  return [...picture, ...recipe, ...cast, ...own, ...(equal(before.position, after.position) ? [] : [{ node: id, field: 'position' }])]
}

/** A shot or timeline item to mark on the page. Its record is still the target for undo and for the history. */
function changedPiece(was: NodeRecord | undefined, now: NodeRecord | undefined): string | undefined {
  if (!now || (now.type !== 'story' && now.type !== 'cut')) return
  const lists = now.type === 'story' ? ['shots'] : ['captions', 'sounds', 'clips']
  for (const key of lists) {
    const after = now.params[key]
    const before = was?.params[key]
    if (!Array.isArray(after) || after === before) continue
    const item = after.find((one, index) => !Array.isArray(before) || !equal(one, before[index]))
    if (typeof item?.id === 'string') return item.id
  }
}

/** What `changes` did to the records of `document`, of which runs drew `redrawn` anew, in a few words, the most first; undefined where they left nothing to count. */
export function turnWords(changes: readonly Change[], document: ProjectDocument, redrawn?: ReadonlySet<string>): string | undefined {
  const fields = joined([], changesOf(changes, document, (text) => text).changes ?? [])
  const records = [...Map.groupBy(fields, ({ node }) => node ?? '')].flatMap(([id, all]) => {
    const standing = standingOf(all)
    return standing ? [{ id, ...standing, redrawn: redrawn?.has(id) }] : []
  })
  return (
    countWords(records)
      .sort(([a], [b]) => b - a)
      .slice(0, 2)
      .map(([, text]) => text)
      .join('，') || undefined
  )
}

/** A turn can lose part of its work or gain a late picture. Remember the order of its immutable writes, not their contents. */
export class TurnName {
  readonly redrawn = new Set<string>()
  label?: string
  #named?: { order: WeakMap<Change, number>; count: number; drawn: number; text: string }

  of(changes: readonly Change[], document: ProjectDocument): string | undefined {
    if (this.label === undefined || this.label === PRIVATE_TURN || !changes.length) return this.label
    const named = this.#named
    if (named && named.count === changes.length && named.drawn === this.redrawn.size && changes.every((c, i) => named.order.get(c) === i))
      return named.text
    const words = turnWords(changes, document, this.redrawn)
    const text = words ? `${PIA}${words}` : this.label
    // Lines and cast changes compare names read from other records, which may have changed independently.
    const independent = changes.every(({ table, before, after }) => {
      if (table !== 'nodes') return false
      if (!before || !after || !('params' in before) || !('params' in after)) return true
      return before.params.cast === after.params.cast && before.params.castOut === after.params.castOut
    })
    if (independent) {
      const order = new WeakMap<Change, number>()
      changes.forEach((change, i) => order.set(change, i))
      this.#named = { order, count: changes.length, drawn: this.redrawn.size, text }
    }
    return text
  }
}

/** What `changes` of a document that is `document` now changed, field by field, and the records they are of by name. */
export function changesOf(changes: readonly Change[], document: ProjectDocument, cut: Cut): Pick<ActivityEntry, 'targets' | 'changes'> {
  const targets = new Map<string, NonNullable<ActivityEntry['targets']>[number]>()
  // In a paste, a line can precede its source in the compacted changes and neither card exists in the document yet.
  for (const { table, id, before, after } of changes) {
    if (table === 'nodes') {
      const [was, is] = [before as NodeRecord | undefined, after as NodeRecord | undefined]
      const piece = changedPiece(was, is)
      targets.set(id, { id, name: nameOf(document, id, is ?? was), ...(piece && { piece }) })
    } else {
      const to = ((after ?? before) as EdgeRecord).to.node
      if (!targets.has(to)) targets.set(to, { id: to, name: nameOf(document, to) })
    }
  }
  const from = (e: EdgeRecord) => short(targets.get(e.from.node)?.name ?? nameOf(document, e.from.node), cut)
  const found = changes.flatMap(({ table, id, before, after }): ActivityChange[] => {
    if (table === 'nodes') return nodeChanges(id, before as NodeRecord | undefined, after as NodeRecord | undefined, document, cut)
    const [was, is] = [before as EdgeRecord | undefined, after as EdgeRecord | undefined]
    const edge = (is ?? was)!
    return [
      {
        node: edge.to.node,
        field: `input.${edge.to.port}`,
        line: id,
        ...(was ? { before: from(was) } : {}),
        ...(is ? { after: from(is) } : {}),
      },
    ]
  })
  return { targets: [...targets.values()], changes: found }
}

/**
 * `changes` as an entry holds them, which says how many it leaves out: never that a card came or went, which nothing else
 * of the entry says, and moves before all else.
 */
export function atMost(changes: ActivityChange[]): Pick<ActivityEntry, 'changes' | 'more'> {
  const isMove = ({ field }: ActivityChange) => field === 'position'
  let room = MOST
  let left = Math.max(0, MOST - changes.filter((change) => change.field !== 'card' && !isMove(change)).length)
  const kept = changes.filter((change) => change.field === 'card' || (isMove(change) ? left-- : room--) > 0)
  return { ...(kept.length && { changes: kept }), ...(changes.length > kept.length && { more: changes.length - kept.length }) }
}

/** The words in the name of a field that holds a secret, whatever tool declares it, and such words written as part of one. */
const SECRET = new Set(['auth', 'bearer', 'jwt', 'otp', 'pass', 'passcode', 'pin', 'pwd', 'sig', 'signature'])
const SECRET_IN = /token|secret|passw|passphrase|credential|authori[sz]ation|cookie|passkey|密码|令牌|(?:api|access|private|licen[cs]e)key/
/** What stands before the `key` that is none to anything. */
const PLAIN_KEY = new Set(['cache', 'foreign', 'group', 'idempotency', 'primary', 'public', 'sort'])
/** The fields that name what a `value` beside them is, as in a list of headers. */
const NAMES = ['name', 'key', 'header', 'field']

/** Whether a field or header called `name` holds a secret: `apiKey`, `hf_key`, `X-Auth-Token`, `passphrase`. */
export function isSecret(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
  const key = /^keys?$/.test(words.at(-1) ?? '') && !PLAIN_KEY.has(words.at(-2) ?? '')
  return key || words.some((word) => SECRET.has(word)) || SECRET_IN.test(words.join(''))
}

/** Whether `value` is a number or a switch, which are no secrets. */
const isPlain = (value: unknown): boolean => typeof value === 'number' || typeof value === 'boolean'
/** Whether `value` is the name of a secret, as `--api-key` is, and no sentence that has such a word. */
const namesSecret = (value: unknown): boolean => typeof value === 'string' && !/\s/.test(value) && isSecret(value)

/**
 * Whether field `key` of `value` is to be left out, by its name or by what the one other field names: never a number or
 * a switch, which are no secrets, as `maxTokens` is none.
 */
function hides(value: Record<string, unknown>, key: string): boolean {
  if (isPlain(value[key])) return false
  const others = Object.keys(value).filter((other) => other !== key)
  if (others.length === 1 && namesSecret(value[others[0]!])) return true
  if (key === 'value') return NAMES.some((name) => namesSecret(value[name]))
  return isSecret(key) && !(key === 'key' && 'value' in value)
}

type Schema = z.core.JSONSchema.JSONSchema

/** `schema` and all it refers to or has a value be one of, each once. */
export function branchesOf(root: Schema, schema: z.core.JSONSchema._JSONSchema, found = new Set<Schema>()): Set<Schema> {
  if (typeof schema === 'boolean' || found.has(schema)) return found
  found.add(schema)
  const target = schema.$ref === undefined ? undefined : deref(root, schema.$ref)
  for (const branch of [target, ...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])])
    if (branch !== undefined) branchesOf(root, branch, found)
  return found
}

const HIDDEN = '••••'

/** Tells `hidden` each text and number in `value`, which an entry says no more of than that it was there. */
function hide(value: unknown, hidden: Set<string>): typeof HIDDEN {
  if (typeof value === 'string' || typeof value === 'number') hidden.add(String(value))
  else if (typeof value === 'object' && value !== null) for (const each of Object.values(value)) hide(each, hidden)
  return HIDDEN
}

/**
 * The arguments `value` a model gave a tool whose input is `schema`, as an entry keeps them: only the fields that schema
 * declares, each text cut short, and of a secret one that it was there. `hidden` gets the secrets, for `without`. One is
 * known by its name, or by the schema, which marks it `writeOnly`.
 */
export function declared(
  root: Schema,
  value: unknown,
  cut: Cut,
  hidden: Set<string>,
  schema: z.core.JSONSchema._JSONSchema = root,
): unknown {
  const branches = [...branchesOf(root, schema)]
  if (branches.some((s) => s.writeOnly === true)) return hide(value, hidden)
  if (typeof value === 'string') return branches.length > 1 || branches[0]?.type !== undefined ? short(value, cut).text : undefined
  if (!branches.length) return undefined
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) {
    const of = branches.find((s) => s.items !== undefined)?.items
    if (of === undefined || Array.isArray(of)) return undefined
    const read = (v: unknown, i: number) =>
      namesSecret(value[i - 1]) && !isPlain(v) ? hide(v, hidden) : declared(root, v, cut, hidden, of)
    return value.map(read).slice(0, MOST)
  }
  const kept: Record<string, unknown> = {}
  const given = value as Record<string, unknown>
  // Also of a field the schema does not declare, as in a record of headers: an error may repeat it.
  for (const key of Object.keys(given)) if (hides(given, key)) hide(given[key], hidden)
  for (const [key, of] of branches.flatMap((s) => Object.entries(s.properties ?? {}))) {
    if (!Object.hasOwn(given, key) || kept[key] === HIDDEN) continue
    const read = hides(given, key) ? HIDDEN : declared(root, given[key], cut, hidden, of)
    if (read !== undefined) kept[key] = read
  }
  return kept
}

/** `text` without the secrets in `hidden`, as they are or as an address or JSON spells them; one or two letters are none. */
export function without(text: string, hidden: ReadonlySet<string>): string {
  const spelled = [...hidden].flatMap((v) => [v, v.trim(), JSON.stringify(v).slice(1, -1), encodeURIComponent(v.toWellFormed())])
  // The longest first, as one may be part of another.
  return spelled
    .filter((v) => v.length > 2)
    .sort((a, b) => b.length - a.length)
    .reduce((said, v) => said.replaceAll(v, HIDDEN), text)
}

/** The value of a setting, which 撤销 puts back; `cut` says what may be kept of its texts, and one that loses any is words alone. */
export function settingValue(value: unknown, cut: Cut): ActivityValue | undefined {
  if (value === undefined) return undefined
  const text = JSON.stringify(value)
  if (text.length <= 2_000 && cut(text) === text) return { value }
  return typeof value === 'string' ? short(value, cut) : undefined
}
