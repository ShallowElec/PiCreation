/**
 * The app's log: what plugins and their engines say, and what the kernel itself notes, such as a plugin failing or a
 * run failing. The newest lines are kept in memory for pages and pushed to them in batches; every line also goes to
 * the kernel's console and to a file in the data folder, which a user can send along with a problem.
 */
import { mkdir, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LogLevel } from '@picreation/plugin-api'
import { appendWhole } from './append'
import { isFull, NO_ROOM } from './diskFloor'
import { onceAMinute } from './faults'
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
  /** A plugin's or engine's words as the log keeps them, which a failed run's card says too. */
  readonly shown: (message: string) => string
  readonly #consoleKept: boolean
  readonly #entries: LogEntry[] = []
  #pending: LogEntry[] = []
  #timer: NodeJS.Timeout | undefined
  #unseen = 0
  #seq = 0
  readonly #file: string | undefined
  /** The files whose last line could not be written, as on a full disk; the next one tries again. */
  readonly #failing = new Set<string>()
  readonly #once = onceAMinute()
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
   * Puts in the log that the kernel could not do `what`, for `error`. What fails again and again is told once a minute, and
   * a full disk, which fails every write there is, once for them all until nothing has failed for it for a minute.
   */
  failed(what: string, error: unknown): void {
    const said = `${what}: ${error instanceof Error ? error.message : String(error)}`
    if (isFull(error))
      this.#once(NO_ROOM, (more) => {
        if (more === 0) this.add('kernel', 'error', `${NO_ROOM} (${said})`)
      })
    else this.#once(what, (more) => this.add('kernel', 'error', more ? `${said} (${more} more times in the last minute)` : said))
  }

  /**
   * Puts a line in the log under plugin `plugin`, and in the plugin's own file too, `plugins/<plugin>.log` beside the
   * log's file, which starts over past the same size. `plugin` must be a plugin's id, which names no other folder.
   */
  addForPlugin(plugin: string, level: LogLevel, message: string): void {
    const entry = this.#add(plugin, level, message)
    if (!this.#file) return
    this.#append(join(dirname(this.#file), 'plugins', `${plugin}.log`), entry)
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
    if (this.#file) this.#append(this.#file, entry)
    this.#pending.push(entry)
    this.#timer ??= setTimeout(() => this.#flush(), PUSH_EVERY_MS)
    return entry
  }

  /** Pages are not offered a file that lacks the newest lines, which are in memory and on the console all the same. */
  state(): LogState {
    const file = this.#file && !this.#failing.has(this.#file) ? { file: this.#file } : {}
    return { entries: [...this.#entries], unseen: this.#unseen, ...file }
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

  /** Adds `entry` to `file` after those before it. That the file cannot be written is said once, until it can be again. */
  #append(file: string, entry: LogEntry): void {
    this.#writing = this.#writing
      .then(() => this.#write(file, entry))
      .then(
        () => void this.#failing.delete(file),
        (error: unknown) => {
          if (!this.#failing.has(file)) console.error(`[logs] could not write ${file}, trying again with each line:`, error)
          this.#failing.add(file)
        },
      )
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
    await appendWhole(file, text)
    this.#sizes.set(file, size + bytes)
  }
}
