/**
 * What the run buttons say that a run costs. A press sends what the button draws at that moment (`act.started`), and a run
 * stops before a picture or a step that costs more, or whose price no button named (`Session.generate`).
 */
import type { RunState } from '@picreation/kernel/shared/api'
import type { ShownPlaces, ShownPrice } from '@picreation/kernel/shared/places'
import { useLayoutEffect, type MouseEventHandler } from 'react'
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

type RunTarget = 'draft' | 'picture' | 'set'

/** Ctrl+A can select a picture behind a draft. The empty canvas's field also stays mounted, hidden behind its draft. */
function runButton(target: RunTarget): Element | null {
  if (target === 'draft') return document.querySelector('.draft-card .card2d-run') ?? document.querySelector('.start-row .card2d-run')
  if (target === 'picture') {
    const own = document.querySelector('.node.card2d.selected .card2d-run')
    if (own) return own
  }
  // A set and a picture drawn too small for its own controls run from the selection toolbar.
  return document.querySelector('.selection-run .card2d-run')
}

/**
 * A drawn price can still be under the conversation. Check the button and its separate estimate on activation, or
 * before even committing a prompt. Folding keeps the keys there; the next press reads the price anew.
 */
export function revealRunPrice(store: Store, target: RunTarget | Element): boolean {
  if (!store.state.agentLine || store.state.workspace !== 'canvas' || store.state.edited) return false
  const run = typeof target === 'string' ? runButton(target) : target
  if (!run?.hasAttribute('data-may-charge')) return false
  const talk = document.querySelector('.ask-panel')?.getBoundingClientRect()
  if (!talk?.width || !talk.height) return false
  const covered = (el: Element) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.left < talk.right && talk.left < r.right && r.top < talk.bottom && talk.top < r.bottom
  }
  if (!covered(run)) {
    const price = run.closest('.card2d-row, .card2d-line, .selection-run')?.querySelector('.card2d-estimate, .run-estimate')
    if (!price || !covered(price)) return false
  }
  store.set({ agentLine: false })
  return true
}

/** Space clicks on release, Enter on keydown. A pointer or assistive technology can also press a button beside a covered price. */
export function runClick(store: Store, go: () => void): MouseEventHandler<HTMLButtonElement> {
  return (event) => {
    if (revealRunPrice(store, event.currentTarget)) event.preventDefault()
    else go()
  }
}

/** What the 继续 of each of `runs` that is held says that it costs, but for what it was held to as it was started (`RunState.asks`). */
export const saidOf = (...runs: (RunState | undefined)[]): SaidCosts =>
  Object.fromEntries(runs.flatMap((run) => (run?.state === 'queued' && run.asks ? [[run.node, run.asks]] : [])))

/** What `useDrawn` hears of the 变体 of picture `id`: a new picture with none of its edit steps, so another price than its run button's. */
export const variantOf = (id: string): string => `variant:${id}`

/** The price that failed run `run` of a picture stopped on, which its check is asked for again after. */
export const offered = (run: RunState | undefined): string =>
  run?.state === 'failed' && run.kind === 'generate' && run.retry ? JSON.stringify(run.retry) : ''
