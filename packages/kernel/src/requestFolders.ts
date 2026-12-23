/**
 * The folders the kernel makes for a call it hands to a plugin's process, such as a run, an edit or an export: under
 * one root the kernel makes once per run, a folder for each plugin, so a plugin's permission flags let it read and write
 * the folders of its own calls, and neither those of other plugins nor anything else of the system's temporary folder,
 * where an install stages a plugin and a Python environment is built. A worker's root is a folder of its data instead,
 * kept across runs, since its client may fetch a run's outputs after a restart.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KernelError } from './shared/rpc'

export class RequestFolders {
  readonly root: string
  /** Whether `close` removes the root: one made for this run is, a given one outlives it. */
  readonly #temporary: boolean

  private constructor(root: string, temporary: boolean) {
    this.root = root
    this.#temporary = temporary
  }

  /**
   * Makes the root `root`, kept across runs, or else a new folder of the system's temporary folder: its name cannot be
   * guessed, and only this user can enter it, so no other user of the machine can make it first or swap a folder in it
   * for one of their own.
   */
  static async create(root?: string): Promise<RequestFolders> {
    if (root !== undefined) {
      await mkdir(root, { recursive: true, mode: 0o700 })
      return new RequestFolders(root, false)
    }
    return new RequestFolders(await mkdtemp(join(tmpdir(), 'picreation-requests-')), true)
  }

  /** The folder of plugin `plugin`'s calls; a manifest's id is `publisher.name`, so it names one folder of the root. */
  of(plugin: string): string {
    return join(this.root, plugin)
  }

  /** A new empty folder for one call of plugin `plugin`, its name starting with `kind`. */
  async folder(plugin: string, kind: string): Promise<string> {
    try {
      await mkdir(this.of(plugin), { recursive: true })
      return await mkdtemp(join(this.of(plugin), `${kind}-`))
    } catch (error) {
      // The system's own words name a path, and a card would show them.
      throw new KernelError('unavailable', '无法创建临时文件夹：检查磁盘空间后重试', { cause: error })
    }
  }

  /** Removes a temporary root with what calls left in it. */
  async close(): Promise<void> {
    if (this.#temporary) await rm(this.root, { recursive: true, force: true })
  }
}
