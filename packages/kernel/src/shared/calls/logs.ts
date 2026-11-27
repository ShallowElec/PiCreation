/** Calls on the app's log. */
import { z } from 'zod'
import type { LogState } from '../api'
import { call, type CallTable } from '../rpc'

export const logsCalls = {
  /** The newest lines of the app's log, at most 1000. */
  logs: call('manage').returns<LogState>(),
  /** Says the user has seen the log's warnings and errors; pages hear the count drop on `log`. */
  markLogsSeen: call('manage').returns(),
  /** Puts an error of the page's own in the log, such as a part of the canvas that failed to draw, under `page`. */
  logPageError: call('manage', z.string().min(1).max(200), z.string().max(4000)).returns(),
  /**
   * Puts an error of plugin `plugin`'s page code in the log under the plugin, and in the plugin's own log file,
   * `logs/plugins/<plugin>.log`; it refuses an id no plugin has.
   */
  pluginLog: call('manage', z.string().min(1), z.string().max(4000)).returns(),
} satisfies CallTable
