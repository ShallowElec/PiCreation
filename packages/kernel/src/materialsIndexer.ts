/**
 * Has files of 素材库 read in a process of its own at the lowest priority (`materials-indexer/`), so that a large or a
 * broken one holds up neither the kernel nor what the person is doing: pictures one at a time, and beside them the files
 * of linked folders, to work out their SHA-256, and the index, to tell whether it is whole. The process runs while there
 * is something to read, and never outlives the kernel.
 */
import { fork, type ChildProcess } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FileFacts, MaterialsIndexer } from './materials/materials'
import { giveWay, pluginEnvironment } from './processes'
import { KernelError } from './shared/rpc'
import type { ThumbWidth } from './shared/thumbs'

/** The picture to read, and how wide a small one of it to write to `small`, if one is wanted. */
export interface IndexerRequest {
  path: string
  small?: string | undefined
  width: ThumbWidth
  /** The file FFmpeg decoded it from, which still has the colour profile and the rights that got lost there. */
  of?: string | undefined
  /** Whether FFmpeg made it another shape than it has in that file. */
  squashed?: boolean | undefined
}
type Work = { read: IndexerRequest } | { hash: string } | { whole: [index: string, copyTo: string | undefined] }
/**
 * What the process is asked, under a number that its answer bears: a picture to read, the path of a file to hash, or that
 * of an index to look through (`isWhole`).
 */
export type IndexerWork = { id: number } & Work
/**
 * What a picture says, the hash of a file, whether an index is whole, or why it could not be read: in words for the person
 * and in those of what read it, or by the code the system gave.
 */
export type IndexerAnswer =
  { facts: FileFacts } | { hash: string } | { whole: boolean } | { reason: string; detail: string } | { code: string; detail: string }
/** `ready` once the process can work, then its answers, and what went wrong in it that no answer tells of. */
export type IndexerNews = 'ready' | { id: number; answer: IndexerAnswer } | { fault: string }

/** What the process did instead of answering. */
type Failure = 'ended' | 'took too long'

/** The process at work. */
interface Running {
  child: ChildProcess
  /** Whether it got so far that it can work. */
  ready: Promise<boolean>
  /** What hears each answer, by the number of what was asked. */
  asked: Map<number, (answer: IndexerAnswer | Failure) => void>
}

/** The process's entry beside this module, as `pluginHost.ts` has its own. */
const ENTRY = fileURLToPath(new URL(`./materials-indexer/index${extname(fileURLToPath(import.meta.url))}`, import.meta.url))
/** How long one file may take: on a busy computer little time is left for this process. */
const LIMIT_MINUTES = 5
/** What is gone through in a minute at least: a megabyte a second, which a drive far away still gives. */
const BYTES_A_MINUTE = 60e6
/** How often a file is gone through anew because the process ended at a picture it was reading meanwhile. */
const TRIES = 3
/** How long the process stays with nothing to read, as starting it takes longer than reading a picture. */
const IDLE_MS = 30_000

export class IndexerProcess implements MaterialsIndexer {
  /** Those sharp has a decoder for. */
  readonly formats = ['png', 'jpg', 'webp', 'gif', 'avif', 'tif', 'svg']
  readonly atOnce = 1
  readonly width: ThumbWidth = 512
  readonly #warn: (message: string, level?: 'error') => void
  readonly #entry: string
  #running: Running | null = null
  /** Settles when the last process started is gone. */
  #gone: Promise<void> = Promise.resolve()
  #idle: NodeJS.Timeout | undefined
  #lastId = 0
  /** Settles when the picture asked for last is read. */
  #busy: Promise<unknown> = Promise.resolve()
  #closed = false

  constructor(warn: (message: string, level?: 'error') => void, entry = ENTRY) {
    this.#warn = warn
    this.#entry = entry
  }

  read(path: string, small?: string, width: ThumbWidth = this.width): Promise<FileFacts> {
    return this.ask({ path, small, width })
  }

  /** Reads one picture as `request` says, once those asked before are read. */
  ask(request: IndexerRequest): Promise<FileFacts> {
    const reading = this.#busy.then(async () => {
      const answer = await this.#answer({ read: request }, LIMIT_MINUTES)
      if (typeof answer === 'object' && 'facts' in answer) return answer.facts
      // Nothing else ends the reading of a picture.
      if (answer === 'took too long') this.#stop()
      throw this.#error(answer, LIMIT_MINUTES)
    })
    this.#busy = Promise.allSettled([reading])
    return reading
  }

  /** The SHA-256 of the file at `path`, of `bytes` bytes. */
  async hash(path: string, bytes: number): Promise<string> {
    return (await this.#beside<{ hash: string }>({ hash: path }, bytes)).hash
  }

  /** Whether the index of a library at `path` is whole, or a copy of it that is made at `to` first. */
  async whole(path: string, to?: string): Promise<boolean> {
    return (await this.#beside<{ whole: boolean }>({ whole: [path, to] }, (await stat(path)).size)).whole
  }

  /** What the process answers to `work`, which goes through a file of `bytes` bytes beside the pictures. */
  async #beside<T extends IndexerAnswer>(work: Work, bytes: number): Promise<T> {
    const minutes = LIMIT_MINUTES + Math.ceil(bytes / BYTES_A_MINUTE)
    for (let tries = 1; ; tries++) {
      const answer = await this.#answer(work, minutes)
      if (typeof answer === 'object' && !('detail' in answer)) return answer as T
      if (answer !== 'ended' || this.#closed || tries === TRIES) throw this.#error(answer, minutes)
    }
  }

  /** Ends the process, whatever it is reading. */
  close(): Promise<void> {
    this.#closed = true
    this.#stop()
    return this.#gone
  }

  /** What the process says to `work`, or what it did instead within so many minutes. */
  async #answer(work: Work, minutes: number): Promise<IndexerAnswer | Failure> {
    if (this.#closed) throw new KernelError('unavailable', '素材库已关闭')
    clearTimeout(this.#idle)
    const running = (this.#running ??= this.#start())
    const id = ++this.#lastId
    const { promise, resolve } = Promise.withResolvers<IndexerAnswer | Failure>()
    running.asked.set(id, resolve)
    const late = setTimeout(() => resolve('took too long'), minutes * 60_000)
    try {
      if ((await Promise.race([running.ready, promise])) !== true) {
        // One that ends before it can read anything says nothing of the file it was started for.
        this.#stop()
        throw new KernelError('unavailable', '无法启动读取文件的进程')
      }
      running.child.send({ id, ...work } satisfies IndexerWork)
      return await promise
    } finally {
      clearTimeout(late)
      running.asked.delete(id)
      if (this.#running === running && running.asked.size === 0) this.#idle = setTimeout(() => this.#stop(), IDLE_MS).unref()
    }
  }

  /** What to tell of a file that was not read, by what the process answered. */
  #error(answer: IndexerAnswer | Failure, minutes: number): Error {
    if (this.#closed) return new KernelError('unavailable', '素材库已关闭')
    if (typeof answer === 'object' && 'code' in answer) return Object.assign(new Error(answer.detail), { code: answer.code })
    if (typeof answer === 'object' && 'reason' in answer) return new KernelError('refused', answer.reason, { cause: answer.detail })
    const reason = answer === 'took too long' ? `读取超过 ${minutes} 分钟，已跳过` : '读取时出错'
    return new KernelError('refused', reason, { cause: `the process reading it ${String(answer)}` })
  }

  #start(): Running {
    const child = fork(this.#entry, [], { serialization: 'advanced', env: pluginEnvironment() })
    const { promise: ready, resolve: begin } = Promise.withResolvers<boolean>()
    const running: Running = { child, ready, asked: new Map() }
    child.on('message', (news) => {
      const said = news as IndexerNews
      if (said === 'ready') begin(true)
      else if ('fault' in said) this.#warn(`the process that reads files: ${said.fault}`, 'error')
      else running.asked.get(said.id)?.(said.answer)
    })
    this.#gone = new Promise((resolve) => {
      const gone = () => {
        if (this.#running === running) this.#running = null
        begin(false)
        for (const hear of running.asked.values()) hear('ended')
        resolve()
      }
      child.once('exit', gone)
      child.on('error', (error) => {
        this.#warn(`the process that reads files failed: ${error.message}`)
        // One that never started has no exit to wait for.
        if (child.pid === undefined) gone()
      })
    })
    giveWay(child, 19, (message) => this.#warn(`the process that reads files ${message}`))
    return running
  }

  #stop(): void {
    clearTimeout(this.#idle)
    const running = this.#running
    this.#running = null
    running?.child.kill('SIGKILL')
  }
}
