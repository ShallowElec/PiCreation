/** Calls of the first run: what this machine offers to start with, and starting the plan picked. */
import { z } from 'zod'
import type { FirstRunInfo } from '../firstRun'
import { call, type CallTable } from '../rpc'

export const firstRunCalls = {
  /** The starter plans for this machine's GPU, the other tools' folders and servers found here, and the free space. */
  firstRun: call('view').returns<FirstRunInfo>(),
  /**
   * Starts starter plan `id`: builds its engine's environment in the background, unless it is ready, and queues its
   * model's files; resolves once they are queued.
   */
  startStarter: call('manage', z.string()).returns(),
} satisfies CallTable
