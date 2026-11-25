/** Calls on the download queue and how it reaches the network. */
import { z } from 'zod'
import { netSchema } from '../prefs'
import { call, type CallTable } from '../rpc'

export const downloadsCalls = {
  pauseDownload: call(z.string()).returns(),
  /** Queues a paused or failed download again. */
  resumeDownload: call(z.string()).returns(),
  /** Stops a download and deletes what it had. */
  cancelDownload: call(z.string()).returns(),
  /** Drops finished, failed and cancelled downloads from the list. */
  clearDownloads: call().returns(),
  saveNetSettings: call(netSchema).returns(),
} satisfies CallTable
