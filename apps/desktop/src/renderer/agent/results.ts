/**
 * The tasks of agents that ended while the project was open, as the bar and the sheet show them: kept in the store, so
 * that what was offered or closed once is not offered again, whatever is drawn meanwhile.
 */
import type { ActivityView } from '@picreation/kernel/shared/activity'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import { outcomeOf } from '../activity/words'
import { client } from '../bridge'
import { jump } from '../places/places'
import type { State, Store } from '../store'
import type { Tone } from '../ui/labels'

export interface TaskResult {
  /** Its `end` in 活动, by whose id it goes. */
  end: ActivityView
  /** How it stands, in a word or two for the bar. */
  word: string
  tone: Tone
  /** The agent returned, but some work it started has not. */
  background?: boolean
  /** The sheet has opened by itself, or had the one chance to. */
  offered?: true
  /** The person has had its sheet open, once it was settled. */
  seen?: true
  /** The bar has it no more; 活动 does. */
  gone?: true
  /** When it goes from the bar, once that is settled. */
  until?: number | undefined
}

/** Only the latest prompt sent here can mark the canvas. Its receipt survives the live agent and the bar's timer. */
export function recommendationOf(state: State) {
  const turn = state.agentPrompts[0]?.turn
  if (!turn || state.agentSending || !state.online) return
  const receipt = state.agent?.receipts.find((r) => r.turn === turn)
  if (receipt?.client === client && receipt.outcome === 'done') return receipt.recommendation
}

export const receiptOf = (state: State, end: ActivityView) =>
  end.turn && end.actor.startsWith('agent:') ? state.agent?.receipts.find(({ turn }) => turn === end.turn) : undefined

/** An explicit decision on the exact exported file can settle a finding after its activity entry was written. */
export function resultReason(state: State, end: ActivityView) {
  const receipt = receiptOf(state, end)
  if (receipt?.exportId) return receipt.message
  if (end.outcome === 'failed') return end.reason
}

/** The bar dates the turn, not its film: the cut can change after the receipt was written. */
export function turnResult(end: ActivityView): Pick<TaskResult, 'word' | 'tone'> {
  if (end.outcome === 'done') return { word: end.creation?.checksOnly ? '检查已结束' : '本轮结束', tone: 'neutral' }
  const outcome = outcomeOf(end)
  return { word: outcome?.word ?? '本轮结束', tone: end.outcome === 'failed' ? 'danger' : (outcome?.tone ?? 'neutral') }
}

export function setResult(store: Store, id: string, patch: Partial<TaskResult>): void {
  store.set({ results: store.state.results.map((result) => (result.end.id === id ? { ...result, ...patch } : result)) })
}

/** Whether the sheet has a place: over the project's pages, not among the projects or over a place. */
export const hasSheet = ({ place, home }: Pick<State, 'place' | 'home'>): boolean => place.place === 'canvas' && !home

/** Shows what the task came to: in its sheet, or in 活动 where there is no room for that. */
export function openResult(store: Store, id: string): void {
  if (hasSheet(store.state)) {
    store.set({ result: id, question: null })
    return
  }
  setResult(store, id, { gone: true })
  jump(store, { place: 'activity', entry: id })
}

/** Shows question `id` in its sheet, in place of what a task came to. */
export const openQuestion = (store: Store, id: string): void => store.set({ question: id, result: null })

/** The newest result of each agent the bar still has, the newest first. */
export const resultsOf = (results: readonly TaskResult[]): TaskResult[] =>
  results
    .filter(({ gone }) => !gone)
    .reverse()
    .filter(({ end }, i, all) => all.findIndex((other) => other.end.actor === end.actor) === i)

/**
 * Those at work, without a stopped turn of the built-in agent whose result is there: the kernel names it for a while yet,
 * which matters only while something of it may still be charged.
 */
export const atWorkOf = (agents: readonly AgentAtWork[], results: readonly TaskResult[]): readonly AgentAtWork[] =>
  agents.filter(({ id, stopped }) => !stopped || !!stopped.submitted || !!stopped.unsure || !results.some(({ end }) => end.turn === id))

/** Those of agents not at work, whose own rows have the way to theirs. */
export const endedOf = (results: readonly TaskResult[], agents: readonly AgentAtWork[]): TaskResult[] =>
  resultsOf(results).filter(({ end }) => !agents.some(({ actor }) => actor === end.actor))
