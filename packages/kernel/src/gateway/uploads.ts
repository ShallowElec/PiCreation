/**
 * Uploads in parts: a picture, project file or plugin archive larger than `UPLOAD_PART`, which a platform's proxy may
 * cut off or refuse as one request, comes as `PUT /uploads/<id>/<n>?of=<count>&to=<path>`, `id` 32 hex the page made and `n` from 0, and
 * `GET /uploads/<id>` answers the numbers of the parts kept, so a page whose request was cut off sends only the rest.
 * Each person's are kept apart, as `<root>/uploads/<account>/<id>/<n>`: the same id from someone else is another
 * upload. The part that completes one sends the whole on to `to` as one body (`serve.ts`), and then the parts go; any
 * left go 24 hours after their last part came.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const KEEP_MS = 24 * 60 * 60_000

/** The names in `dir`; none when there is no such folder. */
const names = (dir: string): Promise<string[]> =>
  readdir(dir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })

export class Uploads {
  readonly #dir: string
  readonly #now: () => number

  constructor(root: string, now: () => number) {
    this.#dir = join(root, 'uploads')
    this.#now = now
  }

  #folder(account: string, id: string): string {
    return join(this.#dir, account, id)
  }

  /** The numbers of the parts kept of `account`'s upload `id`, in order. */
  async received(account: string, id: string): Promise<number[]> {
    return (await names(this.#folder(account, id)))
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b)
  }

  /**
   * Keeps `body` as part `n`. It counts as received only once all of it came, so one cut off is sent again; a request
   * cut off rejects.
   */
  async put(account: string, id: string, n: number, body: Readable): Promise<void> {
    const folder = this.#folder(account, id)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const part = join(folder, String(n))
    await pipeline(body, createWriteStream(`${part}.part`, { mode: 0o600 }))
    await rename(`${part}.part`, part)
  }

  /** Parts 0 to `count` - 1 as one body, and its length; null while one of them is missing. */
  async whole(account: string, id: string, count: number): Promise<{ stream: Readable; length: number } | null> {
    const kept = new Set(await this.received(account, id))
    const parts = Array.from({ length: count }, (_, n) => n)
    if (!parts.every((n) => kept.has(n))) return null
    const files = parts.map((n) => join(this.#folder(account, id), String(n)))
    const sizes = await Promise.all(files.map(async (file) => (await stat(file)).size))
    async function* read() {
      for (const file of files) yield* createReadStream(file)
    }
    return { stream: Readable.from(read()), length: sizes.reduce((sum, size) => sum + size, 0) }
  }

  /** Removes `account`'s upload `id`. */
  remove(account: string, id: string): Promise<void> {
    return rm(this.#folder(account, id), { recursive: true, force: true })
  }

  /** Removes the uploads whose last part came 24 hours ago or more, which their pages gave up on. */
  async sweep(): Promise<void> {
    for (const account of await names(this.#dir))
      for (const id of await names(join(this.#dir, account))) {
        const folder = this.#folder(account, id)
        if (this.#now() - (await stat(folder)).mtimeMs >= KEEP_MS) await rm(folder, { recursive: true, force: true })
      }
  }
}
