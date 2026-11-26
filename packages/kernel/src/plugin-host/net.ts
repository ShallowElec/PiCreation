// `context.net` in a plugin's process: the transfers run in the kernel's Net service, which this reaches with `net.*`
// api requests, each under a handle that a `net.cancel` notice calls it off by and that `net.progress` events name.
import type { CancelSignal, FetchAnswer, PluginServices } from '@picreation/plugin-api'
import { randomUUID } from 'node:crypto'
import type { Topics } from './protocol.ts'

/** What the kernel's facade is called with: `request` waits for the answer, `notify` does not. */
interface Kernel {
  request(method: string, ...args: unknown[]): Promise<unknown>
  notify(method: string, ...args: unknown[]): void
}

/** The kernel's answer to `net.fetch`: what crosses the channel, without the methods. */
type Fetched = Pick<FetchAnswer, 'status' | 'headers' | 'body'>

/** `context.net` for this process, and what to do with the kernel's `net.progress` events. */
export function netClient(kernel: Kernel): {
  service: PluginServices['net']
  topics: { 'net.progress': (payload: Topics['net.progress']) => void }
} {
  const progressListeners = new Map<string, (bytes: number, total?: number) => void>()

  /**
   * Asks the kernel for `method` under `handle`, which `signal` calls off; ends as called off when it was, which the
   * kernel answers with nothing.
   */
  async function cancellable(method: string, handle: string, signal: CancelSignal | undefined, ...args: unknown[]) {
    if (signal?.aborted) throw signal.reason as Error
    const abort = () => kernel.notify('net.cancel', handle)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const answer = await kernel.request(method, handle, ...args)
      if (signal?.aborted) throw signal.reason as Error
      return answer
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  const download: PluginServices['net']['download'] = async (url, file, options = {}) => {
    // The signal and the listener are functions, which cannot cross to the kernel; the rest is the request.
    const { signal, onProgress, ...request } = options
    const handle = randomUUID()
    if (onProgress) progressListeners.set(handle, onProgress)
    try {
      await cancellable('net.download', handle, signal, { urls: [url].flat(), ...request }, file)
    } finally {
      progressListeners.delete(handle)
    }
  }

  const fetch: PluginServices['net']['fetch'] = async (url, { signal, ...init } = {}) => {
    const { status, headers, body } = (await cancellable('net.fetch', randomUUID(), signal, url, init)) as Fetched
    const text = () => new TextDecoder().decode(body)
    return { status, headers, body, text, json: <T>() => JSON.parse(text()) as T }
  }

  return {
    service: {
      download,
      fetch,
      env: async (upstreams) => (await kernel.request('net.env', upstreams)) as Record<string, string>,
      resolve: async (url, use = 'file') => (await kernel.request('net.resolve', url, use)) as string,
    },
    topics: { 'net.progress': ({ handle, bytes, total }) => progressListeners.get(handle)?.(bytes, total) },
  }
}
