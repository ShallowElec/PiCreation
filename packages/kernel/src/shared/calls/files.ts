/** Calls for picking paths on the kernel's machine without a native dialog. */
import { z } from 'zod'
import type { Folder, Place } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'

/**
 * Browsing for a field of the machine's, such as where models download to, rather than one of the person's own: it needs
 * `admin`, and on a server it browses the machine its worker runs on.
 */
const forMachine = z.literal('machine').optional()

export const filesCalls = {
  /** What is in a folder, for picking paths without a native dialog. */
  listFolder: call('own', absolutePath('文件夹'), forMachine).returns<Folder>(),
  /** Where to start browsing: the home folder, the projects folder, the drives. */
  folderRoots: call('own', forMachine).returns<Place[]>(),
} satisfies CallTable
