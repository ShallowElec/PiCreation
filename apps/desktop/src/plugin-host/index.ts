// The plugin host process: loads each plugin's host entry and calls its activate(context).
import { pathToFileURL } from 'node:url'
import type { PluginContext } from '@picreation/plugin-api'
import type { ActivateRequest, HostMessage } from './protocol'

/** One slow plugin must not stall the others. */
const ACTIVATE_TIMEOUT_MS = 10_000

const send = (message: HostMessage) => process.parentPort.postMessage(message)

async function activate(id: string, entry: string): Promise<void> {
  const module: { activate?: unknown } = await import(pathToFileURL(entry).href)
  if (typeof module.activate !== 'function') throw new Error('its host entry exports no activate function')
  const context: PluginContext = { id, log: (message) => send({ type: 'log', id, message }) }
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`activate did not finish within ${ACTIVATE_TIMEOUT_MS / 1000} s`)), ACTIVATE_TIMEOUT_MS)
  })
  try {
    await Promise.race([Promise.resolve(module.activate(context)), timeout])
  } finally {
    clearTimeout(timer)
  }
}

process.parentPort.on('message', ({ data }: { data: ActivateRequest }) => {
  void (async () => {
    for (const { id, entry } of data.plugins) {
      try {
        await activate(id, entry)
        send({ type: 'activated', id })
      } catch (error) {
        send({ type: 'failed', id, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  })()
})
