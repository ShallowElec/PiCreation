/**
 * What a card an agent changes has had changed since the agent last read it, field by field: a write to a field someone
 * else wrote is refused with the value there now, and one to a field nobody touched goes through.
 */
import { equal, type Actor, type Change, type CommandBus, type NodeRecord } from '@picreation/core'
import { RECIPE_TITLES } from '../shared/image'
import { ASSET_ID } from '../shared/mediaId'
import { KernelError } from '../shared/rpc'
import type { Handles } from './handles'

/** The longest value a refusal gives whole, as JSON; of a longer one it says where to read it. */
const MOST = 2_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** What a card holds beside its params. */
const PLACING = ['position', 'order'] as const
const LIKED = 'liked.'
const isPlacing = (field: string): field is (typeof PLACING)[number] => PLACING.some((one) => one === field)

/** As in image.removeResults, a file and a generation time identify a result. Imports can repeat without a time. */
function previewOf({ asset, made }: Record<string, unknown>): string {
  const at = isRecord(made) ? made.at : undefined
  return `${LIKED}${String(asset)}${typeof at === 'number' ? `@${at}` : ''}`
}

function likeKeys() {
  const counts = new Map<string, number>()
  return (result: Record<string, unknown>) => {
    const key = previewOf(result)
    const n = (counts.get(key) ?? 0) + 1
    counts.set(key, n)
    return n === 1 ? key : `${key}:${n}`
  }
}

/**
 * The fields of a card one by one, a recipe's among them as `recipe.<field>`, as 活动 names them. That a result is liked
 * is a field of its own: a run that adds a result leaves what is said of the others alone.
 */
function fieldsOf(node: NodeRecord): Map<string, unknown> {
  const { recipe, ...own } = node.params
  const fields = new Map<string, unknown>([...PLACING.map((key): [string, unknown] => [key, node[key]]), ...Object.entries(own)])
  if (isRecord(recipe)) for (const [key, value] of Object.entries(recipe)) fields.set(`recipe.${key}`, value)
  else fields.set('recipe', recipe)
  const { results } = own
  if (Array.isArray(results) && results.length && results.every(isRecord)) {
    const key = likeKeys()
    fields.set(
      'results',
      results.map(({ liked, ...result }) => {
        const field = key(result)
        if (liked) fields.set(field, true)
        return result
      }),
    )
  }
  return fields
}

/** The fields that are not the same in `a` and `b`. */
function differing(a: NodeRecord, b: NodeRecord): string[] {
  const [was, is] = [fieldsOf(a), fieldsOf(b)]
  return [...new Set([...was.keys(), ...is.keys()])].filter((field) => !equal(was.get(field), is.get(field)))
}

/** The result list and each like are separate fields. A new result can be liked before the next inspection. */
function withChoices(known: unknown, current: unknown, fields: Set<string>) {
  if (!Array.isArray(current) || !current.every(isRecord)) return current
  const previous = Array.isArray(known) && known.every(isRecord) ? known : []
  const priorKey = likeKeys()
  const prior = new Map(previous.map((item) => [priorKey(item), item]))
  const latestKey = likeKeys()
  const latest = new Map(current.map((item) => [latestKey(item), item]))
  const replace = fields.has('results')
  const results = Array.from(replace ? latest : prior, ([field, item]) => {
    const source = fields.has(field) ? latest.get(field) : prior.get(field)
    return source?.liked === item.liked ? item : put(item, source ?? {}, 'liked')
  })
  if (replace) return results

  // Remember a new choice at its original occurrence without learning its siblings' likes.
  const added = new Set<string>()
  for (const field of fields) {
    const item = latest.get(field)
    if (item && !prior.has(field)) added.add(previewOf(item))
  }
  if (added.size) {
    for (const [field, item] of latest) {
      if (prior.has(field) || !added.has(previewOf(item))) continue
      results.push(fields.has(field) || item.liked === undefined ? item : put(item, {}, 'liked'))
    }
  }
  return results
}

/** `node` with `fields` as `from` has them. */
export function withFields(node: NodeRecord, from: NodeRecord, fields: readonly string[]): NodeRecord {
  const next = { ...node, params: { ...node.params } }
  let choices = false
  for (const field of fields) {
    if (isPlacing(field)) {
      Object.assign(next, { [field]: from[field] })
      continue
    }
    if (field.startsWith(LIKED) || field === 'results') {
      choices = true
      continue
    }
    const [recipe, source] = [next.params.recipe, from.params.recipe]
    const ofRecipe = field.startsWith('recipe.')
    if (ofRecipe && isRecord(recipe) && isRecord(source)) next.params.recipe = put(recipe, source, field.slice('recipe.'.length))
    else next.params = put(next.params, from.params, ofRecipe ? 'recipe' : field)
  }
  if (choices) {
    if ('results' in from.params) next.params['results'] = withChoices(node.params['results'], from.params.results, new Set(fields))
    else delete next.params['results']
  }
  return next
}

function put(to: Record<string, unknown>, from: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _, ...rest } = to
  return key in from ? { ...rest, [key]: from[key] } : rest
}

/** `seen`, what an agent knows of a card, once the agent itself changed it from `before` to `after`. */
export const withOwn = (seen: NodeRecord, before: NodeRecord, after: NodeRecord): NodeRecord =>
  seen === before ? after : withFields(seen, after, differing(before, after))

/** What a field is called for the person, as far as an agent's tools write it. */
const TITLES: Readonly<Record<string, string>> = {
  position: '位置',
  name: '名称',
  text: '文字',
  steps: '编辑步骤',
  textMode: '提示词片段',
  cast: '参考',
  castOut: '参考',
}

function titleOf(field: string): string {
  if (field.startsWith(LIKED)) return '喜欢'
  const known = field.startsWith('recipe.') ? RECIPE_TITLES[field.slice('recipe.'.length) as keyof typeof RECIPE_TITLES] : undefined
  return (typeof known === 'object' ? known.title : known) ?? TITLES[field] ?? '内容'
}

/** A value as a model reads it; a file, as in a step's settings, is no more than that. */
const valueText = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'string' && ASSET_ID.test(v) ? 'a file' : v)) ?? 'not set'

/** A write that is not to be, and what notes, once the agent hears why, that it knows the values it was told. */
export interface Overwrites {
  error: KernelError
  targets(): string[]
  tell(): void
}

/**
 * Why `changes` of cards, some of which `handles` last read otherwise than they are, are not to be, all of them in one, or
 * undefined when none changes a field that anyone has written since. Once it is told, the agent has read each value the
 * refusal gives, so its next write goes through. `named` gives a card's handle. A card that was never read, comes or goes
 * has no fields to go by.
 */
export function overwrites(
  bus: CommandBus,
  actor: Actor,
  handles: Handles,
  changes: readonly Change[],
  named: (id: string) => string,
): Overwrites | undefined {
  const met = changes.flatMap(({ table, id, before, after }) => {
    const [seen, now, next] = [handles.seen(id), before as NodeRecord | undefined, after as NodeRecord | undefined]
    if (table !== 'nodes' || !seen || !now || !next) return []
    const since = differing(seen, now)
    const fields = differing(now, next).filter((field) => since.includes(field))
    if (!fields.length) return []
    const values = fieldsOf(now)
    const told = fields.map((field) => ({ field, name: field.replace(/^recipe\./, ''), value: valueText(values.get(field)) }))
    const writer = bus.writerBut(actor, 'nodes', id, handles.readAt([id]))
    const who = writer === undefined ? 'a run' : writer === 'user' || writer.startsWith('user:') ? 'the person' : 'someone else'
    return [{ id, now, told, who }]
  })
  if (!met.length) return undefined
  const titles = met.flatMap(({ told }) => told.map(({ field }) => titleOf(field)))
  const said = met.map(({ id, told, who }) => {
    const is = told.map(({ name, value }) =>
      value.length <= MOST
        ? `${name} is now ${value}`
        : `${name} is too long to give here: read it with inspect_item (textOffset:0, then nextOffset and rev) or read_app document in full`,
    )
    return `${who} changed ${told.map(({ name }) => name).join(', ')} of ${named(id)} since you last read it. ${is.join('; ')}.`
  })
  return {
    error: new KernelError(
      'conflict',
      `${met.some(({ who }) => who === 'the person') ? '用户刚改了这里' : '这里刚被改过'}：${[...new Set(titles)].join('、')}`,
      {
        detail: `Not changed: ${said.join('\n')} Keep what they did unless they asked you for this change, then write again if it is still needed.`,
      },
    ),
    targets: () => met.map(({ id }) => named(id)),
    tell() {
      for (const { id, now, told } of met) {
        // Another request may have read a newer draft while this batch was finishing.
        const current = bus.document.nodes[id]
        const seen = handles.seen(id)
        if (!current || !seen || current === seen) continue
        const changed = current === now ? undefined : differing(now, current)
        const short = told.flatMap(({ field, value }) => (value.length <= MOST && !changed?.includes(field) ? [field] : []))
        if (short.length) handles.told(id, withFields(seen, now, short))
      }
    },
  }
}
