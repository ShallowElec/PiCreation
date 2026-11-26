/** Calls on the download queue and how it reaches the network. */
import { z } from 'zod'
import { netSchema } from '../prefs'
import { call, type CallTable } from '../rpc'

export const downloadsCalls = {
  pauseDownload: call('manage', z.string()).returns(),
  /** Queues a paused or failed download again. */
  resumeDownload: call('manage', z.string()).returns(),
  /** Stops a download and deletes what it had. */
  cancelDownload: call('manage', z.string()).returns(),
  /** Drops finished, failed and cancelled downloads from the list. */
  clearDownloads: call('manage').returns(),
  saveNetSettings: call('manage', netSchema).returns(),
  /** Measures every upstream's sources again; the new speeds come on the `downloads` channel. */
  probeMirrors: call('manage').returns(),
} satisfies CallTable
