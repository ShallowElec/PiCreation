/**
 * The folders the kernel makes for a call it hands to a plugin's process, such as a run, an edit or an export: under
 * one root the kernel makes once per run, a folder for each plugin, so a plugin's permission flags let it read and write
 * the folders of its own calls, and neither those of other plugins nor anything else of the system's temporary folder,
 * where an install stages a plugin and a Python environment is built.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export class RequestFolders {
  readonly root: string

  private constructor(root: string) {
    this.root = root
  }

  /**
   * Makes the root, a new folder of the system's temporary folder: its name cannot be guessed, and only this user can
   * enter it, so no other user of the machine can make it first or swap a folder in it for one of their own.
   */
  static async create(): Promise<RequestFolders> {
    return new RequestFolders(await mkdtemp(join(tmpdir(), 'picreation-requests-')))
  }

  /** The folder of plugin `plugin`'s calls; a manifest's id is `publisher.name`, so it names one folder of the root. */
  of(plugin: string): string {
    return join(this.root, plugin)
  }

  /** A new empty folder for one call of plugin `plugin`, its name starting with `kind`. */
  async folder(plugin: string, kind: string): Promise<string> {
    await mkdir(this.of(plugin), { recursive: true })
    return mkdtemp(join(this.of(plugin), `${kind}-`))
  }

  /** Removes the root with what calls left in it. */
  close(): Promise<void> {
    return rm(this.root, { recursive: true, force: true })
  }
}
