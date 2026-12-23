/**
 * The sample board the app came with, which the empty canvas (Starters) and the project page open: a copy of it as a
 * project of its own, so the board itself never changes.
 */
import { useEffect, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { startWritten, type Store } from '../store'

/** Whether the app came with a sample board, which does not change while it runs: asked once, again after a failure. */
let shipped: Promise<boolean> | undefined
const sampleShipped = () =>
  (shipped ??= api.firstRun().then(
    (info) => info.sampleBoard,
    (error: unknown) => {
      shipped = undefined
      throw error
    },
  ))

/**
 * Whether to offer the sample board: once the app is known to have come with one, on a page that `may` open it;
 * undefined until that is known.
 */
export function useSample(may: boolean): boolean | undefined {
  const [has, setHas] = useState<boolean>()
  useEffect(() => {
    if (!may) return
    let live = true
    const known = (has: boolean) => live && setHas(has)
    sampleShipped().then(known, (error: unknown) => {
      act.failed(error)
      known(false)
    })
    return () => {
      live = false
    }
  }, [may])
  return may ? has : false
}

/** Opening the board; the page loads anew once it is open, and until then a second press would open a second copy. */
export function useOpenSample(store: Store): { opening: boolean; open(): void } {
  const [opening, setOpening] = useState(false)
  const open = () => {
    setOpening(true)
    act.projects.openSampleBoard(startWritten(store.state)).catch((error: unknown) => {
      setOpening(false)
      act.failed(error)
    })
  }
  return { opening, open }
}
