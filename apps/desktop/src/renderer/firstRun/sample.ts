/**
 * The sample board the app came with, which the first-run map and the empty canvas's starters both open: a copy of it
 * as a project of its own, so the board itself never changes.
 */
import { useState } from 'react'
import * as act from '../actions'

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
