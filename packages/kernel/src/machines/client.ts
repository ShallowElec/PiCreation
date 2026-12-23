/**
 * A worker's calls, streams and files over HTTP, as its client reaches them through a transport, for as long as one
 * connection lasts. What fails because the worker could not be reached, or because the connection ended, is an
 * `Unreachable`, worth trying again once the machine is back; an answer of the worker's that refuses is a
 * `KernelError`, as in the kernel.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ACCOUNT_HEADER, type Account } from '../shared/calls/worker'
import { DISK_FULL, NO_ROOM, saying } from '../shared/reason'
import { KernelError, STATUS, type ErrorCode } from '../shared/rpc'

/**
 * How long a stream may stay silent before it counts as lost. The worker sends a keepalive every 25 s; a connection that
 * died without a reset, such as one through a network that went away, sends nothing more and never closes.
 */
export const SILENT_MS = 90_000

/** The worker could not be reached, or the connection to it ended. */
export class Unreachable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'Unreachable'
  }
}

/** One Server-Sent Event: its `event` field, and its data lines joined. */
export interface Sent {
  type: string
  data: string
}

const CODES = new Map(Object.entries(STATUS).map(([code, status]) => [status, code as ErrorCode]))

/**
 * What the worker answered a request it refused: the kernel's error by its code, or else by the status; a wrong token
 * (401) is one it will refuse again. An answer that is no kernel's JSON, such as a proxy's page, has its status only. A
 * worker cannot say whose disk is full, which `diskFull` does.
 */
async function refusal(res: Response, diskFull: () => string): Promise<KernelError> {
  const answered = (res.headers.get('content-type')?.includes('json') ? await res.json() : {}) as {
    error?: unknown
    code?: unknown
    detail?: unknown
  }
  const code =
    typeof answered.code === 'string'
      ? (answered.code as ErrorCode)
      : (CODES.get(res.status) ?? (res.status === 401 ? 'forbidden' : 'internal'))
  const said = typeof answered.error === 'string' ? answered.error : `远程机器出错（状态码 ${res.status}）`
  return new KernelError(code, said.replace(NO_ROOM, diskFull()), {
    detail: typeof answered.detail === 'string' ? answered.detail : undefined,
  })
}

export class WorkerClient {
  readonly #base: string
  readonly #auth: { authorization: string }
  /** Aborts, with an `Unreachable`, when the connection this client is for ends: what it still waits for then fails. */
  readonly #connection: AbortSignal
  readonly #diskFull: () => string
  #heardAt = 0

  /** `diskFull` is what a person hears when the worker's disk is full; without it the worker is a server's. */
  constructor(baseUrl: string, token: string, connection: AbortSignal, diskFull = () => DISK_FULL) {
    this.#base = baseUrl
    this.#auth = { authorization: `Bearer ${token}` }
    this.#connection = connection
    this.#diskFull = diskFull
  }

  /** When the worker was last heard from, an answer or a stream's bytes, keepalives included; 0 before it was. */
  get heardAt(): number {
    return this.#heardAt
  }

  /** The caller's `signal` and the connection's together. */
  #either(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, this.#connection]) : this.#connection
  }

  /** What `error` means for a request on `signal`: the reason it was aborted for, or the connection failing. */
  #failure(signal: AbortSignal, error: unknown, what: string): unknown {
    if (signal.aborted) return signal.reason
    if (error instanceof Unreachable || error instanceof KernelError) return error
    return new Unreachable(saying(what, error), { cause: error })
  }

  /** `fetch` of `path`, with what failed to reach the worker as `Unreachable` and a refusal as `KernelError`. */
  async #fetch(path: string, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
    let res: Response
    try {
      res = await fetch(`${this.#base}${path}`, { ...init, headers: { ...this.#auth, ...init.headers } })
    } catch (error) {
      throw this.#failure(init.signal, error, '连不上远程机器')
    }
    this.#heardAt = Date.now()
    if (!res.ok) throw await refusal(res, this.#diskFull)
    return res
  }

  /** Reads a body; the connection going while it does is `Unreachable`. */
  async #read<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    try {
      return await read()
    } catch (error) {
      throw this.#failure(signal, error, '远程机器的答复中断了')
    }
  }

  /** Makes call `name` of the worker's. */
  async call<T>(name: string, args: unknown[], caller?: AbortSignal): Promise<T> {
    const signal = this.#either(caller)
    const res = await this.#fetch(`/rpc/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(args),
      signal,
    })
    return (await this.#read(signal, () => res.json())) as T
  }

  /**
   * Opens the Server-Sent Events at `path`; resolves once the worker answered, with the events as they come. They end
   * when the worker ends them, and fail as `Unreachable` when the connection goes or stays silent too long.
   */
  async stream(path: string, caller?: AbortSignal): Promise<AsyncGenerator<Sent>> {
    const silent = new AbortController()
    const signal = AbortSignal.any([this.#either(caller), silent.signal])
    const res = await this.#fetch(path, { signal })
    if (!res.body) throw new Unreachable('远程机器没有发来事件')
    return this.#events(res.body, signal, silent)
  }

  async *#events(body: ReadableStream<Uint8Array>, signal: AbortSignal, silent: AbortController): AsyncGenerator<Sent> {
    const timer = setTimeout(() => silent.abort(new Unreachable('远程机器很久没有消息，连接可能已经断开')), SILENT_MS)
    const decoder = new TextDecoder()
    let buffer = ''
    let type = 'message'
    let data: string[] = []
    try {
      for await (const chunk of body) {
        timer.refresh()
        this.#heardAt = Date.now()
        buffer += decoder.decode(chunk, { stream: true })
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end).replace(/\r$/, '')
          buffer = buffer.slice(end + 1)
          if (line === '') {
            if (data.length) yield { type, data: data.join('\n') }
            type = 'message'
            data = []
          } else if (!line.startsWith(':')) {
            const colon = line.indexOf(':')
            const field = colon < 0 ? line : line.slice(0, colon)
            const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
            if (field === 'event') type = value
            else if (field === 'data') data.push(value)
          }
        }
      }
    } catch (error) {
      throw this.#failure(signal, error, '和远程机器的连接断了')
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Sends `file`, `size` bytes hashing to `sha256`, into the worker's store, as a stream: a video is gigabytes. `sent`
   * hears how many bytes went so far; `account` is who it is for, which a server's worker is told.
   */
  async put(
    sha256: string,
    file: string,
    size: number,
    caller?: AbortSignal,
    sent?: (bytes: number) => void,
    account?: Account,
  ): Promise<void> {
    const signal = this.#either(caller)
    const read = createReadStream(file)
    const body = Readable.toWeb(read) as ReadableStream<Uint8Array>
    let bytes = 0
    if (sent) read.on('data', (chunk) => sent((bytes += chunk.length)))
    const init: RequestInit & { signal: AbortSignal; duplex: 'half' } = {
      method: 'PUT',
      headers: { 'content-length': String(size), ...(account ? { [ACCOUNT_HEADER]: account.id } : {}) },
      body,
      // A body that streams goes one way at a time, as fetch requires to be said.
      duplex: 'half',
      signal,
    }
    const res = await this.#fetch(`/files/${sha256}`, init)
    await this.#read(signal, () => res.arrayBuffer())
  }

  /** The bytes at `path`; null when the worker has none there now. */
  async bytes(path: string, caller?: AbortSignal): Promise<Uint8Array | null> {
    const signal = this.#either(caller)
    try {
      const res = await this.#fetch(path, { signal })
      return new Uint8Array(await this.#read(signal, () => res.arrayBuffer()))
    } catch (error) {
      if (error instanceof KernelError && error.code === 'not-found') return null
      throw error
    }
  }

  /** Writes the file at `path` to `to`, refused unless it is `size` bytes hashing to `sha256`. */
  async download(path: string, to: string, { size, sha256 }: { size: number; sha256: string }, caller?: AbortSignal): Promise<void> {
    const signal = this.#either(caller)
    const res = await this.#fetch(path, { signal })
    if (!res.body) throw new Unreachable('远程机器没有发来文件')
    const hash = createHash('sha256')
    let received = 0
    const failure = (error: unknown) => this.#failure(signal, error, '从远程机器取文件时连接断了')
    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      // The bytes as they arrive: a failure here is the connection's; one writing them is this machine's own.
      async function* (chunks: AsyncIterable<Buffer>) {
        try {
          for await (const chunk of chunks) {
            received += chunk.byteLength
            // More than the worker said is refused as it comes, so a worker cannot fill the disk here.
            if (received > size) break
            hash.update(chunk)
            yield chunk
          }
        } catch (error) {
          throw failure(error)
        }
      },
      createWriteStream(to),
    )
    if (received !== size || hash.digest('hex') !== sha256) throw new Error('从远程机器取回的文件和它说的不一致')
  }
}
