/** Calls of the first run: what this machine offers to start with, and starting the plan picked. */
import { z } from 'zod'
import type { ImportReport } from '../api'
import type { FirstRunInfo } from '../firstRun'
import { call, type CallTable } from '../rpc'

export const firstRunCalls = {
  /**
   * The plugins' starter plans that fit this machine, the other tools' folders found here, and the free space: what
   * the machine and the plugins tell, so nothing waits for a model site.
   */
  firstRun: call('view').returns<FirstRunInfo>(),
  /**
   * The bytes of what starting plan `id` queues, as its model's site tells it now; absent while the site does not
   * give every file's size. Fails, saying why, when the files cannot be read, and then the plan cannot start either.
   */
  starterSize: call('view', z.string()).returns<{ bytes?: number }>(),
  /**
   * Starts starter plan `id` (`<plugin>/<plan id>`): queues its model's diffusers folder and builds its engine's
   * environment in the background, unless it is ready; resolves once the files are queued.
   */
  startStarter: call('manage', z.string()).returns(),
  /**
   * Opens the sample board the app came with as a new project of the projects folder, a copy each time, so the board
   * itself never changes. Fails with `unavailable` when the app came without one.
   */
  openSampleBoard: call('manage').returns<ImportReport>(),
} satisfies CallTable
