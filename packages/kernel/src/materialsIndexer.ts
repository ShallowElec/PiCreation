/**
 * Has files of 素材库 read in a process of its own at the lowest priority (`materials-indexer/`), one at a time, so that
 * reading a large or a broken one holds up neither the kernel nor what the person is doing. The process runs while there
 * is something to read, and never outlives the kernel.
 */
import { fork, type ChildProcess } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FileFacts, MaterialsIndexer } from './materials/materials'
import { pluginEnvironment, putBehind } from './processes'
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
/**
 * `ready` once the process can read; then, for each request, what the file says, or why it cannot be read, in words for
 * the person and in those of what read it.
 */
export type IndexerAnswer = { ready: true } | { facts: FileFacts } | { reason: string; detail: string }

/** The process's entry beside this module, as `pluginHost.ts` has its own. */
const ENTRY = fileURLToPath(new URL(`./materials-indexer/index${extname(fileURLToPath(import.meta.url))}`, import.meta.url))
/** How long one file may take: on a busy computer little time is left for this process. */
const LIMIT_MINUTES = 5
/** How long the process stays with nothing to read, as starting it takes longer than reading a picture. */
const IDLE_MS = 30_000

export class IndexerProcess implements MaterialsIndexer {
  /** Those sharp has a decoder for. */
  readonly formats = ['png', 'jpg', 'webp', 'gif', 'avif', 'tif', 'svg']
  readonly atOnce = 1
  readonly width = 512
  readonly #warn: (message: string) => void
  readonly #entry: string
  #child: ChildProcess | null = null
  /** Settles when the last process started is gone. */
  #gone: Promise<void> = Promise.resolve()
  #idle: NodeJS.Timeout | undefined
  /** Settles when what was asked last is answered. */
  #busy: Promise<unknown> = Promise.resolve()
  #closed = false

  constructor(warn: (message: string) => void, entry = ENTRY) {
    this.#warn = warn
    this.#entry = entry
  }

  read(path: string, small?: string): Promise<FileFacts> {
    return this.ask({ path, small, width: this.width })
  }

  /** Reads one picture as `request` says, once those asked before are read. */
  ask(request: IndexerRequest): Promise<FileFacts> {
    const reading = this.#busy.then(() => this.#read(request))
    this.#busy = Promise.allSettled([reading])
    return reading
  }

  /** Ends the process, whatever it is reading. */
  close(): Promise<void> {
    this.#closed = true
    this.#stop()
    return this.#gone
  }

  async #read(request: IndexerRequest): Promise<FileFacts> {
    clearTimeout(this.#idle)
    const child = this.#child ?? (await this.#start())
    const answer = await this.#answer(child, request)
    if (this.#child) this.#idle = setTimeout(() => this.#stop(), IDLE_MS).unref()
    if (typeof answer === 'object' && 'facts' in answer) return answer.facts
    if (this.#closed) throw new KernelError('unavailable', '素材库已关闭')
    const said = typeof answer === 'object' && 'reason' in answer ? answer : null
    throw new KernelError(
      'refused',
      said?.reason ?? (answer === 'took too long' ? `读取超过 ${LIMIT_MINUTES} 分钟，已跳过` : '读取时出错'),
      {
        cause: said?.detail ?? `the process reading it ${String(answer)}`,
      },
    )
  }

  async #start(): Promise<ChildProcess> {
    if (this.#closed) throw new KernelError('unavailable', '素材库已关闭')
    const child = fork(this.#entry, [], { serialization: 'advanced', env: pluginEnvironment() })
    this.#child = child
    this.#gone = new Promise((resolve) => {
      const gone = () => {
        if (this.#child === child) this.#child = null
        resolve()
      }
      child.once('exit', gone)
      child.on('error', (error) => {
        this.#warn(`the process that reads files failed: ${error.message}`)
        // One that never started has no exit to wait for.
        if (child.pid === undefined) gone()
      })
    })
    putBehind(child, (message) => this.#warn(`the process that reads files ${message}`))
    // One that ends before it can read anything says nothing of the file it was started for.
    if (typeof (await this.#answer(child)) !== 'object') throw new KernelError('unavailable', '无法启动读取文件的进程')
    return child
  }

  /** What `child` says next, once `request` is sent to it, if given; or what it did instead. */
  async #answer(child: ChildProcess, request?: IndexerRequest): Promise<IndexerAnswer | 'ended' | 'took too long'> {
    const { promise, resolve } = Promise.withResolvers<IndexerAnswer | 'ended' | 'took too long'>()
    const heard = (answer: unknown) => resolve(answer as IndexerAnswer)
    const late = setTimeout(() => {
      resolve('took too long')
      this.#stop()
    }, LIMIT_MINUTES * 60_000)
    child.once('message', heard)
    void this.#gone.then(() => resolve('ended'))
    if (request) child.send(request)
    try {
      return await promise
    } finally {
      clearTimeout(late)
      child.off('message', heard)
    }
  }

  #stop(): void {
    clearTimeout(this.#idle)
    const child = this.#child
    this.#child = null
    child?.kill('SIGKILL')
  }
}
