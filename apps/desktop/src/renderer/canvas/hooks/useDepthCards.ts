import { useCallback, useEffect, useRef, useState } from 'react'
import type { Flight } from '../Layers'
import { useView, type View } from '../view'

interface Depth {
  view: View
  /** The open picture and the card the camera faces in its stack, each null when no picture is open. */
  openNode: string | null
  layer: number | null
  /** How many cards the open picture's details have. */
  layers: number
}

interface DepthCards {
  /** Detail cards out of the open picture's stack, or on their way back into it. */
  pulled: Flight[]
  /** Card `i` has flown back into the stack. */
  back(i: number): void
  /** Turns the open stack to card `i`, kept within the stack. */
  focusLayer(i: number): void
}

/** The open picture's stack of depth cards: which card is out of it, and the flights out and back. */
export function useDepthCards({ view, openNode, layer, layers }: Depth): DepthCards {
  const [pulled, setPulled] = useState<Flight[]>([])

  const focusLayer = useCallback(
    (i: number) => {
      view.focusLayer(Math.max(0, Math.min(layers - 1, i)))
    },
    [view, layers],
  )

  // The card the camera faces is out of the stack; the others go back. Only once the depth is fully open, so a card
  // leaves from where it is seen to sit.
  const settled = useView(view, (v) => (v.open?.depth ?? 0) >= 1)
  const pulledRef = useRef(pulled)
  pulledRef.current = pulled
  const leaving = useRef(false)
  useEffect(() => {
    if (layer === null || !settled || leaving.current) return
    setPulled((ps) => [
      ...ps.filter((p) => p.layer !== layer).map((p) => ({ ...p, out: false })),
      ...(layer > 0 ? [{ layer, out: true }] : []),
    ])
  }, [layer, settled])
  useEffect(() => {
    if (!openNode) {
      setPulled([])
      leaving.current = false
    }
  }, [openNode])
  useEffect(() => {
    view.beforeClose = () => {
      if (!pulledRef.current.some((p) => p.out)) return false
      leaving.current = true
      setPulled((ps) => ps.map((p) => ({ ...p, out: false })))
      return true
    }
    return () => {
      view.beforeClose = null
    }
  }, [view])
  const back = useCallback(
    (i: number) => {
      // Cards that arrive in the same frame each see the list the one before left.
      setPulled((ps) => {
        const rest = ps.filter((p) => p.layer !== i || p.out)
        if (leaving.current && rest.length === 0) {
          leaving.current = false
          queueMicrotask(() => view.closeDepth(340, true))
        }
        return rest
      })
    },
    [view],
  )

  return { pulled, back, focusLayer }
}
