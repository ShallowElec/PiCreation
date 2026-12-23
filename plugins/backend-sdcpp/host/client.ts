/**
 * sd-server's native async API, `/sdcpp/v1` (its examples/server/api.md at the pinned release): a job is submitted to
 * `img_gen` or `vid_gen`, which answers 202 with its id, is looked at under `jobs/{id}` until it is completed, failed
 * or cancelled, and is called off at `jobs/{id}/cancel`, which a running job heeds at its next step. What it made comes
 * inline, in base64. Plain `fetch` reaches it, not `context.net.fetch`: the server is on this machine, so the user's
 * proxy has no business with it, and a video's answer can be bigger than `net.fetch` takes.
 */
import type { CancelSignal, RunError } from '@picreation/plugin-api'
import type { Server } from './engine.ts'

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
    const errorMessage = error && typeof error === 'object' && 'message' in error ? (error as { message?: unknown }).message : error
    return [errorMessage, message].filter((s) => typeof s === 'string').join('：') || text
  } catch {
    return text // not JSON: the text is the reason
  }
}

/** One line of an engine message that is safe to put in the UI, without its local paths or credentials. */
function detail(message: string | undefined): string {
  return (message ?? '')
    .split(/\r?\n/, 1)[0]!
    .replace(/(?:token|api[_-]?key|secret|password)\s*(?:=|:)\s*[^\s,;]+/gi, '已隐藏的凭据')
    .replace(/\bBearer\s+\S+/gi, 'Bearer 已隐藏')
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s:()]+)+/g, '本地文件')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

/** The codes the kernel can act on; upstream-specific codes are still logged by the engine, not exposed to the UI. */
function codeOf(code: string | undefined): RunError['code'] {
  if (code === 'out_of_memory' || code === 'cuda' || code === 'model' || code === 'io' || code === 'exited') return code
  return 'engine_error'
}

/** A failed job's error in words for the user, with an actionable code for the kernel. */
function runError(code: string | undefined, message?: string): RunError {
  const safe = detail(message)
  const suffix = safe ? `：${safe}` : ''
  const known = codeOf(code)
  const words =
    known === 'out_of_memory'
      ? `显存不足：减小尺寸或时长后重试${suffix}`
      : known === 'cuda'
        ? `显卡运行失败：检查显卡驱动后重试${suffix}`
        : known === 'model'
          ? `无法加载模型：检查模型文件是否完整${suffix}`
          : known === 'io'
            ? `无法读写生成所需的文件${suffix}`
            : known === 'exited'
              ? 'stable-diffusion.cpp 引擎已停止：请在「引擎与平台」中检查并重试'
              : `stable-diffusion.cpp 引擎出错${suffix}`
  return Object.assign(new Error(words), { code: known, fixes: [] })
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
      if (job.status === 'failed') throw runError(job.error?.code, job.error?.message)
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
    }).catch(() => {
      throw runError('exited')
    })
    const text = await response.text()
    if (!response.ok) {
      const code = response.status >= 500 ? 'exited' : 'engine_error'
      throw runError(code, reason(text))
    }
    try {
      return JSON.parse(text) as T
    } catch {
      throw runError('engine_error', '引擎返回了不兼容的响应')
    }
  }
}
