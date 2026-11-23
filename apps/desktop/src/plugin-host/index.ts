// The plugin host process: activates each plugin's host entry in turn and reports how it went.
import { activatePlugin } from './activate'
import type { ActivateRequest, HostMessage } from './protocol'

/** One slow plugin must not stall the others. A synchronous endless loop still does; only a process boundary would stop it. */
const ACTIVATE_TIMEOUT_MS = 10_000

const send = (message: HostMessage) => process.parentPort.postMessage(message)

process.parentPort.on('message', ({ data }: { data: ActivateRequest }) => {
  void (async () => {
    for (const { id, entry } of data.plugins) {
      send({ type: 'activating', id })
      try {
        await activatePlugin(id, entry, (message) => send({ type: 'log', id, message }), ACTIVATE_TIMEOUT_MS)
        send({ type: 'activated', id })
      } catch (error) {
        send({ type: 'failed', id, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  })()
})
