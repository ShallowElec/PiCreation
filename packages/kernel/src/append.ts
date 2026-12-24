import { mkdir, open, readFile, truncate } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeAtomic } from './project'

/** What `appendWhole` may be told: with `sync` the text is on the disk once it resolves; an empty file begins with `start`. */
interface Append {
  mode?: number
  sync?: boolean
  start?(): string
  /** Kept by one who appends again what failed, `text` after the first `whole` bytes: what is left of it is cut off first. */
  torn?: { whole?: number; text?: string }
}

/**
 * Appends `text`, whole lines, to `file`, which is made when it is not there, or leaves the file as it was: of what does not
 * fit on a full disk a part is written, and the next line would go on from it. Where that part could not be cut off, or the
 * process ended first, it stays a line of its own, which whoever reads the file passes over.
 */
export async function appendWhole(file: string, text: string, { mode, sync = false, start, torn = {} }: Append = {}): Promise<void> {
  const handle = await open(file, 'a+', mode).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    // Its own folder alone: that of a project that is gone, as its disk was unplugged, is not made again in its place.
    await mkdir(dirname(file)).catch((made: NodeJS.ErrnoException) => {
      if (made.code !== 'EEXIST') throw made
    })
    return open(file, 'a+', mode)
  })
  try {
    let { size } = await handle.stat()
    if (torn.whole !== undefined && size > torn.whole) {
      const written = Buffer.from(torn.text ?? '')
      const left = await handle.read(Buffer.alloc(written.length + 1), 0, written.length + 1, torn.whole)
      // Not when another's line is there, who read the file meanwhile and cut it to its last whole line, or wrote after it.
      const own = left.buffer.subarray(0, left.bytesRead).equals(written.subarray(0, left.bytesRead))
      if (own) await truncate(file, (size = torn.whole))
    }
    delete torn.whole
    const last = size > 0 ? (await handle.read(Buffer.alloc(1), 0, 1, size - 1)).buffer.toString() : ''
    const before = size === 0 ? (start?.() ?? '') : last === '\n' ? '' : '\n'
    try {
      await handle.appendFile(before + text)
      if (sync) await handle.datasync()
    } catch (error) {
      // By its path, as Windows cuts no file open for appending only. Why the line failed says more than why this did.
      await truncate(file, size).catch(() => Object.assign(torn, { whole: size, text: before + text }))
      throw error
    }
  } finally {
    // The text is in the file or cut off again by now: told of an error here, whoever adds it would add it once more.
    await handle.close().catch(() => undefined)
  }
}

/** A file that lines are added to one after another. Lines that could not be written are written with the next. */
export class Lines {
  readonly #file: string
  readonly #mode: number | undefined
  readonly #lock: (() => Promise<() => Promise<void>>) | undefined
  #unwritten = ''
  #torn = {}
  #writing: Promise<void> = Promise.resolve()

  /** `lock` keeps others who write the file from it until what it gives is called. */
  constructor(file: string, mode?: number, lock?: () => Promise<() => Promise<void>>) {
    this.#file = file
    this.#lock = lock
    this.#mode = mode
  }

  /** Adds `line`; resolves once it is on the disk, and rejects when it is not, though it is still to be written then. */
  add(line: string): Promise<void> {
    this.#unwritten += `${line}\n`
    const written = this.#writing.then(() => this.#write())
    // Whoever added the line hears why.
    this.#writing = written.catch(() => undefined)
    return written
  }

  /** Settles once every line added so far is written, or could not be when tried once more. */
  settled(): Promise<void> {
    this.#writing = this.#writing.then(() => this.#write()).catch(() => undefined)
    return this.#writing
  }

  /**
   * Has the file hold what `change` makes of its text, the lines not written yet at its end, in one step: a crash leaves
   * the one or the other. A line added once `change` was called is written after it.
   */
  rewrite(change: (text: string) => string): Promise<void> {
    const rewriting = async () => {
      const there = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      const waiting = this.#unwritten
      await writeAtomic(this.#file, change((there && !there.endsWith('\n') ? `${there}\n` : there) + waiting), this.#mode)
      this.#unwritten = this.#unwritten.slice(waiting.length)
      this.#torn = {}
    }
    const written = this.#writing.then(() => this.#alone(rewriting))
    this.#writing = written.catch(() => undefined)
    return written
  }

  async #write(): Promise<void> {
    const text = this.#unwritten
    if (!text) return
    // On the disk at once, as some disks say only then, or as the file is closed, that a quota is used up.
    await this.#alone(() =>
      appendWhole(this.#file, text, { sync: true, torn: this.#torn, ...(this.#mode === undefined ? {} : { mode: this.#mode }) }),
    )
    this.#unwritten = this.#unwritten.slice(text.length)
  }

  async #alone(work: () => Promise<void>): Promise<void> {
    const unlock = await this.#lock?.()
    try {
      await work()
    } finally {
      await unlock?.()
    }
  }
}
