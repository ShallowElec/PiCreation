import { join } from 'node:path'
import { app, utilityProcess, type UtilityProcess } from 'electron'
import type { ActivateRequest, HostMessage } from '../plugin-host/protocol'
import type { FoundPlugin } from './plugins'

/** A host that keeps crashing is left stopped after this many restarts, so a broken plugin cannot loop forever. */
const MAX_RESTARTS = 3

/** Starts the plugin host process, activates the plugins in it, and restarts it when it crashes. */
export function startPluginHost(plugins: FoundPlugin[]): void {
  const request: ActivateRequest = {
    type: 'activate',
    plugins: plugins.flatMap((p) => (p.entry ? [{ id: p.manifest.id, entry: p.entry }] : [])),
  }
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
        case 'log':
          console.log(`[${message.id}] ${message.message}`)
          break
        case 'activated':
          console.log(`[plugins] activated ${message.id}`)
          break
        case 'failed':
          console.warn(`[plugins] ${message.id} failed to activate: ${message.reason}`)
          break
      }
    })
    child.on('exit', (code) => {
      if (quitting) return
      if (restarts >= MAX_RESTARTS) {
        console.error(`[plugins] host exited with code ${code}; not restarting after ${MAX_RESTARTS} restarts`)
        return
      }
      restarts += 1
      console.warn(`[plugins] host exited with code ${code}; restarting (${restarts}/${MAX_RESTARTS})`)
      start()
    })
    child.postMessage(request)
  }
  start()
}
