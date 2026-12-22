/**
 * The sample board the app came with, which the first-run map, the empty canvas's starters and the project page open: a
 * copy of it as a project of its own, so the board itself never changes.
 */
import { useEffect, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'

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

/** Whether to offer the sample board: once the app is known to have come with one, on a page that `may` open it. */
export function useSample(may: boolean): boolean {
  const [has, setHas] = useState(false)
  useEffect(() => {
    if (!may) return
    let live = true
    sampleShipped().then((has) => live && setHas(has), act.failed)
    return () => {
      live = false
    }
  }, [may])
  return may && has
}

/** Opening the board; the page loads anew once it is open, and until then a second press would open a second copy. */
export function useOpenSample(): { opening: boolean; open(): void } {
  const [opening, setOpening] = useState(false)
  const open = () => {
    setOpening(true)
    act.projects.openSampleBoard().catch((error: unknown) => {
      setOpening(false)
      act.failed(error)
    })
  }
  return { opening, open }
}
