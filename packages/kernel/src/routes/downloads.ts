import type { StatsFs } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { refusal, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { downloadsCalls } from '../shared/calls/downloads'
import type { NetSettings } from '../shared/models'
import type { Handlers } from '../shared/rpc'

type NetParts = Pick<KernelParts, 'net' | 'proxy' | 'network' | 'plugins' | 'queue' | 'proxyChanged'>
type MachineParts = NetParts & Pick<KernelParts, 'library' | 'prefs' | 'emit' | 'downloads'>
type ProjectParts = Pick<KernelParts, 'machines' | 'serverCancel' | 'ownActivity'>

/** Puts the network settings to work: in the kernel, the plugin host, the queue and the shell. `before` is what they replace. */
export function applyNet({ net, proxy, network, plugins, queue, proxyChanged }: NetParts, before?: NetSettings): void {
  const n = net()
  network.apply()
  plugins.proxy(proxy())
  queue.limit(n.parallel)
  // The shell closes every open connection to change its proxy, which would break a site window's download for nothing.
  if (n.proxy !== before?.proxy) proxyChanged(proxy())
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

export function downloadsRoutes(parts: MachineParts & ProjectParts): Handlers<typeof downloadsCalls> {
  return machineDownloadsRoutes(parts, parts)
}

export function machineDownloadsRoutes(parts: MachineParts, project?: ProjectParts): Handlers<typeof downloadsCalls> {
  const { queue, library, prefs, emit, net, network } = parts
  const { machines, serverCancel, ownActivity } = project ?? {}
  /** Call `call` on download `id`: by the worker of the remote machine that has it, else by `here`, on this machine's queue. */
  const on =
    (call: Parameters<KernelParts['machines']['forward']>[0], here: (id: string) => void | Promise<void>) =>
    async (id: string): Promise<void> => {
      if (!machines || !(await machines.forward(call, id))) await here(id)
    }
  const resume = on('resumeDownload', (id) => queue.resume(id))
  const cancel = on('cancelDownload', (id) => queue.cancel(id))
  const cancelSoon = on('cancelSoonDownload', (id) => queue.cancelSoon(id))
  const undoCancelSoon = on('undoCancelSoonDownload', (id) => queue.undoCancelSoon(id))
  return {
    pauseDownload: on('pauseDownload', (id) => queue.pause(id)),
    resumeDownload: (id, retry) => (retry ? queue.resume(id, retry.starter) : resume(id)),
    async cancelDownload(id, ctx) {
      // On a server, a person who does not manage it cancels only their own, which is on the worker; the rest is the owner's.
      if (serverCancel && refusal(ctx.principal, 'admin')) return serverCancel('cancelDownload', id, ctx.principal)
      requireScope(ctx.principal, 'admin')
      return cancel(id)
    },
    async cancelSoonDownload(id, ctx) {
      if (serverCancel && refusal(ctx.principal, 'admin')) return serverCancel('cancelSoonDownload', id, ctx.principal)
      requireScope(ctx.principal, 'admin')
      return cancelSoon(id)
    },
    async undoCancelSoonDownload(id, ctx) {
      if (serverCancel && refusal(ctx.principal, 'admin')) return serverCancel('undoCancelSoonDownload', id, ctx.principal)
      requireScope(ctx.principal, 'admin')
      return undoCancelSoon(id)
    },
    downloadFirst: on('downloadFirst', (id) => queue.first(id)),
    async libraryDisk() {
      const { bavail, blocks, bsize } = await diskOf(library.dir)
      return { free: bavail * bsize, total: blocks * bsize }
    },
    async clearDownloads() {
      queue.clear()
      if (machines) await machines.clearDownloads()
    },
    async saveNetSettings(patch, ctx) {
      const before = net()
      const settings = { ...before, ...patch }
      await prefs.update({ net: settings })
      applyNet(parts, before)
      if (ownActivity) await ownActivity.record(ctx.principal, ownActivity.changes({ ...before }, settings, 'net.'))
      emit('downloads', parts.downloads())
      if (machines && settings.mirrors !== before.mirrors) await machines.mirrorsChanged()
    },
    probeMirrors: () => network.probe(),
  }
}
