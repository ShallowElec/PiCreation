/**
 * What a call gives its tool, as the question about it tells the person: every field the call has, by the name the tool
 * gives it in the app's language (`asked`), or by its own where it has none, with its value cut short, so nothing an
 * agent asks for goes unsaid.
 */
import type { ProjectDocument } from '@picreation/core'
import type { z } from 'zod'
import { atMost, branchesOf, changesOf, hides } from '../activityChanges'
import { plain } from '../plain'
import { KernelError } from '../shared/rpc'
import type { QuestionLine } from '../shared/question'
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

/** The most of a value that is told, and fields. */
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
      return /^\$\d+$/.test(text) ? `第 ${text.slice(1)} 步新建的卡片` : document.nodes[text] ? `「${cardName(document, text)}」` : text
    return (named && words(text)) || text
  }
  const visit = (value: unknown, subs: readonly Sub[], title: string) => {
    const branches = subs.flatMap((sub) => [...branchesOf(schema, sub)])
    const said: Said = Object.assign({}, ...branches.map((s) => s[ASKED_KEYWORD] ?? {}), {
      handle: branches.some((s) => HANDLE_KEYWORD in s),
    })
    const name = said.title ?? title
    if (branches.some((s) => s.writeOnly === true)) return say(name, HIDDEN)
    if (Array.isArray(value)) {
      if (said.count) return say(name, `${value.length} ${said.count}`)
      const items = branches.flatMap((s) => (s.items === undefined || Array.isArray(s.items) ? [] : [s.items]))
      if (value.some((item) => typeof item === 'object' && item !== null)) return value.forEach((item) => visit(item, items, name))
      const inner = { ...said, handle: items.some((item) => [...branchesOf(schema, item)].some((s) => HANDLE_KEYWORD in s)) }
      return say(name, value.length ? value.map((item) => textOf(item, inner)).join('、') : '无')
    }
    if (typeof value !== 'object' || value === null) return say(name, textOf(value, said))
    const given = value as Record<string, unknown>
    for (const [key, item] of Object.entries(given)) {
      if (item === undefined) continue
      const own = branches.flatMap((s): Sub[] =>
        s.properties?.[key] !== undefined ? [s.properties[key]] : s.additionalProperties ? [s.additionalProperties] : [],
      )
      // Only one of the forms of a union has the field where they differ in it, whose name it goes by then.
      const label = words(key) ?? key
      if (hides(given, key)) say(label, HIDDEN)
      else visit(item, own, label)
    }
  }
  visit(args, [schema], '')
  return found.length > MOST ? [...found.slice(0, MOST), { title: '另外', value: `还有 ${found.length - MOST} 项没有列出` }] : found
}

type Sub = z.core.JSONSchema._JSONSchema
const HIDDEN = '••••'

/** `text` cut short, which says how long it is then. */
function long(text: string): string {
  const cut = plain(text, LONGEST)
  return cut.endsWith('…') && text.length > LONGEST ? `${cut}（共 ${text.length} 字）` : cut
}
