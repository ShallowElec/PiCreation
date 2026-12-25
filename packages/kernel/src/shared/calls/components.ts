/** Calls on the runtimes the app provides to plugins. */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'

// Any name: the kernel answers one it does not have as not found.
const componentId = z.string()
const runtimeAdmin = { scope: 'admin', worker: 'machine', serverBlock: 'runtimes' } as const

export const componentsCalls = {
  /** Downloads a runtime, or its update; resolves when it is done. */
  componentInstall: call(runtimeAdmin, componentId).returns(),
  /** Deletes what the app downloaded of a runtime. */
  componentRemove: call(runtimeAdmin, componentId).returns(),
  /** Looks on the machine again and asks for newer versions. */
  componentCheck: call(runtimeAdmin).returns(),
} satisfies CallTable
