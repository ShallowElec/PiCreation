/**
 * The folders of the people a server's owner deleted, `<root>/archive/<name>-<yyyy-mm-dd>/`: a person's folder
 * `people/<account>/` moves there whole, so it can move back (`restore`), and is deleted for good only from there
 * (`purge`), never anywhere a link or a damaged entry would lead.
 */
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { jailedTo } from '../jail'
import { KernelError } from '../shared/rpc'

const ARCHIVE = 'archive'

const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** Whether `path` is there. */
const present = (path: string) =>
  stat(path).then(
    () => true,
    (error: unknown) => {
      if (gone(error)) return false
      throw error
    },
  )

/** `name` as a folder's name: no separators, control characters or leading dots, which could lead out of the archive. */
const folderName = (name: string) => name.replace(/[/\\\p{C}]/gu, '_').replace(/^\.+/, '_') || '_'

/** The day of `at` as `yyyy-mm-dd`, in the server's time zone, as its owner reads the folder's name. */
function day(at: number): string {
  const date = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

export class Archive {
  readonly #root: string

  constructor(root: string) {
    this.#root = root
  }

  #person(account: string): string {
    return join(this.#root, 'people', account)
  }

  /**
   * Moves `account`'s folder into the archive as `<name>-<day of at>`, another number added when that is taken; answers
   * the folder's name there. A person who never had a folder gets an empty one, so restoring finds one.
   */
  async put(account: string, name: string, at: number): Promise<string> {
    const archive = join(this.#root, ARCHIVE)
    await mkdir(archive, { recursive: true, mode: 0o700 })
    const base = `${folderName(name)}-${day(at)}`
    let folder = base
    for (let n = 2; await present(join(archive, folder)); n++) folder = `${base}-${n}`
    await rename(this.#person(account), join(archive, folder)).catch(async (error: unknown) => {
      if (!gone(error)) throw error
      await mkdir(join(archive, folder))
    })
    return folder
  }

  /** Moves the archived `folder` back to `account`'s; refused while that person has a folder again. */
  async restore(folder: string, account: string): Promise<void> {
    const to = this.#person(account)
    if (await present(to)) throw new KernelError('conflict', '这个成员的文件夹已经存在，没有覆盖')
    await rename(await this.#inside(folder), to)
  }

  /** Deletes the archived `folder` for good; nothing when it is gone already. */
  async purge(folder: string): Promise<void> {
    await rm(await this.#inside(folder), { recursive: true, force: true })
  }

  /** The path of the archived `folder`, followed through any link; refused unless that is a folder inside the archive. */
  async #inside(folder: string): Promise<string> {
    const archive = join(this.#root, ARCHIVE)
    const refused = new KernelError('refused', '只能删除归档文件夹里的内容')
    const at = await jailedTo(archive, join(archive, folder)).catch((error: unknown) => {
      throw error instanceof KernelError ? refused : error
    })
    if (at === (await jailedTo(archive, archive))) throw refused
    return at
  }
}
