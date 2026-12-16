/**
 * The gesture an edit tool has under way: a drag of a crop, a pad or a trim handle, a lasso or a brush stroke being
 * drawn, an object being picked out click by click. Escape in the editor cancels it first, and leaves the editor only
 * when there is none, so one press leaves an editor whose tool is merely in hand.
 */
let cancelling: (() => void) | null = null

/** Marks a gesture as under way until the function given back is called; `cancel` ends it as if it never happened. */
export function underWay(cancel: () => void): () => void {
  cancelling = cancel
  return () => {
    if (cancelling === cancel) cancelling = null
  }
}

/** Cancels the gesture under way, if any; false when there was none. */
export function cancelGesture(): boolean {
  const cancel = cancelling
  cancelling = null
  cancel?.()
  return cancel !== null
}
