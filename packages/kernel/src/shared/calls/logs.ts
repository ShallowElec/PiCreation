/** Calls on the app's log. */
import type { LogState } from '../api'
import { call, type CallTable } from '../rpc'

export const logsCalls = {
  /** The newest lines of the app's log, at most 1000. */
  logs: call('manage').returns<LogState>(),
  /** Says the user has seen the log's warnings and errors; pages hear the count drop on `log`. */
  markLogsSeen: call('manage').returns(),
} satisfies CallTable
