/**
 * Whether the page is in a desktop app whose dialogs may confirm everything: always on its own kernel, and on a server
 * once that marked this device (`DeviceInfo.shell`). Any other page is held to a browser's limits, which it offers alone.
 */
import { useEffect, useState } from 'react'
import { gateway } from '../gateway'
import { serverShell, shell } from '../shell'

/** What the server said of this device, which only pairing anew changes, and that is another page. */
let said: Promise<boolean> | undefined

const ask = (): Promise<boolean> =>
  (said ??= gateway['devices.list']()
    .then((devices) => devices.some((device) => device.current && device.shell))
    .catch((error: unknown) => {
      said = undefined
      throw error
    }))

/** False until the server said so, as what is offered less can still be done. */
export function useMarked(): boolean {
  const [marked, setMarked] = useState(shell !== undefined)
  useEffect(() => {
    if (!serverShell) return
    let gone = false
    ask().then(
      (is) => gone || setMarked(is),
      (error: unknown) => console.warn('[agents] could not read whether this device is marked:', error),
    )
    return () => void (gone = true)
  }, [])
  return marked
}
