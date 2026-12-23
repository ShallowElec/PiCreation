/**
 * The app's log: what plugins and their engines say, and what the kernel itself notes, such as a plugin failing or a
 * run failing. The newest lines are kept in memory for pages and pushed to them in batches; every line also goes to
 * the kernel's console and to a file in the data folder, which a user can send along with a problem.
 */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LogLevel } from '@picreation/plugin-api'
import type { LogBatch, LogEntry, LogState } from './shared/api'

export interface LogOptions {
  /** The file every line is appended to; it starts over past `fileBytes`, keeping the one before as `<name>.1`. */
  file?: string
  /** How many lines pages can read back. */
  keep?: number
  fileBytes?: number
  /**
   * How a line from a plugin or its engine is kept (`shownWith`), as people send the file along; the console gets it
   * whole. The kernel's own lines name the files they are about.
   */
  shown?: (message: string) => string
  /** Whether the console is a file as well, as a worker's is on a remote machine, and so gets each line as it is kept. */
  consoleKept?: boolean
}

/** A batch every quarter second at most: an engine can print hundreds of lines a second while it loads. */
const PUSH_EVERY_MS = 250

export class Logs {
  readonly #push: (batch: LogBatch) => void
  readonly #keep: number
  readonly #fileBytes: number
  /** A plugin's or engine's words as the log keeps them, for a line of the kernel's own that holds some. */
  readonly shown: (message: string) => string
  readonly #consoleKept: boolean
  readonly #entries: LogEntry[] = []
  #pending: LogEntry[] = []
  #timer: NodeJS.Timeout | undefined
  #unseen = 0
  #seq = 0
  #file: string | undefined
  /** Each file's size, once known; writes go one after another so the counts stay true. */
  readonly #sizes = new Map<string, number>()
  #writing = Promise.resolve()

  constructor(
    push: (batch: LogBatch) => void,
    { file, keep = 1000, fileBytes = 2 * 1024 * 1024, shown = String, consoleKept = false }: LogOptions = {},
  ) {
    this.#push = push
    this.#file = file
    this.#keep = keep
    this.#fileBytes = fileBytes
    this.shown = shown
    this.#consoleKept = consoleKept
  }

  add(source: string, level: LogLevel, message: string): void {
    this.#add(source, level, message)
  }

  /**
   * Puts a line in the log under plugin `plugin`, and in the plugin's own file too, `plugins/<plugin>.log` beside the
   * log's file, which starts over past the same size. `plugin` must be a plugin's id, which names no other folder.
   */
  addForPlugin(plugin: string, level: LogLevel, message: string): void {
    const entry = this.#add(plugin, level, message)
    if (!this.#file) return
    const file = join(dirname(this.#file), 'plugins', `${plugin}.log`)
    this.#writing = this.#writing
      .then(() => this.#write(file, entry))
      .catch((error: unknown) => console.error(`[logs] could not write ${file}:`, error))
  }

  #add(source: string, level: LogLevel, message: string): LogEntry {
    const kept = source === 'kernel' ? message : this.shown(message)
    const entry: LogEntry = { seq: ++this.#seq, time: Date.now(), source, level, message: kept }
    this.#entries.push(entry)
    if (this.#entries.length > this.#keep) this.#entries.shift()
    // Only errors are counted for the person: a warning, such as an engine's stderr while it loads, asks nothing of them.
    if (level === 'error') this.#unseen += 1
    const line = `[${source}] ${this.#consoleKept ? kept : message}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
    if (this.#file) {
      this.#writing = this.#writing.then(async () => {
        // Read when the line's turn comes: a write before it may have failed and turned the file off.
        const file = this.#file
        if (!file) return
        await this.#write(file, entry).catch((error: unknown) => {
          // The lines stay in memory and on the console; a file that cannot be written is not offered to pages.
          this.#file = undefined
          console.error(`[logs] stopped writing ${file}:`, error)
        })
      })
    }
    this.#pending.push(entry)
    this.#timer ??= setTimeout(() => this.#flush(), PUSH_EVERY_MS)
    return entry
  }

  state(): LogState {
    return { entries: [...this.#entries], unseen: this.#unseen, ...(this.#file ? { file: this.#file } : {}) }
  }

  get unseen(): number {
    return this.#unseen
  }

  /** The user has seen the errors so far; pages hear the count drop at once. */
  markSeen(): void {
    this.#unseen = 0
    this.#flush()
  }

  /** Pushes what is pending and waits for the file to have every line. */
  async close(): Promise<void> {
    if (this.#pending.length) this.#flush()
    await this.#writing
  }

  #flush(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const entries = this.#pending
    this.#pending = []
    this.#push({ entries, unseen: this.#unseen })
  }

  async #write(file: string, entry: LogEntry): Promise<void> {
    const text = `${new Date(entry.time).toISOString()} ${entry.level.toUpperCase().padEnd(5)} [${entry.source}] ${entry.message}\n`
    const bytes = Buffer.byteLength(text)
    let size = this.#sizes.get(file)
    if (size === undefined) {
      await mkdir(dirname(file), { recursive: true })
      size = await stat(file).then(
        (s) => s.size,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return 0
          throw error
        },
      )
    }
    if (size > 0 && size + bytes > this.#fileBytes) {
      await rename(file, file.replace(/(\.[^./\\]+)?$/, '.1$1'))
      size = 0
    }
    await appendFile(file, text)
    this.#sizes.set(file, size + bytes)
  }
}
