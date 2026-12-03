/**
 * A worker's files by content, each at `<root>/<sha256>`: what its client sends for a run and what the run makes. The
 * key is the hash of the bytes, checked as they arrive, so the client sends a file the worker has once, and a file
 * under a key always holds those bytes. Files are written and read as streams: a video is gigabytes.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs'
import { access, mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { RESERVE } from './shared/calls/machines'
import { KernelError } from './shared/rpc'

/** A key: a SHA-256 in lowercase hex, which is also a file's name, so nothing else can name a path. */
const STORE_KEY = /^[0-9a-f]{64}$/
/** How long a file no job names is kept: long enough for a client to send a run's inputs and then the run. */
const UNREFERENCED_MS = 24 * 3600_000
/** How long a put's own file may be left: one that old was left by a put that stopped, not one still receiving. */
const PART_MS = 3600_000

const GIB = 1024 ** 3
const gib = (bytes: number) => (bytes / GIB).toFixed(1)

function keyOf(sha256: string): string {
  if (!STORE_KEY.test(sha256)) throw new KernelError('invalid', `${sha256} is not a SHA-256 in lowercase hex`)
  return sha256
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

export class FileStore {
  readonly #root: string
  /** Told when a put begins and ends, as one under way keeps the worker's machine on (`idleShutdown.ts`). */
  readonly #changed: () => void
  #putting = 0

  constructor(root: string, changed: () => void = () => undefined) {
    this.#root = root
    this.#changed = changed
  }

  /** How many files are being put now. */
  get putting(): number {
    return this.#putting
  }

  /**
   * Keeps `body`, `size` bytes said to hash to `sha256`. Refused before a byte is written when `size` does not fit the
   * disk with its reserve, and refused (nothing kept) when the bytes are more or fewer than `size` or hash otherwise.
   * The bytes go to a file of their own beside the store's and take its name only once checked.
   */
  async put(sha256: string, size: number, body: AsyncIterable<Uint8Array>): Promise<void> {
    const key = keyOf(sha256)
    if (!Number.isSafeInteger(size) || size < 0) throw new KernelError('invalid', `${size} is not a size in bytes`)
    await mkdir(this.#root, { recursive: true })
    const { bavail, bsize } = await statfs(this.#root)
    const free = bavail * bsize - RESERVE
    if (size > free) throw new KernelError('refused', `远程机器的磁盘空间不够：需要 ${gib(size)} GB，可用 ${gib(Math.max(0, free))} GB`)
    const hash = createHash('sha256')
    let received = 0
    const temp = join(this.#root, `${randomUUID()}.part`)
    this.#putting += 1
    this.#changed()
    try {
      await pipeline(
        body,
        async function* (chunks: AsyncIterable<Uint8Array>) {
          for await (const chunk of chunks) {
            received += chunk.byteLength
            // Stopped here, not after: the size is what the disk was checked for.
            if (received > size) throw new KernelError('invalid', `more than the ${size} bytes said`)
            hash.update(chunk)
            yield chunk
          }
        },
        createWriteStream(temp, { flags: 'wx', mode: 0o600 }),
      )
      if (received !== size) throw new KernelError('invalid', `${received} bytes, not the ${size} said`)
      if (hash.digest('hex') !== key) throw new KernelError('invalid', `the bytes do not hash to ${key}`)
      await rename(temp, join(this.#root, key))
    } finally {
      // Gone already once renamed; left by a refusal or a sender that went away.
      await rm(temp, { force: true })
      this.#putting -= 1
      this.#changed()
    }
  }

  /** Where the file `sha256` is, for a backend that reads it. */
  path(sha256: string): string {
    return join(this.#root, keyOf(sha256))
  }

  /**
   * Moves `file`, which must be on the store's disk, into the store under the hash of its bytes, and answers that hash
   * and its size: how a run's outputs are kept until its client has them.
   */
  async keep(file: string): Promise<{ sha256: string; size: number }> {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
    const sha256 = hash.digest('hex')
    const { size } = await stat(file)
    await mkdir(this.#root, { recursive: true })
    await rename(file, join(this.#root, sha256))
    return { sha256, size }
  }

  /**
   * Removes the files of no use any more, as of `now`: those `referenced` does not name that are older than a day, and
   * puts' own files left for an hour.
   */
  async sweep(referenced: ReadonlySet<string>, now: number): Promise<void> {
    const names = await readdir(this.#root).catch((error: unknown) => {
      if (missing(error)) return []
      throw error
    })
    for (const name of names) {
      const kept = STORE_KEY.test(name)
      if ((kept && referenced.has(name)) || (!kept && !name.endsWith('.part'))) continue
      const file = join(this.#root, name)
      // A put that ended meanwhile removed its file already.
      const changed = await stat(file).then(
        ({ mtimeMs }) => mtimeMs,
        (error: unknown) => {
          if (missing(error)) return null
          throw error
        },
      )
      if (changed !== null && now - changed > (kept ? UNREFERENCED_MS : PART_MS)) await rm(file, { force: true })
    }
  }

  /** Those of `sha256s` the store holds. */
  async has(sha256s: readonly string[]): Promise<string[]> {
    const held = await Promise.all(
      sha256s.map((sha256) =>
        access(join(this.#root, keyOf(sha256))).then(
          () => true,
          (error: unknown) => {
            if (missing(error)) return false
            throw error
          },
        ),
      ),
    )
    return sha256s.filter((_, i) => held[i])
  }

  /** The file `sha256` as a stream, with its size; null when the store does not hold it. */
  async get(sha256: string): Promise<{ size: number; stream: ReadStream } | null> {
    // Measured through the handle it is read with, so a file removed after it opened is still sent whole.
    const handle = await open(join(this.#root, keyOf(sha256))).catch((error: unknown) => {
      if (missing(error)) return null
      throw error
    })
    if (!handle) return null
    try {
      const { size } = await handle.stat()
      return { size, stream: handle.createReadStream() }
    } catch (error) {
      await handle.close()
      throw error
    }
  }
}
