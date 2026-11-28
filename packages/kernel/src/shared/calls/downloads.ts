/** Calls on the download queue and how it reaches the network. */
import { z } from 'zod'
import { netSchema } from '../prefs'
import { call, type CallTable } from '../rpc'

/** Those that take a download's id (`DownloadGroup.id`) act on all its files. */
export const downloadsCalls = {
  pauseDownload: call('manage', z.string()).returns(),
  /** Queues a paused or failed download again; a failed file is tried from another source when there is one. */
  resumeDownload: call('manage', z.string()).returns(),
  /** Stops a download and deletes what it had. */
  cancelDownload: call('manage', z.string()).returns(),
  /** Moves a queued download to the front of the line. */
  downloadFirst: call('manage', z.string()).returns(),
  /** The bytes free and in all on the disk of the model library's folder. */
  libraryDisk: call('manage').returns<{ free: number; total: number }>(),
  /** Drops finished, failed and cancelled downloads from the list. */
  clearDownloads: call('manage').returns(),
  saveNetSettings: call('manage', netSchema).returns(),
  /** Measures every upstream's sources again; the new speeds come on the `downloads` channel. */
  probeMirrors: call('manage').returns(),
} satisfies CallTable
