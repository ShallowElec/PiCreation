/**
 * What the prompt line says about the built-in agent's turns: a turn's receipt in one line with its count chips, its
 * spend against its caps while it runs, which receipt shows, and the walk through earlier prompts with ↑ and ↓.
 */
import type { AgentTurn, Receipt, ReceiptCounts, ReceiptEntry, TurnOutcome } from '@picreation/kernel/shared/agent'
import { money, sumCosts } from '@picreation/kernel/shared/image'
import type { Cost } from '@picreation/plugin-api'
import type { SentPrompt } from '../store'

const OUTCOME: Record<TurnOutcome, string> = { done: '已完成', aborted: '已停止', capped: '已达上限', error: '失败' }

/** Costs in words, one per currency; a model call priced by its list is marked as an estimate. */
export const costsText = (costs: readonly Cost[], estimated: boolean): string => `${estimated ? '约 ' : ''}${costs.map(money).join(' + ')}`

/** What was spent, leaving out currencies that came to nothing, such as a plan's model calls. */
const paid = (costs: readonly Cost[]): Cost[] => sumCosts([...costs]).filter((c) => c.amount > 0)

/**
 * A receipt's line: how the turn ended, and what it spent, with the model's share when something else spent too, as
 * `花费 ¥2.10（模型 US$0.12）`; no cost when nothing was paid. What the turn did to the canvas is not counted from the
 * entries, which name the cards each call changed but not how, and leave out free runs, but from `counts`.
 */
export function receiptLine({ outcome, entries, total }: Pick<Receipt, 'outcome' | 'entries' | 'total'>): {
  outcome: string
  cost: string
} {
  const spent = paid(total)
  const models = entries.filter((e) => e.kind === 'llm')
  const llm = paid(models.flatMap((e) => e.cost))
  const guessed = (list: readonly ReceiptEntry[]) => list.some((e) => e.estimated && paid(e.cost).length > 0)
  let cost = ''
  if (spent.length) {
    const onlyModels = paid(entries.flatMap((e) => (e.kind === 'llm' ? [] : e.cost))).length === 0
    const share = llm.length ? `（模型 ${costsText(llm, guessed(models))}）` : ''
    cost = onlyModels ? `模型花费 ${costsText(llm, guessed(models))}` : `花费 ${costsText(spent, guessed(entries))}${share}`
  }
  return { outcome: OUTCOME[outcome], cost }
}

/** One line of 明细: what was done, to which cards, and what it cost; `calls` counts the model calls a line sums up. */
export type DetailLine = ReceiptEntry & { calls?: number }

/**
 * The lines 明细 lists, in the order they happened: each change with the cards it changed, and each run or tool that
 * spent, then the model's calls as one line with what they cost together. A call that changed nothing and cost nothing,
 * such as one that only looked at the canvas, is no change, and no line.
 */
export function detailLines(entries: readonly ReceiptEntry[]): DetailLine[] {
  const models = entries.filter((e) => e.kind === 'llm')
  const changes = entries.filter((e) => e.kind !== 'llm' && (e.targets?.length || e.billing === 'plan' || paid(e.cost).length > 0))
  if (models.length === 0) return changes
  const billing = models.every((e) => e.billing === 'plan') ? { billing: 'plan' as const } : {}
  const cost = sumCosts(models.flatMap((e) => e.cost))
  return [
    ...changes,
    { kind: 'llm', title: '模型对话', cost, estimated: models.some((e) => e.estimated), calls: models.length, ...billing },
  ]
}

/** The count chips beside a receipt's line, as label and number: only what the turn did, in the order it does it. */
export const receiptCounts = ({ created, changed, generated }: ReceiptCounts): [string, number][] =>
  (
    [
      ['新建', created],
      ['改', changed],
      ['生成', generated],
    ] satisfies [string, number][]
  ).filter(([, count]) => count > 0)

/**
 * A running turn's spend against its caps: its model calls against the turn cap as the figure, and once the person agreed
 * to a cap on the rest, everything it spent in that currency against it in the figure's tip, below what the figure
 * measures. A second figure would take the room of the field the turn is steered in.
 */
export function spendText({ model, agreed, spent }: Pick<AgentTurn, 'model' | 'agreed' | 'spent'>): {
  label: string
  tip: string
  text: string
} {
  const figure = { label: '模型', tip: '这一轮模型的花费 / 每轮上限', text: `${money(model.spent)} / ${money(model.cap)}` }
  if (!agreed) return figure
  const all = spent.filter((c) => c.currency === agreed.currency).reduce((sum, c) => sum + c.amount, 0)
  return {
    ...figure,
    tip: `${figure.tip}\n全部花费 / 已同意的上限：${money({ amount: all, currency: agreed.currency })} / ${money(agreed)}`,
  }
}

/**
 * The receipt the line shows. Walking the history (`at` from 0, the newest prompt), that prompt's turn's. Otherwise
 * the newest of this page's turns, unless one of them still runs, or it was dismissed, or it ended well and the line
 * is closed: a turn that stopped or failed stays in sight until dismissed.
 */
export function shownReceipt(o: {
  receipts: readonly Receipt[]
  prompts: readonly SentPrompt[]
  at: number
  open: boolean
  running: boolean
  dismissed: ReadonlySet<string>
}): Receipt | undefined {
  const of = (turn: string | undefined) => o.receipts.find((r) => r.turn === turn)
  if (o.at >= 0) return of(o.prompts[o.at]?.turn)
  if (o.running) return undefined
  const newest = of(o.prompts[0]?.turn)
  if (!newest || o.dismissed.has(newest.turn)) return undefined
  return o.open || newest.outcome !== 'done' ? newest : undefined
}

/**
 * Where ↑ (`by` 1, older) or ↓ (`by` -1, newer) goes from `at` among `length` prompts: -1 is the line being written,
 * and the walk stops at either end rather than wrapping round, as a shell's history does.
 */
export const walk = (at: number, by: 1 | -1, length: number): number => Math.min(Math.max(at + by, -1), length - 1)
