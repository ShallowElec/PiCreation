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
  // A plan can only name earlier lines. Work each out once, however many later lines share it.
  const earlier = new Map<number, Fate>()
  return byId<Fate>(lines, ({ id, as, needs, nth }) => {
    let fate: Fate = ticks[id] === as ? 'yes' : struck.includes(id) ? 'no' : 'wait'
    if (fate === 'yes' && needs) {
      if (needs.some((n) => earlier.get(n) === 'no')) fate = 'no'
      else if (needs.some((n) => earlier.get(n) === 'wait')) fate = 'wait'
    }
    if (nth !== undefined) earlier.set(nth, fate)
    return fate
  })
}

/** Those of `lines` that go only because `line` does. */
export function wentWith(line: Line, lines: readonly Line[], { ticks }: Reading): Line[] {
  if (line.nth === undefined || ticks[line.id] === line.as) return []
  const gone = new Set([line.nth])
  return lines.filter(({ needs, nth, id, as }) => {
    if (!needs?.some((n) => gone.has(n))) return false
    if (nth !== undefined) gone.add(nth)
    return ticks[id] === as
  })
}

/** `reading` with `some` ticked, and what they need with them. */
export function ticked(reading: Reading, some: readonly Line[], lines: readonly Line[]): Reading {
  const now = [...some]
  if (some !== lines && some.some(({ needs }) => needs?.length)) {
    const needed = new Set(some.flatMap(({ needs }) => needs ?? []))
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!
      if (line.nth === undefined || !needed.has(line.nth)) continue
      // A dependent cannot stand for reading its prerequisite at a new price or with a changed card.
      if (changeOf(line, reading)) return reading
      now.push(line)
      line.needs?.forEach((n) => needed.add(n))
    }
  }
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
export function changeOf(line: Line, { read, ticks }: Reading): string | undefined {
  if (ticks[line.id] === line.as) return undefined
  const was = read[line.id]
  if (line.changed) return `${line.changed.map((name) => `「${name}」`).join('')}改过，请重新勾选`
  if (!was || was.as === line.as) return undefined
  return priceOf(was) === priceOf(line) ? '内容变了，请重新勾选' : '价格变了，请重新勾选'
}
const priceOf = ({ cost, unpriced, cap, timeBilled }: Line): string => JSON.stringify([cost, unpriced, cap, timeBilled])

function costText({ cost = [], timeBilled }: Pick<Line, 'cost' | 'timeBilled'>): string {
  if (!cost.length) return timeBilled ? '按时计费' : '免费'
  return cost.map(money).join(' + ') + (timeBilled ? ' + 按时计费' : '')
}

/**
 * What of `line` is otherwise than when the person said no to it, each as it was then and as it is now: what it changes,
 * what it gives, what it costs, and what its cards hold since. What it does now alone the line says itself.
 */
export function sinceNo(line: Line): ActivityChange[] {
  const { refused, changes = [], gives } = line
  if (!refused) return []
  const wasChanged = refused.changes ?? []
  const same = (a: ActivityChange, b: ActivityChange) => a.node === b.node && a.field === b.field && a.line === b.line
  const pairs = [
    ...wasChanged.map((was): ActivityChange => {
      const { after: _after, before, ...of } = was
      const now = changes.find((change) => same(was, change))
      // It leaves alone what it would have changed: the value stays what it is.
      return { ...of, ...(was.after && { before: was.after }), ...((now ? now.after : before) && { after: now ? now.after! : before! }) }
    }),
    ...changes.filter((change) => !wasChanged.some((was) => same(was, change))),
    ...refused.gives.map(({ title, value }): ActivityChange => {
      const now = gives.find((given) => given.title === title)?.value
      return { field: 'given', title, before: { text: value }, ...(now !== undefined && { after: { text: now } }) }
    }),
    ...gives
      .filter(({ title }) => !refused.gives.some((was) => was.title === title))
      .map(({ title, value }): ActivityChange => ({ field: 'given', title, after: { text: value } })),
    { field: 'cost', title: '花费', before: { text: costText(refused) }, after: { text: costText(line) } },
  ]
  return [...pairs.filter(({ before, after }) => JSON.stringify(before) !== JSON.stringify(after)), ...(refused.since ?? [])]
}

/** A task's cap includes the known cost. It is not a lower bound on a run whose price is partly unknown. */
export function priceOfAll(lines: readonly Line[]) {
  const limits = new Map<string, Cost>()
  for (const { cap } of lines) if (cap && cap.amount > (limits.get(cap.currency)?.amount ?? 0)) limits.set(cap.currency, cap)
  const costs = sumCosts(lines.flatMap(({ cost = [] }) => cost)).filter(({ amount }) => amount > 0)
  const unknown = lines.some(({ unpriced }) => unpriced)
  const timeBilled = lines.some((line) => line.timeBilled)
  // A machine's clock is not included in the sum of per-run charges.
  if (unknown || timeBilled) return { amounts: costs, unknown, timeBilled, caps: [...limits.values()] }
  for (const cost of costs) if (cost.amount > (limits.get(cost.currency)?.amount ?? 0)) limits.set(cost.currency, cost)
  return { amounts: [...limits.values()], unknown, timeBilled, caps: [] }
}

/** The answer the main button gives: only to lines that were shown, each `as` it was read. */
export function agreeing(lines: readonly Line[], reading: Reading, fates: Record<string, Fate>): QuestionReply {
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
