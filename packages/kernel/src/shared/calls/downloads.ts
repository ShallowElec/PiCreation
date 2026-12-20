/** Calls on the download queue and how it reaches the network. */
import { z } from 'zod'
import { netSchema } from '../prefs'
import { call, type CallTable } from '../rpc'

/** Those that take a download's id (`DownloadGroup.id`) act on all its files. */
export const downloadsCalls = {
  pauseDownload: call('admin', z.string()).returns(),
  /** Queues a paused or failed download again; a failed file is tried from another source when there is one. */
  resumeDownload: call('admin', z.string()).returns(),
  /**
   * Stops a download and deletes what it had. `admin`; on a kernel that runs on a server's worker, `own` may cancel the
   * person's own download there, or drop their request of one, waiting or declined (`serverCancel`).
   */
  cancelDownload: call(['admin', 'own'], z.string()).returns(),
  /** Stops a download now, retaining its part file for the kernel-owned undo window. */
  cancelSoonDownload: call(['admin', 'own'], z.string()).returns(),
  /** Keeps a delayed cancellation's part file, without resuming its transfer. */
  undoCancelSoonDownload: call(['admin', 'own'], z.string()).returns(),
  /** Moves a queued download to the front of the line. */
  downloadFirst: call('admin', z.string()).returns(),
  /** The bytes free and in all on the disk of the model library's folder. */
  libraryDisk: call('admin').returns<{ free: number; total: number }>(),
  /** Drops finished, failed and cancelled downloads from the list. */
  clearDownloads: call('admin').returns(),
  saveNetSettings: call('admin', netSchema).returns(),
  /** Measures every upstream's sources again; the new speeds come on the `downloads` channel. */
  probeMirrors: call('admin').returns(),
} satisfies CallTable
