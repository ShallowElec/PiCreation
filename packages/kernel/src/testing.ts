/**
 * For plugins' tests: the kernel's services as a plugin's process gets them, run in the test's own process.
 * `@picreation/kernel/testing`.
 */
import { randomUUID } from 'node:crypto'
import type { JsonLineClient, LogLevel, ProcessService, Supervised } from '@picreation/plugin-api'
import { jsonLines } from './plugin-host/process'
import { processSpecSchema, ProcessSupervisor, runSpecSchema } from './processes'

const OWNER = { id: 'test', env: [] }

/**
 * `context.process` as the kernel runs it, with the same checks of what it is given, for a plugin that holds every
 * capability, behind no proxy or mirror and with no shared runtimes. `close` stops whatever it still runs.
 */
export function localProcesses(log: (message: string, level: LogLevel) => void): ProcessService & { close(): Promise<void> } {
  const supervisor = new ProcessSupervisor({
    log: (_, level, message) => log(message, level),
    net: { env: async () => ({}) },
    components: {
      need: (id) => Promise.reject(new Error(`测试里没有共享组件 ${id}`)),
    },
    changed: () => {},
  })
  return {
    supervise: (spec) => {
      const handle = randomUUID()
      const program = supervisor.supervise(OWNER, handle, processSpecSchema.parse(spec))
      let client: JsonLineClient | undefined
      const supervised: Supervised = {
        name: program.name,
        state: () => program.state(),
        ready: () => program.ready(),
        write: (line) => program.write(line),
        onLine: (listener) => program.onLine(listener),
        onExit: (listener) => program.onExit(listener),
        stop: () => program.stop(),
        dispose: () => supervisor.dispose(OWNER.id, handle),
        jsonLines: () => (client ??= jsonLines(supervised)),
      }
      return supervised
    },
    run: async ({ signal, onLine, ...spec }) => {
      if (signal?.aborted) throw signal.reason as Error
      const handle = randomUUID()
      const abort = () => void supervisor.stop(OWNER.id, handle)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        const ended = await supervisor.run(OWNER, handle, runSpecSchema.parse(spec), (stream, line) => onLine?.(stream, line))
        if (signal?.aborted) throw signal.reason as Error
        return ended
      } finally {
        signal?.removeEventListener('abort', abort)
      }
    },
    close: () => supervisor.close(),
  }
}
