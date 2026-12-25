/** Calls for picking paths on the kernel's machine without a native dialog. */
import { z } from 'zod'
import type { Folder, Place } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'

/**
 * Browsing for a field of the machine's, such as where models download to, rather than one of the person's own: it needs
 * `admin`, and on a server it browses the machine its worker runs on.
 */
const forMachine = z.literal('machine').optional()

/** How a person on a server sees the folder they are kept to, where their browsing starts and the paths they see do. */
export const OWN_FOLDER = '我的文件夹'

const folder = { scope: 'own', worker: 'machine', forward: 'folder' } as const

export const filesCalls = {
  /** What is in a folder, for picking paths without a native dialog. */
  listFolder: call(folder, absolutePath('文件夹'), forMachine).returns<Folder>({ plumbing: 'Browses for a path another action takes' }),
  /** Where to start browsing: the home folder, the projects folder, the drives. */
  folderRoots: call(folder, forMachine).returns<Place[]>({ plumbing: 'Browses for a path another action takes' }),
} satisfies CallTable
