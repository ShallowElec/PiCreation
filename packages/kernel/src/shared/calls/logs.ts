/** Calls on the app's log. */
import { z } from 'zod'
import type { LogState } from '../api'
import { call, type CallTable } from '../rpc'

/** The longest place and words a line of the page's own takes (`logPageError`); the page cuts longer ones to fit. */
export const PAGE_LINE = { where: 200, message: 4000 } as const

export const logsCalls = {
  /** The newest lines of the app's log, at most 1000. */
  logs: call('admin').returns<LogState>({ title: '日志', at: 'engines', risks: [], undo: 'look' }),
  /** Says the user has seen the log's errors; pages hear the count drop on `log`. */
  markLogsSeen: call('admin').returns({ plumbing: 'The page says it showed the errors' }),
  /**
   * Puts an error of the page's own in the log, such as a part of the canvas that failed to draw, under `page`; one the
   * page told the person already, as in a toast, is a warning, which the log keeps without counting it as new.
   */
  logPageError: call(
    'admin',
    z.string().min(1).max(PAGE_LINE.where),
    z.string().max(PAGE_LINE.message),
    z.enum(['warn', 'error']).optional(),
  ).returns({ plumbing: 'The page’s own errors, for the log' }),
  /**
   * Puts an error of plugin `plugin`'s page code in the log under the plugin, and in the plugin's own log file,
   * `logs/plugins/<plugin>.log`; it refuses an id no plugin has.
   */
  pluginLog: call('admin', z.string().min(1), z.string().max(4000)).returns({ plumbing: 'A plugin’s page code’s errors, for the log' }),
} satisfies CallTable
