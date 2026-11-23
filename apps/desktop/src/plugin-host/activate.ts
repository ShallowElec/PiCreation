import { pathToFileURL } from 'node:url'
import type { PluginContext } from '@picreation/plugin-api'

/** Loads a plugin's host entry and runs its activate(context); loading and activating together must finish within `timeoutMs`. */
export async function activatePlugin(id: string, entry: string, log: (message: string) => void, timeoutMs: number): Promise<void> {
  const run = async () => {
    const module: { activate?: unknown } = await import(pathToFileURL(entry).href)
    if (typeof module.activate !== 'function') throw new Error('its host entry exports no activate function')
    const context: PluginContext = { id, log }
    await module.activate(context)
  }
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`loading and activating did not finish within ${timeoutMs / 1000} s`)), timeoutMs)
  })
  try {
    await Promise.race([run(), timeout])
  } finally {
    clearTimeout(timer)
  }
}
