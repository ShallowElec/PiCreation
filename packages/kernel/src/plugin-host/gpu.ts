// `context.gpu` in a plugin's process: turns on the GPU are the kernel's (gpu/arbiter.ts), reached with `gpu.*` api
// requests, and the kernel asks the plugin to free its memory by invoking `reclaim` of the target `gpu`.
import { randomUUID } from 'node:crypto'
import type { GpuDevice, PluginServices } from '@picreation/plugin-api'

type Need = Parameters<Parameters<PluginServices['gpu']['onReclaim']>[0]>[0]

/** `context.gpu` for this process, and the handler of the kernel's `reclaim` calls. */
export function gpuClient({
  request,
  notify,
}: {
  request(method: string, ...args: unknown[]): Promise<unknown>
  notify(method: string, ...args: unknown[]): void
}): { service: PluginServices['gpu']; reclaim(need: Need): Promise<void> } {
  const handlers = new Set<(need: Need) => Promise<void>>()
  return {
    service: {
      devices: async () => (await request('gpu.devices')) as GpuDevice[],
      acquire: ({ bytes, label, signal }) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason)
            return
          }
          const handle = randomUUID()
          // One release serves both: the kernel drops a wait it is still in, or ends the lease it was given meanwhile.
          let released = false
          const release = () => {
            if (released) return
            released = true
            notify('gpu.release', handle)
          }
          const giveUp = () => {
            release()
            reject(signal!.reason)
          }
          signal?.addEventListener('abort', giveUp, { once: true })
          request('gpu.acquire', handle, { label, ...(bytes !== undefined ? { bytes } : {}) }).then(
            () => {
              signal?.removeEventListener('abort', giveUp)
              resolve({ release })
            },
            (error: unknown) => {
              signal?.removeEventListener('abort', giveUp)
              reject(error as Error)
            },
          )
        }),
      onReclaim: (handler) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      holding: (bytes) => notify('gpu.holding', bytes),
    },
    reclaim: async (need) => {
      // Saying it freed nothing it holds would leave the memory taken; failing makes the kernel stop its GPU programs.
      if (handlers.size === 0) throw new Error('插件没有登记释放显存的办法')
      await Promise.all([...handlers].map((handler) => handler(need)))
    },
  }
}
