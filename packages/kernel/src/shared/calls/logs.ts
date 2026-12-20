/** Calls on the app's log. */
import { z } from 'zod'
import type { LogState } from '../api'
import { call, type CallTable } from '../rpc'

/** The longest place and words a line of the page's own takes (`logPageError`); the page cuts longer ones to fit. */
export const PAGE_LINE = { where: 200, message: 4000 } as const

export const logsCalls = {
  /** The newest lines of the app's log, at most 1000. */
  logs: call('admin').returns<LogState>(),
  /** Says the user has seen the log's errors; pages hear the count drop on `log`. */
  markLogsSeen: call('admin').returns(),
  /**
   * Puts an error of the page's own in the log, such as a part of the canvas that failed to draw, under `page`; one the
   * page told the person already, as in a toast, is a warning, which the log keeps without counting it as new.
   */
  logPageError: call(
    'admin',
    z.string().min(1).max(PAGE_LINE.where),
    z.string().max(PAGE_LINE.message),
    z.enum(['warn', 'error']).optional(),
  ).returns(),
  /**
   * Puts an error of plugin `plugin`'s page code in the log under the plugin, and in the plugin's own log file,
   * `logs/plugins/<plugin>.log`; it refuses an id no plugin has.
   */
  pluginLog: call('admin', z.string().min(1), z.string().max(4000)).returns(),
} satisfies CallTable
