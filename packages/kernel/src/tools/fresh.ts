/**
 * What a card an agent changes has had changed since the agent last read it, field by field: a write to a field someone
 * else wrote is refused with the value there now, and one to a field nobody touched goes through.
 */
import { equal, type Actor, type Change, type CommandBus, type NodeRecord } from '@picreation/core'
import { ASSET_ID, RECIPE_TITLES } from '../shared/image'
import { KernelError } from '../shared/rpc'
import type { Handles } from './handles'

/** The longest value a refusal gives whole, as JSON; of a longer one it says where to read it. */
const MOST = 2_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** What a card holds beside its params. */
const PLACING = ['position', 'order'] as const
const isPlacing = (field: string): field is (typeof PLACING)[number] => PLACING.some((one) => one === field)

/** The fields of a card one by one, a recipe's among them as `recipe.<field>`, as 活动 names them. */
function fieldsOf(node: NodeRecord): Map<string, unknown> {
  const { recipe, ...own } = node.params
  const fields = new Map<string, unknown>([...PLACING.map((key): [string, unknown] => [key, node[key]]), ...Object.entries(own)])
  if (isRecord(recipe)) for (const [key, value] of Object.entries(recipe)) fields.set(`recipe.${key}`, value)
  else fields.set('recipe', recipe)
  return fields
}

/** The fields that are not the same in `a` and `b`. */
function differing(a: NodeRecord, b: NodeRecord): string[] {
  const [was, is] = [fieldsOf(a), fieldsOf(b)]
  return [...new Set([...was.keys(), ...is.keys()])].filter((field) => !equal(was.get(field), is.get(field)))
}

/** `node` with `fields` as `from` has them. */
function withFields(node: NodeRecord, from: NodeRecord, fields: readonly string[]): NodeRecord {
  const next = { ...node, params: { ...node.params } }
  for (const field of fields) {
    if (isPlacing(field)) {
      Object.assign(next, { [field]: from[field] })
      continue
    }
    const [recipe, source] = [next.params.recipe, from.params.recipe]
    const ofRecipe = field.startsWith('recipe.')
    if (ofRecipe && isRecord(recipe) && isRecord(source)) next.params.recipe = put(recipe, source, field.slice('recipe.'.length))
    else next.params = put(next.params, from.params, ofRecipe ? 'recipe' : field)
  }
  return next
}

function put(to: Record<string, unknown>, from: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _, ...rest } = to
  return key in from ? { ...rest, [key]: from[key] } : rest
}

/** `seen`, what an agent knows of a card, once the agent itself changed it from `before` to `after`. */
export const withOwn = (seen: NodeRecord, before: NodeRecord, after: NodeRecord): NodeRecord =>
  withFields(seen, after, differing(before, after))

/** What a field is called for the person, as far as an agent's tools write it. */
const TITLES: Readonly<Record<string, string>> = { position: '位置', name: '名称', text: '文字', steps: '编辑步骤', textMode: '提示词片段' }

function titleOf(field: string): string {
  const known = field.startsWith('recipe.') ? RECIPE_TITLES[field.slice('recipe.'.length) as keyof typeof RECIPE_TITLES] : undefined
  return (typeof known === 'object' ? known.title : known) ?? TITLES[field] ?? '内容'
}

/** A value as a model reads it; a file, as in a step's settings, is no more than that. */
const valueText = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'string' && ASSET_ID.test(v) ? 'a file' : v)) ?? 'not set'

/**
 * Why `change` of a card, which `handles` last read otherwise than it is, is not to be, or undefined when it changes no
 * field that anyone has written since. The agent has then read each value the refusal gives, so its next write goes
 * through. `named` is the card's handle. A card that was never read, came or goes has no fields to go by.
 */
export function overwrites(
  bus: CommandBus,
  actor: Actor,
  handles: Handles,
  { id, before, after }: Change,
  named: string,
): KernelError | undefined {
  const [seen, now, next] = [handles.seen(id), before as NodeRecord | undefined, after as NodeRecord | undefined]
  if (!seen || !now || !next) return undefined
  const since = differing(seen, now)
  const fields = differing(now, next).filter((field) => since.includes(field))
  if (!fields.length) return undefined
  const values = fieldsOf(now)
  const told = fields.map((field) => ({ field, name: field.replace(/^recipe\./, ''), value: valueText(values.get(field)) }))
  const short = told.filter(({ value }) => value.length <= MOST)
  handles.told(
    id,
    withFields(
      seen,
      now,
      short.map(({ field }) => field),
    ),
  )
  const writer = bus.writerBut(actor, 'nodes', id)
  const person = writer === 'user' || !!writer?.startsWith('user:')
  const is = told.map(({ name, value }) =>
    value.length <= MOST ? `${name} is now ${value}` : `${name} is too long to give here: read it with inspect_item`,
  )
  return new KernelError('conflict', `${person ? '用户刚改了这里' : '这里刚被改过'}：${[...new Set(fields.map(titleOf))].join('、')}`, {
    detail:
      `Not changed: ${person ? 'the person' : 'someone else'} changed ${told.map((t) => t.name).join(', ')} of ${named} since you last read it. ` +
      `${is.join('; ')}. Keep what they did unless they asked you for this change, then write again if it is still needed.`,
  })
}
