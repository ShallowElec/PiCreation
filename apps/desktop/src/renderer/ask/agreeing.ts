/**
 * What the person reads of an agent's question and says to it, apart from drawing it (QuestionSheet.tsx). A yes is to a
 * line as it was read (`QuestionLine.as`): one that changed since is ticked no more, one that came since not yet, and
 * neither is answered before the person says something to it.
 */
import type { Cost } from '@picreation/plugin-api'
import type { ActivityChange } from '@picreation/kernel/shared/activity'
import { money, sumCosts } from '@picreation/kernel/shared/image'
import type { AgentQuestion, QuestionLine, QuestionOver, QuestionReply } from '@picreation/kernel/shared/question'
import { spaced } from '@picreation/kernel/shared/reason'

type Line = QuestionLine

export interface Reading {
  /** The lines that were there as the person began to read, by their ids: those a no is to. */
  opened: readonly string[]
  /** Each line as it was last read, opened with it or ticked since. */
  read: Readonly<Record<string, Line>>
  /** The lines ticked, each `as` it was then. */
  ticks: Readonly<Record<string, string>>
  /** Those of `opened` the person took the tick from. */
  struck: readonly string[]
  /** What the agent is to do otherwise. */
  word: string
}

const byId = <T>(lines: readonly Line[], of: (line: Line) => T): Record<string, T> =>
  Object.fromEntries(lines.map((line) => [line.id, of(line)]))

/** `lines` as they are first shown: all ticked, but for one whose card changed since the agent asked. */
export const begun = (lines: readonly Line[]): Reading => ({
  opened: lines.map(({ id }) => id),
  read: byId(lines, (line) => line),
  ticks: byId(
    lines.filter(({ changed }) => !changed),
    ({ as }) => as,
  ),
  struck: [],
  word: '',
})

/** The `lines` left once some were answered, as a question of their own: what changed since it was read is still to tick. */
export function goneOn(lines: readonly Line[], { read }: Reading): Reading {
  const next = begun(lines)
  const moved = lines.filter(({ id, as }) => read[id] && read[id].as !== as)
  return { ...unticked(next, moved), struck: [], read: { ...next.read, ...byId(moved, ({ id }) => read[id]!) } }
}

/** What pressing the main button says to a line: yes, no, or nothing yet. */
export type Fate = 'yes' | 'no' | 'wait'

/** What becomes of each of `lines`, by its id: one that needs another goes the way of that. */
export function fatesOf(lines: readonly Line[], { ticks, struck }: Reading): Record<string, Fate> {
  const own = ({ id, as }: Line): Fate => (ticks[id] === as ? 'yes' : struck.includes(id) ? 'no' : 'wait')
  const fate = (line: Line): Fate => {
    const mine = own(line)
    if (mine !== 'yes') return mine
    // A line answered before is not among them, and the kernel holds to what was said to it.
    const needed = lines.filter(({ nth }) => nth !== undefined && line.needs?.includes(nth)).map(fate)
    return needed.find((f) => f === 'no') ?? needed.find((f) => f === 'wait') ?? 'yes'
  }
  return byId(lines, fate)
}

const needsOf = (line: Line, lines: readonly Line[]): Line[] =>
  lines.filter(({ nth }) => nth !== undefined && line.needs?.includes(nth)).flatMap((needed) => [needed, ...needsOf(needed, lines)])

/** Those of `lines` that go only because `line` does. */
export const wentWith = (line: Line, lines: readonly Line[], { ticks }: Reading): Line[] =>
  lines.filter((other) => ticks[other.id] === other.as && needsOf(other, lines).includes(line))

/** `reading` with `some` ticked, and what they need with them. */
export function ticked(reading: Reading, some: readonly Line[], lines: readonly Line[]): Reading {
  const now = some.flatMap((line) => [line, ...needsOf(line, lines)])
  return {
    ...reading,
    read: { ...reading.read, ...byId(now, (line) => line) },
    ticks: { ...reading.ticks, ...byId(now, ({ as }) => as) },
    struck: reading.struck.filter((id) => !now.some((line) => line.id === id)),
  }
}

/** `reading` without the ticks of `some`: a no to those it opened with, while one that came since waits on. */
export function unticked(reading: Reading, some: readonly Line[]): Reading {
  const ids = some.map(({ id }) => id)
  return {
    ...reading,
    ticks: Object.fromEntries(Object.entries(reading.ticks).filter(([id]) => !ids.includes(id))),
    struck: [...new Set([...reading.struck, ...ids.filter((id) => reading.opened.includes(id))])],
  }
}

/** What of `line` is other than the person read it, while they have not ticked it anew. */
export function changeOf(line: Line, { opened, read, ticks }: Reading): string | undefined {
  if (!opened.includes(line.id) || ticks[line.id] === line.as) return undefined
  const was = read[line.id]
  if (line.changed) return `${line.changed.map((name) => `「${name}」`).join('')}改过，请重新勾选`
  if (!was || was.as === line.as) return undefined
  return priceOf(was) === priceOf(line) ? '内容变了，请重新勾选' : '价格变了，请重新勾选'
}
const priceOf = ({ cost, unpriced, cap }: Line): string => JSON.stringify([cost, unpriced, cap])

const costText = (cost: readonly Cost[]) => cost.map(money).join(' + ')

/**
 * What of `line` is otherwise than when the person said no to it, each as it was then and as it is now: what it changes,
 * what it gives, what it costs, and what its cards hold since. What it does now alone the line says itself.
 */
export function sinceNo({ refused, changes = [], gives, cost = [] }: Line): ActivityChange[] {
  if (!refused) return []
  const pairs = [
    ...(refused.changes ?? []).map((was): ActivityChange => {
      const { after: _after, before, ...of } = was
      const now = changes.find(({ node, field, line }) => node === was.node && field === was.field && line === was.line)
      // It leaves alone what it would have changed: the value stays what it is.
      return { ...of, ...(was.after && { before: was.after }), ...((now ? now.after : before) && { after: now ? now.after! : before! }) }
    }),
    ...refused.gives.map(({ title, value }): ActivityChange => {
      const now = gives.find((given) => given.title === title)?.value
      return { field: 'given', title, before: { text: value }, ...(now !== undefined && { after: { text: now } }) }
    }),
    ...(refused.cost?.length && cost.length
      ? [{ field: 'cost', title: '花费', before: { text: costText(refused.cost) }, after: { text: costText(cost) } }]
      : []),
  ]
  return [...pairs.filter(({ before, after }) => JSON.stringify(before) !== JSON.stringify(after)), ...(refused.since ?? [])]
}

/** The most that a yes to `lines` lets the agent spend, and whether part of it is not known. */
export function priceOfAll(lines: readonly Line[]): { most: Cost[]; unknown: boolean } {
  // Such a yes is to spending up to that in all, which has the line's own cost in it.
  const caps = lines.flatMap(({ cap }) => cap ?? [])
  const costs = sumCosts(lines.flatMap(({ cost = [] }) => cost))
  const over = costs.map((c) => ({
    ...c,
    amount: Math.max(c.amount, ...caps.flatMap((cap) => (cap.currency === c.currency ? cap.amount : []))),
  }))
  const others = caps.filter(
    (cap, i) => !costs.some((c) => c.currency === cap.currency) && caps.findIndex((c) => c.currency === cap.currency) === i,
  )
  return { most: [...over, ...others].filter(({ amount }) => amount > 0), unknown: lines.some(({ unpriced }) => unpriced) }
}

/** The answer the main button gives: only to lines that were shown, each `as` it was read. */
export function agreeing(lines: readonly Line[], reading: Reading): QuestionReply {
  const fates = fatesOf(lines, reading)
  const of = (fate: Fate) => lines.filter(({ id }) => fates[id] === fate)
  const no = of('no').map(({ id }) => id)
  return { yes: byId(of('yes'), ({ as }) => as), no, ...wordOf(reading, no) }
}

/** The answer 拒绝 gives: to all it opened with, and what was ticked since. */
export function refusing(lines: readonly Line[], reading: Reading): QuestionReply {
  const no = lines.flatMap(({ id }) => (reading.opened.includes(id) || id in reading.ticks ? [id] : []))
  return { yes: {}, no, ...wordOf(reading, no) }
}

const wordOf = ({ word }: Reading, no: readonly string[]): { word?: string } => (word.trim() && no.length ? { word: word.trim() } : {})

/** The questions that wait for this page, oldest first, without the lines it `answered` already. */
export const waitingFor = (questions: readonly AgentQuestion[], answered: ReadonlySet<string>): AgentQuestion[] =>
  questions
    .map((question) => ({ ...question, lines: question.lines.filter(({ id }) => !answered.has(id)) }))
    .filter(({ lines }) => lines.length)
    .sort((a, b) => a.at - b.at)

/** How a question ended that the person had open and did not answer here; without `over` the page was not told. */
export function overText(agent: string, over: QuestionOver | undefined): string {
  switch (over?.how) {
    case 'yes':
    case 'no':
    case 'some':
      return over.on === undefined ? '已在另一个窗口回答' : `已在「${over.on}」上回答`
    case 'stopped':
      return `${agent} 已停止，不用回答了`
    case 'finished':
    case 'mode':
    case 'gone':
      return `${agent} 已不需要`
    case 'covered':
      return `${agent} 已把它并入另一个询问`
    case undefined:
      return '这个询问已经结束'
  }
}

/** How many kinds of things it wants are named before all are counted. */
const KINDS = 2

/** What an agent wants, by the lines of its question. */
export function wants(agent: string, lines: readonly QuestionLine[]): string {
  const titles = [...new Set(lines.map(({ title }) => title))]
  return `${spaced(agent)}想${titles.slice(0, KINDS).join('、')}${titles.length > KINDS ? `等 ${lines.length} 项` : ''}`
}
