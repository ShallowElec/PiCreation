/** Calls of the first run: what this machine offers to start with, and starting the plan picked. */
import { z } from 'zod'
import type { FirstRunInfo } from '../firstRun'
import { call, type CallTable } from '../rpc'

export const firstRunCalls = {
  /**
   * The plugins' starter plans that fit this machine, each with the size of what starting it queues as the model's site
   * tells it now, the other tools' folders found here, and the free space.
   */
  firstRun: call('view').returns<FirstRunInfo>(),
  /**
   * Starts starter plan `id` (`<plugin>/<plan id>`): queues its model's diffusers folder and builds its engine's
   * environment in the background, unless it is ready; resolves once the files are queued.
   */
  startStarter: call('manage', z.string()).returns(),
} satisfies CallTable
