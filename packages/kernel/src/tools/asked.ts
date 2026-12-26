/**
 * What a call gives its tool, as the question about it tells the person: every field the call has, by the name the tool
 * gives it in the app's language (`asked`), or by its own where it has none, with its value cut short, so nothing an
 * agent asks for goes unsaid.
 */
import { createHmac, randomBytes } from 'node:crypto'
import type { ProjectDocument } from '@picreation/core'
import type { z } from 'zod'
import { atMost, branchesOf, changesOf, isSecret } from '../activityChanges'
import { plain } from '../plain'
import { digestOf, renamed, runDigest } from '../questions'
import { ASSET_ID } from '../shared/mediaId'
import { KernelError } from '../shared/rpc'
import type { QuestionLine } from '../shared/question'
import type { Act } from './acts'
import { HANDLE_KEYWORD } from './handles'
import { cardName } from './questions'
import type { JsonSchema, ToolContext, ToolDef } from './registry'

/** The JSON Schema keyword that says how a field is asked about; kept out of the schemas a model is shown. */
export const ASKED_KEYWORD = 'x-picreation-asked'

interface Asked {
  /** The field in the app's language; empty for one the question says already, as the cards it is about. */
  title: string
  /** What its values are called, by each as text. */
  words?: Readonly<Record<string, string>>
  /** What its items are, of which it is told only how many there are, as in 个镜头. */
  count?: string
  /** They are ids of what `ToolDef.words` names. */
  named?: true
}

/** Has the person read `field` as `title` where a call that gives it is asked about. */
export const asked = <T extends z.ZodType>(title: string, field: T, more: Omit<Asked, 'title'> = {}): T =>
  field.meta({ ...field.meta(), [ASKED_KEYWORD]: { title, ...more } satisfies Asked })

/** The most of a value that is told, and fields of the call and of each item of a list in it, such as a card. */
const LONGEST = 120
const MOST = 24

type Given = QuestionLine['gives'][number]

/** Names what a value or a field that has no name of its own stands for, as a model's id does; undefined for any other. */
export type Words = (text: string) => string | undefined

interface Said extends Partial<Asked> {
  handle?: boolean
}

/**
 * What a call of `def` with `args` would change and what else it gives, for the question about it; `cut` takes out of
 * texts what nobody is to read.
 */
export async function toldOf(
  def: ToolDef,
  schema: JsonSchema,
  args: unknown,
  ctx: ToolContext,
  cut: (text: string) => string,
): Promise<Pick<QuestionLine, 'changes' | 'gives'>> {
  const { document } = ctx.session.bus
  const words = def.words?.(ctx)
  const would = async () => {
    try {
      return await def.would?.(args, ctx)
    } catch (error) {
      if (error instanceof KernelError) return undefined
      throw error
    }
  }
  const { changes = [], rest } = (await would()) ?? {}
  const told = atMost(changesOf(changes, document, cut).changes ?? [])
  if (!told.changes) return { gives: givenBy(schema, args, document, words) }
  // A recipe edit shows the model in the diff instead of the named argument.
  if (words) {
    for (const { field, before, after } of told.changes) {
      if (field !== 'recipe.model') continue
      for (const side of [before, after]) {
        if (!side || !('text' in side)) continue
        const name = words(side.text)
        if (name) side.text = long(cut(name))
      }
    }
  }
  return {
    changes: told.changes,
    gives: [
      ...givenBy(schema, rest, document, words),
      ...(told.more ? [{ title: '另外', value: `还有 ${told.more} 处改动没有列出` }] : []),
    ],
  }
}

/** What `args`, whose handles are ids by now, give a tool whose input is `schema`, for the question about it. */
export function givenBy(schema: JsonSchema, args: unknown, document: ProjectDocument, words: Words = () => undefined): Given[] {
  const found: Given[] = []
  const say = (title: string, text: string) => {
    if (title) found.push({ title, value: long(text) })
  }
  const textOf = (value: unknown, { words: own, handle, named }: Said): string => {
    const text = String(value)
    if (own && Object.hasOwn(own, text)) return own[text]!
    if (typeof value === 'boolean') return value ? '是' : '否'
    if (value === null) return '无'
    if (handle)
      return /^\$\d+$/.test(text)
        ? `第 ${text.slice(1)} 步新建的卡片`
        : document.nodes[text]
          ? `「${cardName(document, text)}」`
          : ASSET_ID.test(text)
            ? '项目素材'
            : text
    return (named && words(text)) || text
  }
  const visit = (value: unknown, subs: readonly Sub[], title: string) => {
    const branches = subs.flatMap((sub) => [...branchesOf(schema, sub)])
    const said: Said = Object.assign({}, ...branches.map((s) => s[ASKED_KEYWORD] ?? {}), {
      handle: branches.some((s) => HANDLE_KEYWORD in s),
    })
    const name = said.title ?? title
    if (hidden(branches)) return say(name, HIDDEN)
    if (Array.isArray(value)) {
      if (said.count) return say(name, `${value.length} ${said.count}`)
      const items = branches.flatMap((s) => (s.items === undefined || Array.isArray(s.items) ? [] : [s.items]))
      if (value.some((item) => typeof item === 'object' && item !== null)) return value.forEach((item) => visit(item, items, name))
      const inner = { ...said, handle: items.some((item) => [...branchesOf(schema, item)].some((s) => HANDLE_KEYWORD in s)) }
      return say(name, value.length ? value.map((item) => textOf(item, inner)).join('、') : '无')
    }
    if (typeof value !== 'object' || value === null) return say(name, textOf(value, said))
    let [told, more] = [0, 0]
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      // Of a list, each item says its own, so many cards leave none unsaid.
      const isList = Array.isArray(item) && item.some((each) => typeof each === 'object' && each !== null)
      if (!isList && ++told > MOST) {
        more++
        continue
      }
      // Only one of the forms of a union has the field where they differ in it, whose name it goes by then.
      const label = words(key) ?? key
      if (hidesNamed(schema, branches, key, item)) say(label, HIDDEN)
      else visit(item, fieldOf(branches, key), label)
    }
    if (more) say('另外', `还有 ${more} 项没有列出`)
  }
  visit(args, [schema], '')
  return found
}

type Sub = z.core.JSONSchema._JSONSchema
const HIDDEN = '••••'

/** What `branches` say of field `key`. */
const fieldOf = (branches: readonly JsonSchema[], key: string): Sub[] =>
  branches.flatMap((s): Sub[] =>
    s.properties?.[key] !== undefined ? [s.properties[key]] : s.additionalProperties ? [s.additionalProperties] : [],
  )

/** Whether a tool marks a field as one nobody is to read. */
const hidden = (branches: readonly JsonSchema[]): boolean => branches.some((s) => s.writeOnly === true || s.format === 'password')

/**
 * Whether field `key` is a secret by its own name: what another field says hides none, as whoever writes the call could
 * then hide any value from the person. A number or a switch is none, nor, of the fields its tool names, one of set values
 * or one that holds others.
 */
function hidesNamed(schema: JsonSchema, branches: readonly JsonSchema[], key: string, value: unknown): boolean {
  if (typeof value === 'number' || typeof value === 'boolean' || !isSecret(key)) return false
  if (!branches.some((s) => s.properties && Object.hasOwn(s.properties, key))) return true
  const text = typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  return text && !fieldOf(branches, key).some((sub) => [...branchesOf(schema, sub)].some((s) => s.enum || s.const !== undefined))
}

/** Never written down: a hash of a short secret could be guessed. After a restart what holds one is asked about again. */
const KEY = randomBytes(32)

/** `value`, given a tool whose input is `schema`, with what a question hides of it (`givenBy`) as a hash only this process can make. */
function sealed(schema: JsonSchema, value: unknown, subs: readonly Sub[] = [schema]): unknown {
  const seal = (secret: unknown) => ({ sealed: createHmac('sha256', KEY).update(JSON.stringify(secret)).digest('hex') })
  const branches = subs.flatMap((sub) => [...branchesOf(schema, sub)])
  if (hidden(branches)) return seal(value)
  if (Array.isArray(value)) {
    const items = branches.flatMap((s) => (s.items === undefined || Array.isArray(s.items) ? [] : [s.items]))
    return value.map((item) => sealed(schema, item, items))
  }
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => {
        return [key, hidesNamed(schema, branches, key, item) ? seal(item) : sealed(schema, item, fieldOf(branches, key))]
      }),
  )
}

/**
 * What a yes or a no to a call of `def` with `args` is to, its cards that are of `made` by the names a plan has for them:
 * all it gives, also what the question hides, as another value would be another call. One that only starts runs is
 * those runs, whatever order it names them in.
 */
export function callDigest(
  def: Pick<ToolDef, 'name'>,
  schema: JsonSchema,
  args: unknown,
  acts: readonly Act[],
  made: Readonly<Record<string, string>> = {},
): string {
  const [only, ...others] = acts
  if (typeof only?.spends === 'object' && !only.spends.later && !others.length) return runDigest(only.spends, made)
  return digestOf(def.name, renamed(sealed(schema, args), made))
}

/** `text` cut short, which says how long it is then. */
function long(text: string): string {
  const cut = plain(text, LONGEST)
  return cut.endsWith('…') && text.length > LONGEST ? `${cut}（共 ${text.length} 字）` : cut
}
