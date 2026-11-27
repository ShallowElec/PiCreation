/**
 * What the prompt line says about the built-in agent's turns: a turn's receipt in one line, its spend against its caps
 * while it runs, which receipt shows, and the walk through earlier prompts with ↑ and ↓.
 */
import type { AgentTurn, Receipt, ReceiptEntry, TurnOutcome } from '@picreation/kernel/shared/agent'
import { money, sumCosts } from '@picreation/kernel/shared/image'
import type { Cost } from '@picreation/plugin-api'
import type { SentPrompt } from '../store'

const OUTCOME: Record<TurnOutcome, string> = { done: '完成', aborted: '已停止', capped: '到了花费上限', error: '出错了' }

/** Costs in words, one per currency; a model call priced by its list is marked as an estimate. */
export const costsText = (costs: readonly Cost[], estimated: boolean): string => `${estimated ? '约 ' : ''}${costs.map(money).join(' + ')}`

/** What was spent, leaving out currencies that came to nothing, such as a plan's model calls. */
const paid = (costs: readonly Cost[]): Cost[] => sumCosts([...costs]).filter((c) => c.amount > 0)

/** How many pictures the entries of `kind` name, each once. */
const pictures = (entries: readonly ReceiptEntry[], kind: ReceiptEntry['kind']): number =>
  new Set(entries.flatMap((e) => (e.kind === kind ? (e.targets ?? []) : []))).size

/**
 * A receipt in one line: how the turn ended, the pictures its tools changed and its runs made, and what it spent, with
 * the model's share when something else spent too, as `完成 · 改了 4 张，生成 8 张 · 花费 ¥2.10（模型 US$0.12）`.
 */
export function receiptLine({ outcome, entries, total }: Pick<Receipt, 'outcome' | 'entries' | 'total'>): string {
  const changed = pictures(entries, 'tool')
  const made = pictures(entries, 'run')
  const did = [changed && `改了 ${changed} 张`, made && `生成 ${made} 张`].filter(Boolean).join('，')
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
  return [OUTCOME[outcome], did, cost].filter(Boolean).join(' · ')
}

/**
 * A running turn's spend against its caps: its model calls against the turn cap, and with a plan approved, everything
 * it spent in the plan's currency against the plan's cap.
 */
export function spendText({ model, plan, spent }: Pick<AgentTurn, 'model' | 'plan' | 'spent'>): string {
  const models = `${money(model.spent)} / ${money(model.cap)}`
  if (!plan) return models
  const inPlan = spent.filter((c) => c.currency === plan.currency).reduce((sum, c) => sum + c.amount, 0)
  return `${models} · 计划 ${money({ amount: inPlan, currency: plan.currency })} / ${money(plan)}`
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
