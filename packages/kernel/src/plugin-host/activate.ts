import { pathToFileURL } from 'node:url'
import type { PluginContext, PluginModule } from '@picreation/plugin-api'

/**
 * Loads a plugin's host entry and runs its activate(context); loading and activating together must finish within
 * `timeoutMs`. Resolves with the module, whose `deactivate` the plugin's process calls when the plugin is stopped.
 */
export async function activatePlugin(entry: string, context: PluginContext, timeoutMs: number): Promise<PluginModule> {
  const run = async () => {
    const module: Partial<PluginModule> = await import(pathToFileURL(entry).href)
    if (typeof module.activate !== 'function') throw new Error('its host entry exports no activate function')
    await module.activate(context)
    return module as PluginModule
  }
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`loading and activating did not finish within ${timeoutMs / 1000} s`)), timeoutMs)
  })
  try {
    return await Promise.race([run(), timeout])
  } finally {
    clearTimeout(timer)
  }
}
