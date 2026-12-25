/**
 * What the run buttons say that a run costs. A press sends what the button draws at that moment (`act.started`), and a run
 * stops before a picture or a step that costs more, or whose price no button named (`Session.generate`).
 */
import type { RunState } from '@picreation/kernel/shared/api'
import type { ShownPlaces, ShownPrice } from '@picreation/kernel/shared/places'
import { useLayoutEffect } from 'react'
import type { ModelPick } from '../actions'
import type { Store } from '../store'

/** What a button says that running a picture costs: making it, left out where it names no price of that, and the edit steps the run comes to after. */
export interface SaidCost {
  price?: ShownPrice | undefined
  steps: ShownPlaces
  /** What it says that a copy costs with each other model picked beside its own (对比), left out where it names no price of one. */
  copies?: readonly (ModelPick & { price?: ShownPrice | undefined })[]
}
/** By picture. */
export type SaidCosts = Readonly<Record<string, SaidCost>>

/** What each control on the page that says what a run costs draws now, the one that changed last at the end. */
const drawn = new WeakMap<Store, Set<SaidCosts>>()

/** Has `said` count as drawn until the function it returns is called. */
export function showing(store: Store, said: SaidCosts): () => void {
  const all = drawn.get(store) ?? new Set<SaidCosts>()
  drawn.set(store, all.add(said))
  return () => void all.delete(said)
}

/** Has the presses that no button hands its price to, as Enter in a prompt and the run key, send `said` while the caller draws it. */
export function useDrawn(store: Store, said: SaidCosts | null | undefined): void {
  const key = JSON.stringify(said)
  useLayoutEffect(() => {
    if (said) return showing(store, said)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds what `said` says
  }, [store, key])
}

/** What the run button of picture `id` says that running it costs as it is drawn now; undefined while it names no price. */
export const drawnCost = (store: Store, id: string): SaidCost | undefined =>
  [...(drawn.get(store) ?? [])].findLast((said) => id in said)?.[id]

/** What the 继续 of each of `runs` that is held says that it costs, but for what it was held to as it was started (`RunState.asks`). */
export const saidOf = (...runs: (RunState | undefined)[]): SaidCosts =>
  Object.fromEntries(runs.flatMap((run) => (run?.state === 'queued' && run.asks ? [[run.node, run.asks]] : [])))

/** What `useDrawn` hears of the 变体 of picture `id`: a new picture with none of its edit steps, so another price than its run button's. */
export const variantOf = (id: string): string => `variant:${id}`

/** The price that failed run `run` of a picture stopped on, which its check is asked for again after. */
export const offered = (run: RunState | undefined): string =>
  run?.state === 'failed' && run.kind === 'generate' && run.retry ? JSON.stringify(run.retry) : ''
