import { mkdir, open, truncate } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Appends `text` to `file`, which is made when it is not there, or leaves the file as it was: of what does not fit on a full
 * disk a part is written, and the next line would go on from it. With `sync` it is on the disk once this resolves.
 */
export async function appendWhole(file: string, text: string, { mode, sync = false }: { mode?: number; sync?: boolean } = {}) {
  const handle = await open(file, 'a', mode)
  try {
    const { size } = await handle.stat()
    try {
      await handle.appendFile(text)
      if (sync) await handle.datasync()
    } catch (error) {
      // By its path, as Windows cuts no file open for appending only. Why the line failed says more than why this did.
      await truncate(file, size).catch(() => undefined)
      throw error
    }
  } finally {
    await handle.close()
  }
}

/** A file that lines are added to one after another. Lines that could not be written are written with the next. */
export class Lines {
  readonly #file: string
  readonly #mode: number | undefined
  #unwritten = ''
  #writing: Promise<void> = Promise.resolve()

  constructor(file: string, mode?: number) {
    this.#file = file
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

  async #write(): Promise<void> {
    const text = this.#unwritten
    if (!text) return
    // Its own folder alone: that of a project that is gone, as its disk was unplugged, is not made again in its place.
    await mkdir(dirname(this.#file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    await appendWhole(this.#file, text, this.#mode === undefined ? {} : { mode: this.#mode })
    this.#unwritten = this.#unwritten.slice(text.length)
  }
}
