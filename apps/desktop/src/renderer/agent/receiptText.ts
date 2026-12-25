/** The agents' costs in words, a running turn's spend against its caps, and the walk through earlier prompts with ↑ and ↓. */
import type { AgentTurn } from '@picreation/kernel/shared/agent'
import { money } from '@picreation/kernel/shared/image'
import type { Cost } from '@picreation/plugin-api'

/** Costs in words, one per currency; a model call priced by its list is marked as an estimate. */
export const costsText = (costs: readonly Cost[], estimated: boolean): string => `${estimated ? '约 ' : ''}${costs.map(money).join(' + ')}`

/**
 * A running turn's spend against its caps: its model calls against the turn cap as the figure, and with a plan
 * approved, everything it spent in the plan's currency against the plan's cap in the figure's tip, below what the figure
 * measures. A second figure would take the room of the field the turn is steered in.
 */
export function spendText({ model, plan, spent }: Pick<AgentTurn, 'model' | 'plan' | 'spent'>): {
  label: string
  tip: string
  text: string
} {
  const figure = { label: '模型', tip: '这一轮模型的花费 / 每轮上限', text: `${money(model.spent)} / ${money(model.cap)}` }
  if (!plan) return figure
  const inPlan = spent.filter((c) => c.currency === plan.currency).reduce((sum, c) => sum + c.amount, 0)
  return {
    ...figure,
    tip: `${figure.tip}\n计划内的花费 / 计划上限：${money({ amount: inPlan, currency: plan.currency })} / ${money(plan)}`,
  }
}

/**
 * Where ↑ (`by` 1, older) or ↓ (`by` -1, newer) goes from `at` among `length` prompts: -1 is the line being written,
 * and the walk stops at either end rather than wrapping round, as a shell's history does.
 */
export const walk = (at: number, by: 1 | -1, length: number): number => Math.min(Math.max(at + by, -1), length - 1)
