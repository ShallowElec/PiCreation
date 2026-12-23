/**
 * sd-server's native async API, `/sdcpp/v1` (its examples/server/api.md at the pinned release): a job is submitted to
 * `img_gen` or `vid_gen`, which answers 202 with its id, is looked at under `jobs/{id}` until it is completed, failed
 * or cancelled, and is called off at `jobs/{id}/cancel`, which a running job heeds at its next step. What it made comes
 * inline, in base64. Plain `fetch` reaches it, not `context.net.fetch`: the server is on this machine, so the user's
 * proxy has no business with it, and a video's answer can be bigger than `net.fetch` takes.
 */
import type { CancelSignal } from '@picreation/plugin-api'
import type { Server } from './engine.ts'
import { GIB, gib, type Short } from './memory.ts'

export interface JobProgress {
  stage: string
  completed: number | null
  total: number | null
}

export interface Job {
  id: string
  status: 'queued' | 'generating' | 'completed' | 'failed' | 'cancelled'
  progress?: JobProgress
  /** The latest preview, a PNG, of step `step` of sampling pass `pass`. */
  preview?: { pass: number; step: number; b64_json: string } | null
  result?: unknown
  error?: { code?: string; message?: string } | null
}

export interface Capabilities {
  preview_modes?: string[]
  output_formats_by_mode?: Record<string, string[]>
}

/** How often a job is looked at: about a step of a small model on a fast GPU. */
const POLL_MS = 500

/** What an error answer says: `{"error": "…"}`, sometimes with a `message`, or plain text. */
function reason(text: string): string {
  try {
    const { error, message } = JSON.parse(text) as { error?: unknown; message?: unknown }
    return [error, message].filter((s) => typeof s === 'string').join('：') || text
  } catch {
    return text // not JSON: the text is the reason
  }
}

/** What sd.cpp says when a part of a run fits neither the card nor its limit: what it needs of each, and what each has left. */
const CARD_FULL =
  /need ([\d.]+) MB device \/ ([\d.]+) MB budget, available (?:([\d.]+) MB|unknown) device \/ (?:([\d.]+) MB|unlimited) budget/
/** What it says when the computer's own memory does not hold what the card has no room for. */
const RAM_FULL = /RAM \w+ capacity exceeded|^out of memory$/

/** A run a part of which was `short` of memory on the card. */
export class CardFull extends Error {
  /** The app's code for it (`RunError`). */
  readonly code = 'out_of_memory'
  readonly short: Short

  constructor(short: Short) {
    // Less than a tenth of a GB would read as none.
    super(`显存不足：还需 ${gib(Math.max(short.card, short.limit, GIB / 10))}`)
    this.short = short
  }
}

/** A failed job's error in words for the user; sd.cpp's message stays for what the app has no words for. */
function explain(error: Job['error']): Error {
  const message = error?.message ?? '未知错误'
  const full = CARD_FULL.exec(message)
  if (full) {
    const [needed, allowed, free, left] = full.slice(1).map((mb) => Number(mb ?? Infinity) * 2 ** 20)
    return new CardFull({ card: needed! - free!, limit: allowed! - left! })
  }
  if (RAM_FULL.test(message)) return new Error('内存不足：关闭其他程序后重试')
  return new Error(`stable-diffusion.cpp 生成失败：${message}`)
}

/** Resolves after `ms`, or at once when `signal` aborts, so a run called off is cancelled without waiting a poll. */
function pause(ms: number, signal?: CancelSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

export class SdClient {
  readonly #server: Server
  readonly #pollMs: number

  constructor(server: Server, pollMs = POLL_MS) {
    this.#server = server
    this.#pollMs = pollMs
  }

  /** What the model the server was started with can do: its preview modes and its output formats by mode. */
  capabilities(): Promise<Capabilities> {
    return this.#call('GET', '/sdcpp/v1/capabilities')
  }

  /**
   * Submits a job and follows it, handing `seen` each look at it until it ends; resolves with its result. Once `signal`
   * aborts, the job is cancelled and the run rejects with the signal's reason when the job has stopped. A job keeps
   * generating until its next step, which on a large video model takes many seconds, so it is still looked at only
   * every poll, and `seen` is no longer told.
   */
  async run(route: 'img_gen' | 'vid_gen', body: object, signal: CancelSignal, seen: (job: Job) => Promise<void>): Promise<unknown> {
    const { id } = await this.#call<{ id: string }>('POST', `/sdcpp/v1/${route}`, body)
    const path = `/sdcpp/v1/jobs/${encodeURIComponent(id)}`
    let cancelled = false
    for (;;) {
      if (signal.aborted && !cancelled) {
        cancelled = true
        await this.#call('POST', `${path}/cancel`)
      }
      const job = await this.#call<Job>('GET', path)
      if (job.status === 'failed') throw explain(job.error)
      if (signal.aborted && (job.status === 'cancelled' || job.status === 'completed')) throw signal.reason
      if (job.status === 'cancelled') throw new Error('stable-diffusion.cpp 取消了这次生成')
      if (job.status === 'completed') return job.result
      if (!cancelled) await seen(job)
      await pause(this.#pollMs, cancelled ? undefined : signal)
    }
  }

  async #call<T>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> {
    const response = await fetch(`${this.#server.url}${path}`, {
      method,
      headers: { ...this.#server.headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch((error: Error) => {
      throw new Error(`无法连接 stable-diffusion.cpp 引擎：${error.message}`)
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`stable-diffusion.cpp 出错：${reason(text)}（状态码 ${response.status}）`)
    return JSON.parse(text) as T
  }
}
