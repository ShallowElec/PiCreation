/**
 * The folders of the people a server's owner deleted, `<root>/archive/<name>-<yyyy-mm-dd>/`: a person's folder
 * `people/<account>/` moves there whole, so it can move back (`restore`), and is deleted for good only from there
 * (`purge`), never anywhere a link or a damaged entry would lead.
 */
import { mkdir, realpath, rename, rm, stat } from 'node:fs/promises'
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

  /** Check every target first. Keep the archive until its kernels are gone, so a failed purge can be retried. */
  async purge(folder: string, kernels: string[]): Promise<void> {
    const archived = await this.#inside(folder)
    const data = await Promise.all(kernels.map((id) => this.#inside(id, 'kernels')))
    for (const dir of data) await rm(dir, { recursive: true, force: true })
    await rm(archived, { recursive: true, force: true })
  }

  /** A link must not redirect even to a sibling: it may be another person's archive or kernel. */
  async #inside(folder: string, parent = ARCHIVE): Promise<string> {
    const refused = new KernelError('refused', parent === ARCHIVE ? '只能删除归档文件夹里的内容' : '只能删除已归档项目的内核文件夹')
    if (!folder || folder === '.' || folder === '..' || /[/\\]/.test(folder)) throw refused
    if (parent === 'kernels' && !/^[0-9a-f]{16}$/.test(folder)) throw refused
    const base = join(this.#root, parent)
    const at = await jailedTo(base, join(base, folder)).catch((error: unknown) => {
      throw error instanceof KernelError ? refused : error
    })
    if (at !== join(await realpath(this.#root), parent, folder)) throw refused
    return at
  }
}
