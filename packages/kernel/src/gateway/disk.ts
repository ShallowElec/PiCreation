/**
 * The server's disk, where everyone's projects, pictures and models are: below a floor of free space the gateway takes
 * no more uploads, so a person filling it cannot stop everyone else's projects from saving. The floor is the 2 GiB a
 * machine keeps free for a run's outputs and the system (`RESERVE`) whatever the disk's size: a share of a large disk
 * would hold back hundreds of gigabytes nobody needs.
 */
import { statfs } from 'node:fs/promises'
import { RESERVE } from '../shared/calls/machines'
import type { DiskInfo } from '../shared/gateway'

/** The free and total bytes of the filesystem `path` is on. */
export type DiskSpace = (path: string) => Promise<{ free: number; total: number }>

export const diskSpace: DiskSpace = async (path) => {
  const { bavail, blocks, bsize } = await statfs(path)
  return { free: bavail * bsize, total: blocks * bsize }
}

export class Disk {
  readonly #root: string
  readonly #space: DiskSpace
  readonly #changed: (disk: DiskInfo) => void
  #low: boolean | undefined

  /** `changed` hears the disk each time it is found below the floor after it was not, or the other way round. */
  constructor(root: string, space: DiskSpace, changed: (disk: DiskInfo) => void) {
    this.#root = root
    this.#space = space
    this.#changed = changed
  }

  /** The disk now. */
  async state(): Promise<DiskInfo> {
    const { free, total } = await this.#space(this.#root)
    const disk = { free, total, floor: RESERVE, low: free < RESERVE }
    if (this.#low !== undefined && this.#low !== disk.low) this.#changed(disk)
    this.#low = disk.low
    return disk
  }

  /** Whether `bytes` more can be written and leave the floor free. */
  async takes(bytes: number): Promise<boolean> {
    const { free, floor } = await this.state()
    return free - bytes >= floor
  }
}
