import type { StatsFs } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { KernelParts } from '../parts'
import type { downloadsCalls } from '../shared/calls/downloads'
import type { NetSettings } from '../shared/models'
import type { Handlers } from '../shared/rpc'

/** Puts the network settings to work: in the kernel, the plugin host, the queue and the shell. `before` is what they replace. */
export function applyNet({ net, network, plugins, queue, proxyChanged }: KernelParts, before?: NetSettings): void {
  const n = net()
  network.apply()
  plugins.proxy(n.proxy)
  queue.limit(n.parallel)
  // The shell closes every open connection to change its proxy, which would break a site window's download for nothing.
  if (n.proxy !== before?.proxy) proxyChanged(n.proxy)
}

/** The disk `path` is on, asked of the nearest folder there is: the library's folder is made with its first model. */
async function diskOf(path: string): Promise<StatsFs> {
  try {
    return await statfs(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
    return diskOf(dirname(path))
  }
}

export function downloadsRoutes(parts: KernelParts): Handlers<typeof downloadsCalls> {
  const { queue, library, prefs, emit, net, network } = parts
  return {
    pauseDownload: (id) => queue.pause(id),
    resumeDownload: (id) => queue.resume(id),
    cancelDownload: (id) => queue.cancel(id),
    downloadFirst: (id) => queue.first(id),
    async libraryDisk() {
      const { bavail, blocks, bsize } = await diskOf(library.dir)
      return { free: bavail * bsize, total: blocks * bsize }
    },
    clearDownloads: () => queue.clear(),
    async saveNetSettings(settings) {
      const before = net()
      await prefs.update({ net: settings })
      applyNet(parts, before)
      emit('downloads', { downloads: queue.groups(library.dir), net: net(), upstreams: network.status() })
    },
    probeMirrors: () => network.probe(),
  }
}
