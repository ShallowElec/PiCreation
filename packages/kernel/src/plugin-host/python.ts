// `context.python` in a plugin's process: the environments are the kernel's (pythonEnvs.ts), reached with `python.*`
// api requests; a `python.changed` event says that the Python one of them gives is another than before.
import type { PluginServices } from '@picreation/plugin-api'
import type { Topics } from './protocol.ts'

/** `context.python` for this process, and what to do with the kernel's `python.changed` events. */
export function pythonClient(request: (method: string, ...args: unknown[]) => Promise<unknown>): {
  service: PluginServices['python']
  topics: { 'python.changed': (payload: Topics['python.changed']) => void }
} {
  const listeners = new Map<string, Set<() => void>>()
  return {
    service: {
      ready: async (id) => (await request('python.ready', id)) as string,
      install: async (id) => {
        await request('python.install', id)
      },
      derive: async (base, extra) =>
        (await request('python.derive', base, extra)) as Awaited<ReturnType<PluginServices['python']['derive']>>,
      onChange: (id, listener) => {
        const own = listeners.get(id) ?? new Set()
        listeners.set(id, own.add(listener))
        return () => own.delete(listener)
      },
    },
    topics: {
      'python.changed': ({ id }) => {
        for (const listener of listeners.get(id) ?? []) listener()
      },
    },
  }
}
