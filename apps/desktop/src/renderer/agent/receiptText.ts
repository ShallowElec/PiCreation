/** The agents' costs in words, a running turn's spend against its caps, and the walk through earlier prompts with ↑ and ↓. */
import type { AgentState, AgentTurn, Receipt } from '@picreation/kernel/shared/agent'
import { money } from '@picreation/kernel/shared/image'
import type { Cost } from '@picreation/plugin-api'

export function activity({ status, pause, stopping }: AgentTurn): string {
  if (stopping) return '正在停止'
  if (pause === 'paused') return '已暂停'
  return pause === 'requested' ? `这一步后暂停 · ${status}` : status
}

/** A count of consecutive checks, not steps towards a known total. */
export const turnText = (turn: AgentTurn): string =>
  turn.inspections && turn.pause !== 'paused' && !turn.stopping ? `${activity(turn)} · 连续检查 ${turn.inspections} 次` : activity(turn)

export function cutOutcome(outcome: Receipt['outcome']) {
  if (outcome === 'waiting') return { word: '待补充', tone: 'info', next: '补充信息' } as const
  if (outcome === 'partial') return { word: '部分完成', tone: 'warn', next: '继续处理' } as const
  if (outcome === 'unverified') return { word: '未通过验收', tone: 'warn', next: '处理验片问题' } as const
}

/** Retry starts the entire task again, not just the failed model call. Never replay committed work or a paid submission. */
export const canRetry = (receipt: Receipt) =>
  receipt.outcome === 'error' &&
  receipt.failure !== 'key' &&
  !receipt.wrote &&
  !receipt.exportId &&
  !receipt.counts.created &&
  !receipt.counts.changed &&
  !receipt.counts.generated &&
  !receipt.total.some((c) => c.amount > 0) &&
  !receipt.entries.some((e) => e.kind === 'run' || (e.kind === 'tool' && e.targets?.length) || e.cost.some((c) => c.amount > 0))

/** The live list can still have the preceding bill. Use only the matching turn's ledger, never the project's total. */
export function turnCosts(agent: AgentState | null, id: string): Cost[] | undefined {
  if (!agent) return
  return (
    agent.running.find((t) => t.turn === id)?.spent ??
    agent.receipts.find((r) => r.turn === id)?.total ??
    (agent.creation?.turn === id ? agent.creation.spent : undefined)
  )
}

/** Costs in words, one per currency; a model call priced by its list is marked as an estimate. */
export const costsText = (costs: readonly Cost[], estimated: boolean): string => `${estimated ? '约 ' : ''}${costs.map(money).join(' + ')}`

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
 * Where ↑ (`by` 1, older) or ↓ (`by` -1, newer) goes from `at` among `length` prompts: -1 is the line being written,
 * and the walk stops at either end rather than wrapping round, as a shell's history does.
 */
export const walk = (at: number, by: 1 | -1, length: number): number => Math.min(Math.max(at + by, -1), length - 1)
