/** Calls on the download queue and how it reaches the network. */
import { z } from 'zod'
import { netSchema } from '../prefs'
import { call, type CallTable } from '../rpc'

// Defaults fill old files on load, not missing fields in a patch.
const patch = netSchema.extend({ mirrors: netSchema.shape.mirrors.unwrap(), picks: netSchema.shape.picks.unwrap() }).partial()

const machineAdmin = { scope: 'admin', worker: 'machine' } as const
const requester = { scope: 'admin', worker: 'requester' } as const
const cancellation = { scope: ['admin', 'own'], worker: 'requester' } as const

/** Those that take a download's id (`DownloadGroup.id`) act on all its files. */
export const downloadsCalls = {
  pauseDownload: call(requester, z.string()).returns({
    title: '暂停下载',
    at: 'models',
    risks: ['interrupt'],
    undo: { by: 'resumeDownload' },
  }),
  /** With a starter id, retry only its still-failed group on this machine; never continue a paused or cancelled transfer. */
  resumeDownload: call(requester, z.string(), z.object({ starter: z.string().min(1) }).optional()).returns({
    title: '继续下载',
    at: 'models',
    risks: ['interrupt'],
    undo: { by: 'pauseDownload' },
    note: '可能是用户自己暂停的',
  }),
  /**
   * Stops a download and deletes what it had. `admin`; on a kernel that runs on a server's worker, `own` may cancel the
   * person's own download there, or drop their request of one, waiting or declined (`serverCancel`).
   */
  cancelDownload: call(cancellation, z.string()).returns({
    plumbing: 'The desktop and web pages cancel with time to take it back',
    of: 'cancelSoonDownload',
  }),
  /** Stops a download now, retaining its part file for the kernel-owned undo window. */
  cancelSoonDownload: call(cancellation, z.string()).returns({
    title: '取消下载',
    at: 'models',
    risks: ['interrupt'],
    undo: { by: 'undoCancelSoonDownload' },
    note: '只能在几秒内撤销，之后已下载的部分会删除',
  }),
  /** Keeps a delayed cancellation's part file, without resuming its transfer. */
  undoCancelSoonDownload: call({ ...cancellation, offline: 'each' }, z.string()).returns({
    title: '撤销取消下载',
    at: 'models',
    risks: [],
    undo: { by: 'cancelSoonDownload' },
  }),
  /** Moves a queued download to the front of the line. */
  downloadFirst: call(requester, z.string()).returns({ title: '优先下载', at: 'models', risks: [], undo: 'none' }),
  /** The bytes free and in all on the disk of the model library's folder. */
  libraryDisk: call(machineAdmin).returns<{ free: number; total: number }>({
    plumbing: 'The free space the page shows beside the downloads',
  }),
  /** Drops finished, failed and cancelled downloads from the list. */
  clearDownloads: call(machineAdmin).returns({
    title: '清除已结束',
    at: 'models',
    risks: [],
    undo: 'none',
    note: '只清除列表里的记录，不删除文件',
  }),
  saveNetSettings: call(machineAdmin, patch).returns({ title: '更改网络设置', at: 'settings', risks: 'fields', undo: 'again' }),
  /** Measures every upstream's sources again; the new speeds come on the `downloads` channel. */
  probeMirrors: call(machineAdmin).returns({ title: '重新测速', at: 'settings', risks: [], undo: 'look' }),
} satisfies CallTable
