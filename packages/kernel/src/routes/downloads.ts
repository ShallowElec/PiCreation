import { useProxy } from '../download'
import type { KernelParts } from '../parts'
import type { downloadsCalls } from '../shared/calls/downloads'
import type { Handlers } from '../shared/rpc'

/** Puts the network settings to work: in the kernel, the plugin host and the queue. */
export function applyNet({ net, plugins, queue }: KernelParts): void {
  const n = net()
  useProxy(n.proxy)
  plugins.proxy(n.proxy)
  queue.limit(n.parallel, n.bandwidth)
}

export function downloadsRoutes(parts: KernelParts): Handlers<typeof downloadsCalls> {
  const { queue, prefs, emit, net } = parts
  return {
    pauseDownload: (id) => queue.pause(id),
    resumeDownload: (id) => queue.resume(id),
    cancelDownload: (id) => queue.cancel(id),
    clearDownloads: () => queue.clear(),
    async saveNetSettings(settings) {
      await prefs.update({ net: settings })
      applyNet(parts)
      emit('downloads', { downloads: queue.list(), net: net() })
    },
  }
}
