/** A single first-use question covers concurrent clicks. Unmounting the page releases any waiting action. */
let invite: (() => Promise<void>) | undefined

export function onFirstGeneration(ask: () => Promise<void>) {
  let pending: Promise<void> | undefined
  invite = () => (pending ??= ask())
  return () => {
    invite = undefined
  }
}

export function beforeGeneration() {
  return invite?.()
}
