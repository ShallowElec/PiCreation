/** Calls on the runtimes the app provides to plugins. */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'

// Any name: the kernel answers one it does not have as not found.
const componentId = z.string()

export const componentsCalls = {
  /** Downloads a runtime, or its update; resolves when it is done. */
  componentInstall: call('admin', componentId).returns(),
  /** Deletes what the app downloaded of a runtime. */
  componentRemove: call('admin', componentId).returns(),
  /** Looks on the machine again and asks for newer versions. */
  componentCheck: call('admin').returns(),
} satisfies CallTable
