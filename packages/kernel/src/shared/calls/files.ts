/** Calls for picking paths on the kernel's machine without a native dialog. */
import type { Folder, Place } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'

export const filesCalls = {
  /** What is in a folder, for picking paths without a native dialog. */
  listFolder: call('manage', absolutePath('文件夹')).returns<Folder>(),
  /** Where to start browsing: the home folder, the projects folder, the drives. */
  folderRoots: call('manage').returns<Place[]>(),
} satisfies CallTable
