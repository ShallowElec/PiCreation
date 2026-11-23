import { join } from 'node:path'
import { app, utilityProcess, type UtilityProcess } from 'electron'
import type { ActivateRequest, HostMessage } from '../plugin-host/protocol'
import type { FoundPlugin } from './plugins'

/** A host that keeps crashing is left stopped after this many restarts, so a broken plugin cannot loop forever. */
const MAX_RESTARTS = 3

/** A plugin that was activating during this many host crashes is left out of later starts. */
const STRIKES = 2

/**
 * Starts the plugin host process, activates the plugins in it, and restarts it when it crashes. Blame goes by timing:
 * the plugin activating when the host died gets a strike, and two strikes keep it off, so one bad plugin cannot keep
 * the others off, and a single unlucky crash does not turn off a healthy plugin.
 */
export function startPluginHost(plugins: FoundPlugin[]): void {
  const entries = plugins.flatMap((p) => (p.entry ? [{ id: p.manifest.id, entry: p.entry }] : []))
  const strikes = new Map<string, number>()
  const disabled = new Set<string>()
  let activating: string | undefined
  let restarts = 0
  let host: UtilityProcess | undefined
  let quitting = false
  app.on('before-quit', () => {
    quitting = true
    host?.kill()
  })

  const start = () => {
    const child = utilityProcess.fork(join(import.meta.dirname, 'plugin-host.js'), [], { serviceName: 'PiCreation plugin host' })
    host = child
    child.on('message', (message: HostMessage) => {
      switch (message.type) {
        case 'activating':
          activating = message.id
          break
        case 'log':
          console.log(`[${message.id}] ${message.message}`)
          break
        case 'activated':
          activating = undefined
          console.log(`[plugins] activated ${message.id}`)
          break
        case 'failed':
          activating = undefined
          console.warn(`[plugins] ${message.id} failed to activate: ${message.reason}`)
          break
      }
    })
    // A fatal V8 error in the host; 'exit' follows, so only log it here.
    child.on('error', (type, location) => console.error(`[plugins] host error ${type} at ${location}`))
    child.on('exit', (code) => {
      if (quitting) return
      if (activating) {
        const count = (strikes.get(activating) ?? 0) + 1
        strikes.set(activating, count)
        if (count >= STRIKES) {
          disabled.add(activating)
          console.warn(`[plugins] ${activating} was activating during ${count} host crashes; it stays off`)
        }
        activating = undefined
      }
      if (restarts >= MAX_RESTARTS) {
        console.error(`[plugins] host exited with code ${code}; not restarting after ${MAX_RESTARTS} restarts`)
        return
      }
      restarts += 1
      console.warn(`[plugins] host exited with code ${code}; restarting (${restarts}/${MAX_RESTARTS})`)
      start()
    })
    const request: ActivateRequest = { type: 'activate', plugins: entries.filter((e) => !disabled.has(e.id)) }
    child.postMessage(request)
  }
  start()
}
