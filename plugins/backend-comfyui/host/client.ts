/**
 * ComfyUI's HTTP and websocket API (its `server.py`): which nodes it has and what one takes (`/object_info`), the
 * workflow templates it serves (`/templates`), the workflows its user saved (`/api/userdata`), uploading an input picture,
 * queueing a workflow (`/prompt`) under an id of our own, following it on the websocket of the client that queued it,
 * reading what it made (`/history`, `/view`), and calling it off (`/queue`, `/interrupt`).
 */
import { randomUUID } from 'node:crypto'
import { open, readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { CancelSignal, Progress } from '@picreation/plugin-api'
import { choicesOf, type NodeInfo, type ObjectInfo } from './editor.ts'
import { answerFailure, failure, nodeFailure, type Failure, type NodeFailure } from './failure.ts'
import type { Graph } from './workflows.ts'

/** A workflow the user saved in ComfyUI: its path inside the `workflows` folder, its size and when it last changed. */
export interface SavedFile {
  path: string
  size: number
  modified: number
}

/** A file a workflow made, a picture or a video, where the server keeps it. */
export interface Image {
  filename: string
  subfolder: string
  type: string
}

/** What finds a queued workflow again: its id, and the client whose websocket hears about it. */
export interface Queued {
  prompt: string
  client: string
}

export interface Follow {
  signal: CancelSignal
  progress(progress: Progress): void
  /** Where to write each preview the server sends while it samples. */
  preview?: string
}

interface History {
  /** ComfyUI's own nodes list videos under `images` too (with `animated`); VideoHelperSuite's lists them under `gifs`. */
  outputs?: Record<string, { images?: Image[]; gifs?: Image[]; '3d'?: Image[] }>
  status?: { status_str?: string; completed?: boolean; messages?: [string, Record<string, unknown>][] }
}

/** What `/queue` answers: each workflow's number, then its id. */
interface Queue {
  queue_running: unknown[][]
  queue_pending: unknown[][]
}
const holds = (items: unknown[][], prompt: string) => items.some((item) => item[1] === prompt)

/** A websocket message's binary frame: a preview is event 1, then 1 for JPEG or 2 for PNG, then the picture. */
const PREVIEW = 1
/** Same ceiling as the kernel's GLB validator, enforced even on a chunked or compressed response. */
const MESH_BYTES = 96 * 1024 ** 2
/** A server that has not opened a local WebSocket by then will not receive this run. */
const SOCKET_OPEN_MS = 10_000
/** How long a busy ComfyUI may take to answer about a run before the connection counts as lost. */
const ANSWER_MS = 60_000
/** How long a dropped connection is tried again, and how often: a network comes back, or a sleeping computer wakes. */
const RECONNECT_MS = 60_000
const RECONNECT_EVERY_MS = 2_000
/**
 * How long nothing is heard on a workflow's websocket before ComfyUI is asked how it stands. A network that goes without
 * closing the connection says nothing either, and Node's WebSocket cannot ping.
 */
const QUIET_MS = 30_000
/**
 * How long after an interrupt a workflow that had not said it started is looked at again: longer than ComfyUI takes from
 * taking a workflow off its queue to starting it.
 */
const STARTED_MS = 1_000
/** After how many looks without an answer the person is told: one may fall into a node that takes long. */
const UNANSWERED = 2
const SILENT: Progress = { phase: 'ComfyUI 没有响应' }
const RECONNECTING: Progress = { phase: '连接中断，正在重连' }

/** Whether `error` says the server could not be reached, itself or by the proxy before it, rather than what it answered. */
const dropped = (error: unknown) => ['comfy_connection_lost', 'comfy_unreachable'].includes((error as Partial<Failure>).code ?? '')
const lost = () => failure('与 ComfyUI 的连接断开', 'comfy_connection_lost')
/** Whether nothing listens at the server's address any more: `fetch` keeps the system's reason under its own error. */
const refused = (error: unknown) => {
  const { cause } = error as { cause?: { cause?: { code?: unknown } } }
  return cause?.cause?.code === 'ECONNREFUSED'
}

/**
 * Whether a question got no answer of ComfyUI's although its server, or a proxy before it, is there: it took too long,
 * as one does whose nodes keep Python to themselves, or the proxy says so. A failed connection has its cause.
 */
const unanswered = (error: unknown) => {
  const { cause } = error as { cause?: Partial<Error> }
  return dropped(error) && (cause === undefined || cause.name === 'TimeoutError')
}

/** What gives up on an answer: the run called off, or `ms` gone by. */
const within = (ms: number, signal: CancelSignal) => AbortSignal.any([signal as AbortSignal, AbortSignal.timeout(ms)])

/** Credentials and local paths never belong in a message shown outside this backend. */
function serverName(base: string): string {
  try {
    return new URL(base).origin
  } catch {
    return '配置的地址'
  }
}

export class Comfy {
  readonly base: string
  readonly #log: (message: string) => void
  readonly #mode: 'studio' | 'mesh' | undefined
  readonly #beforeSubmit: (() => void) | undefined

  constructor(base: string, log: (message: string) => void, mode?: 'studio' | 'mesh', beforeSubmit?: () => void) {
    this.base = base.replace(/\/+$/, '')
    this.#log = log
    this.#mode = mode
    this.#beforeSubmit = beforeSubmit
  }

  /** Calls the API and reads its JSON answer; a failure says what went wrong in words for the user. */
  async json<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.#fetch(path, body, signal)
    const text = await response.text().catch((error: unknown) => this.#cut(error, signal))
    if (!response.ok) {
      // A rejected graph can echo its inputs, including local paths, in ComfyUI's validation details.
      if (this.#mode === 'mesh' && path === '/prompt' && response.status === 400)
        throw failure('本机 ComfyUI 拒绝了三维工作流，请检查原生节点和模型文件后刷新引擎', 'comfy_workflow_invalid')
      throw answerFailure(response.status, this.#mode === 'mesh' ? '' : text)
    }
    try {
      return (text ? JSON.parse(text) : null) as T
    } catch {
      throw failure('ComfyUI 返回的数据格式无效：请更新 ComfyUI 或检查反向代理', 'comfy_invalid_response')
    }
  }

  async #fetch(path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    // The person may have changed engines while we were waiting for the GPU, reading the image or opening the socket.
    if (path === '/upload/image' || path === '/prompt') this.#beforeSubmit?.()
    const init =
      body === undefined ? {} : body instanceof FormData ? { method: 'POST', body } : { method: 'POST', body: JSON.stringify(body) }
    return fetch(`${this.base}${path}`, {
      ...init,
      // A loopback server must not forward a studio upload or prompt to another origin by redirecting it.
      ...(this.#mode ? { redirect: 'error' } : {}),
      ...(body === undefined || body instanceof FormData ? {} : { headers: { 'content-type': 'application/json' } }),
      ...(signal ? { signal } : {}),
    }).catch((error: unknown) => this.#cut(error, signal))
  }

  #unreachable(): Error {
    const where = serverName(this.base)
    return failure(`无法连接到 ${where} 上的 ComfyUI：请确认它在运行，或在「引擎与平台」中填写「ComfyUI 地址」`, 'comfy_unreachable')
  }

  /** Throws why a request, or its answer, was cut off: `signal` called it off, or the server is not there or takes too long. */
  #cut(error: unknown, signal?: AbortSignal): never {
    if (signal?.aborted && (error as Error).name !== 'TimeoutError') throw error
    throw Object.assign(this.#unreachable(), { cause: error })
  }

  /** The choices a node's input offers, such as the checkpoints CheckpointLoaderSimple can load. */
  async options(node: string, inputs: string[], signal?: AbortSignal): Promise<string[][]> {
    const info = await this.json<Record<string, NodeInfo>>(`/object_info/${node}`, undefined, signal)
    return inputs.map((input) => choicesOf(info[node]?.input?.required?.[input]) ?? [])
  }

  /**
   * What the server says of each node class it has, its own and those of the custom node packs it loaded; or of the
   * `classes` named only, which it answers sooner.
   */
  async objectInfo(signal?: AbortSignal, classes?: string[]): Promise<ObjectInfo> {
    if (!classes) return (await this.json<ObjectInfo | null>('/object_info', undefined, signal)) ?? {}
    const each = await Promise.all(
      classes.map((type) => this.json<ObjectInfo>(`/object_info/${encodeURIComponent(type)}`, undefined, signal)),
    )
    return Object.assign({}, ...each) as ObjectInfo
  }

  /** A file of the workflow templates the server serves, as JSON; null when it has no such file, or no templates. */
  async template(file: string, signal?: AbortSignal): Promise<unknown> {
    const response = await this.#fetch(`/templates/${file}`, undefined, signal)
    if (response.status === 404) return null
    const text = await response.text()
    if (!response.ok) throw answerFailure(response.status, text)
    return JSON.parse(text) as unknown
  }

  /** The workflows the user saved, at any depth of the `workflows` folder; none while that folder does not exist yet. */
  async savedWorkflows(signal?: AbortSignal): Promise<SavedFile[]> {
    const response = await this.#fetch('/api/userdata?dir=workflows&recurse=true&full_info=true', undefined, signal)
    // The folder is made by the first workflow saved.
    if (response.status === 404) return []
    const text = await response.text()
    if (!response.ok) throw answerFailure(response.status, text)
    return JSON.parse(text) as SavedFile[]
  }

  /** A workflow the user saved, by its path inside the `workflows` folder. */
  savedWorkflow(path: string, signal?: AbortSignal): Promise<unknown> {
    return this.json(`/api/userdata/${encodeURIComponent(`workflows/${path}`)}`, undefined, signal)
  }

  /** Saves `workflow` at `path` inside the `workflows` folder, in place of one there, as the editor's 保存 does. */
  async saveWorkflow(path: string, workflow: unknown): Promise<void> {
    await this.json(`/api/userdata/${encodeURIComponent(`workflows/${path}`)}?overwrite=true`, workflow)
  }

  /** Uploads an input picture under a name of its own; resolves with the name LoadImage takes. */
  async upload(file: string, signal: CancelSignal, type = 'image/png'): Promise<string> {
    const form = new FormData()
    const filename = `${randomUUID()}.${type === 'image/jpeg' ? 'jpg' : type === 'image/webp' ? 'webp' : 'png'}`
    form.append('image', new Blob([await readFile(file, { signal: signal as AbortSignal })], { type }), filename)
    form.append('type', this.#mode ? 'temp' : 'input')
    form.append('subfolder', 'picreation')
    const saved = await this.json<{ name: string; subfolder?: string; type?: string }>('/upload/image', form, signal as AbortSignal)
    const { name, subfolder } = saved
    if (this.#mode) {
      if (name !== filename || subfolder !== 'picreation' || saved.type !== 'temp') throw new Error('本机 ComfyUI 没有确认上传的临时图片')
      return `picreation/${name} [temp]`
    }
    return subfolder ? `${subfolder}/${name}` : name
  }

  /**
   * Queues `graph` and follows it to the end. `submitted` hears what finds it again before it is sent, so a restart
   * at any point after can pick it up.
   */
  async run(graph: Graph, follow: Follow, submitted?: (queued: Queued) => void | Promise<void>): Promise<Image[]> {
    const queued: Queued = { prompt: randomUUID(), client: randomUUID() }
    // Listening starts before the workflow is sent: a quick one can end before the server has answered.
    const watch = await this.#watch(queued, follow)
    let taken = false
    try {
      await submitted?.(queued)
      if (follow.signal.aborted) throw follow.signal.reason
      const body = { prompt: graph, client_id: queued.client, prompt_id: queued.prompt, extra_data: { preview_method: 'auto' } }
      const sent = await this.#send(body, follow.signal)
      if (typeof sent?.prompt_id !== 'string' || !sent.prompt_id)
        throw failure('ComfyUI 没有确认工作流：请检查 ComfyUI 是否仍在运行后重试', 'comfy_invalid_response')
      taken = true
      // A server older than client-chosen ids makes up its own.
      if (sent.prompt_id !== queued.prompt) {
        if (this.#mode === 'mesh') throw failure('本机 ComfyUI 返回了不同的任务编号，请更新引擎', 'comfy_invalid_response')
        watch.prompt = queued.prompt = sent.prompt_id
        await submitted?.(queued)
      }
      return await watch.images()
    } catch (error) {
      // One that went while the workflow was sent may have gone after ComfyUI took it.
      if (!dropped(error)) {
        if (follow.signal.aborted) this.#callOff(queued.prompt, watch.started)
        throw error
      }
    } finally {
      watch.stop()
    }
    const images = await this.#goOn(queued, follow)
    if (images) return images
    throw failure(
      taken ? 'ComfyUI 中没有找到这次生成，可能重新启动过或清空了队列，请重试' : '连接中断，ComfyUI 中没有找到这次生成，请重试',
      'comfy_connection_lost',
    )
  }

  /**
   * Sends a workflow. A run called off meanwhile ends at once, but the server may have taken the workflow after it was
   * told to call it off, or under an id of its own: so the answer is waited for, and it is called off again.
   */
  #send(body: { prompt_id: string }, signal: CancelSignal): Promise<{ prompt_id?: unknown } | null> {
    const sent = this.json<{ prompt_id?: unknown } | null>('/prompt', body, AbortSignal.timeout(ANSWER_MS))
    return new Promise((resolve, reject) => {
      const stop = () => {
        reject(signal.reason)
        const again = (id: unknown) => this.#callOff(typeof id === 'string' ? id : body.prompt_id, false)
        sent.then((answer) => again(answer?.prompt_id), again)
      }
      signal.addEventListener('abort', stop, { once: true })
      sent.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
    })
  }

  /**
   * Goes on with a workflow after the connection dropped: ComfyUI runs it whether or not anyone listens. A server that
   * refuses connections has stopped, and the workflow with it.
   */
  async #goOn(queued: Queued, follow: Follow): Promise<Image[] | null> {
    follow.progress(RECONNECTING)
    try {
      return await this.#persist(async (back) => {
        await this.json('/queue', undefined, within(SOCKET_OPEN_MS, follow.signal))
        return this.#pickUp(queued, follow, back)
      }, follow)
    } catch (error) {
      if (follow.signal.aborted) this.#callOff(queued.prompt)
      throw refused(error) ? failure('ComfyUI 在生成途中停止了，请重试', 'comfy_stopped') : error
    }
  }

  /**
   * Does `work`, and again for a minute while the server cannot be reached. A connection that drops after `work` said it
   * was back is tried for as long again: a proxy that closes quiet ones does so many times in a long run. A server that
   * refuses connections is not waited for: nothing of what it ran is left.
   */
  async #persist<T>(work: (back: () => void) => Promise<T>, follow?: Pick<Follow, 'signal' | 'progress'>): Promise<T> {
    let until: number | undefined
    for (;;) {
      try {
        if (follow?.signal.aborted) throw follow.signal.reason
        return await work(() => (until = undefined))
      } catch (error) {
        if (follow?.signal.aborted) throw follow.signal.reason
        if (!dropped(error) || refused(error)) throw error
        until ??= Date.now() + RECONNECT_MS
        if (Date.now() >= until)
          throw failure(
            `与 ComfyUI 的连接断开，${RECONNECT_MS / 1000} 秒内没有恢复，请检查网络后重试`,
            'comfy_connection_lost',
            (error as Failure).said,
          )
      }
      follow?.progress(RECONNECTING)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, RECONNECT_EVERY_MS)
        const stop = () => (clearTimeout(timer), resolve())
        follow?.signal.addEventListener('abort', stop, { once: true })
      })
    }
  }

  /**
   * Takes `prompt` off the queue if it is still waiting and stops it if it runs. An older ComfyUI stops whatever runs,
   * whichever id it is given, so it is asked for only while `prompt` is what runs: neither touches anyone else's work.
   * And only once, as ComfyUI keeps that until a node looks, however long one takes to. But it forgets it as it starts a
   * workflow, which runs by its queue a moment before: one that has not said it `started` is stopped again if it runs on.
   */
  #callOff(prompt: string, started = true): void {
    const ask = <T>(path: string, body?: unknown) => this.json<T>(path, body, AbortSignal.timeout(SOCKET_OPEN_MS))
    const stop = () =>
      this.#persist(async () => {
        await ask('/queue', { delete: [prompt] })
        const runs = holds((await ask<Queue>('/queue')).queue_running, prompt)
        if (runs) await ask('/interrupt', { prompt_id: prompt })
        return runs
      })
    const twice = async () => {
      if (!(await stop()) || started) return
      await new Promise((resolve) => setTimeout(resolve, STARTED_MS))
      await stop()
    }
    twice().catch((error: unknown) => this.#log(`could not call off ${prompt}: ${String(error)}`))
  }

  /**
   * Picks up a workflow queued before a restart: what it made, once it is done; null when the server no longer has
   * it, e.g. because it restarted too.
   */
  async resume(queued: Queued, follow: Follow): Promise<Image[] | null> {
    try {
      return await this.#pickUp(queued, follow)
    } catch (error) {
      if (!dropped(error)) {
        if (follow.signal.aborted) this.#callOff(queued.prompt)
        throw error
      }
      return this.#goOn(queued, follow).catch((later: unknown) => {
        // One that was not there from the start did not stop during the run.
        const away = (error as Failure).code !== 'comfy_connection_lost' && (later as Partial<Failure>).code === 'comfy_stopped'
        throw away ? error : later
      })
    }
  }

  /** What a workflow made or how it failed, once it has ended, and where it is until then; null when ComfyUI does not have it. */
  async #stands(prompt: string, signal: CancelSignal): Promise<History | 'running' | 'waiting' | null> {
    const ask = <T>(path: string) => this.json<T>(path, undefined, within(ANSWER_MS, signal))
    const ended = async () => (await ask<Record<string, History>>(`/history/${prompt}`))[prompt]
    const history = await ended()
    if (history) return history
    const queue = await ask<Queue>('/queue')
    if (holds(queue.queue_running, prompt)) return 'running'
    if (holds(queue.queue_pending, prompt)) return 'waiting'
    // It may have finished between the two looks, leaving the queue for the history.
    return (await ended()) ?? null
  }

  /** `following` hears that the server still has the workflow and is listened to again. */
  async #pickUp(queued: Queued, follow: Follow, following?: () => void): Promise<Image[] | null> {
    // Listening starts first, so the end cannot slip by between looking at the history and at the queue.
    const watch = await this.#watch(queued, follow)
    try {
      const at = await this.#stands(queued.prompt, follow.signal)
      if (typeof at !== 'string') return at && imagesOf(at, this.#mode === 'mesh')
      // It says that it started a workflow only once, so one already running would read as waiting until its next step.
      if (at === 'running') follow.progress({ phase: '生成中' })
      following?.()
      return await watch.images()
    } finally {
      watch.stop()
    }
  }

  async *#meshBytes(response: Response, signal: AbortSignal) {
    const tooLarge = () => failure('本机 ComfyUI 的三维结果超过 96 MiB，请降低贴图分辨率', 'comfy_output_too_large')
    if (Number(response.headers.get('content-length')) > MESH_BYTES) {
      await response.body?.cancel()
      throw tooLarge()
    }
    let size = 0
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength
        if (size > MESH_BYTES) throw tooLarge()
        yield chunk
      }
    } catch (error) {
      if ((error as Partial<Failure>).code === 'comfy_output_too_large') throw error
      this.#cut(error, signal)
    }
  }

  /** Writes a picture or video the server made to `file`. Only a cancel ends it early, as a long video takes its time. */
  async download(image: Image, file: string, follow: Pick<Follow, 'signal' | 'progress'>): Promise<void> {
    const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder, type: image.type })
    const signal = follow.signal as AbortSignal
    await this.#persist(async () => {
      const response = await this.#fetch(`/view?${query}`, undefined, signal)
      if (this.#mode === 'mesh') {
        if (response.status !== 200) {
          await response.body?.cancel()
          throw failure('无法取回三维结果，请确认临时预览和模型仍在本机 ComfyUI 中', 'comfy_output_missing')
        }
        await writeFile(file, this.#meshBytes(response, signal), { signal })
        return checkMeshFile(file, image.type === 'output')
      }
      const answer = await response.arrayBuffer().catch((error: unknown) => this.#cut(error, signal))
      if (response.ok) return writeFile(file, Buffer.from(answer))
      const why = answerFailure(response.status, Buffer.from(answer).toString())
      const missing = `无法从 ComfyUI 取回文件 ${basename(image.filename)}：请确认输出仍保留在 ComfyUI 中`
      throw dropped(why) ? why : failure(missing, 'comfy_output_missing', why.said)
    }, follow).catch((error: unknown) => {
      throw refused(error) ? failure('ComfyUI 停止了，没有取回结果，请重试', 'comfy_stopped') : error
    })
  }

  #socket(client: string, signal: CancelSignal): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      const socket = new WebSocket(`${this.base.replace(/^http/, 'ws')}/ws?clientId=${client}`)
      socket.binaryType = 'arraybuffer'
      let settled = false
      const clear = () => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', stopped)
        socket.removeEventListener('open', opened)
        socket.removeEventListener('error', failed)
        socket.removeEventListener('close', failed)
      }
      const finish = (outcome: () => void) => {
        if (settled) return
        settled = true
        clear()
        outcome()
      }
      const failed = () => {
        finish(() => reject(this.#unreachable()))
      }
      const stopped = () => {
        finish(() => {
          socket.close()
          reject(signal.reason)
        })
      }
      const opened = () => finish(() => resolve(socket))
      const timeout = setTimeout(() => {
        finish(() => {
          socket.close()
          reject(failure('连接 ComfyUI 超时：请确认 ComfyUI 正在运行且地址可访问', 'comfy_unreachable'))
        })
      }, SOCKET_OPEN_MS)
      signal.addEventListener('abort', stopped, { once: true })
      socket.addEventListener('open', opened, { once: true })
      socket.addEventListener('error', failed, { once: true })
      socket.addEventListener('close', failed, { once: true })
    })
  }

  /**
   * Follows one workflow on its client's websocket: reports its progress and previews, and once it has ended reads what
   * it made (`images`). `prompt` can change until the server has said it.
   */
  async #watch(queued: Queued, { signal, progress, preview }: Follow) {
    const socket = await this.#socket(queued.client, signal)
    let prompt = queued.prompt
    let started = false
    let last: Progress = { phase: '排队中' }
    progress(last)
    // Previews are written one after another, so an older one never lands over a newer one.
    let writing = Promise.resolve()
    let following = false
    let quiet: NodeJS.Timeout | undefined
    let look = () => {}
    let silent = 0
    const listen = () => {
      clearTimeout(quiet)
      if (following) quiet = setTimeout(look, QUIET_MS)
    }
    const heard = () => {
      if (silent >= UNANSWERED) progress(last)
      silent = 0
      listen()
    }
    const ended = new Promise<void>((resolve, reject) => {
      look = () =>
        void this.#stands(prompt, signal).then(
          (at) => (at === null ? reject(lost()) : typeof at === 'string' ? heard() : resolve()),
          (error: unknown) => {
            if (!unanswered(error)) return dropped(error) ? reject(lost()) : heard()
            if (++silent === UNANSWERED) progress(SILENT)
            listen()
          },
        )
      signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
      socket.addEventListener('close', () => reject(lost()))
      socket.addEventListener('message', (event: MessageEvent) => {
        heard()
        if (event.data instanceof ArrayBuffer) {
          const bytes = Buffer.from(event.data)
          if (!preview || bytes.length < 8 || bytes.readUInt32BE(0) !== PREVIEW) return
          const at = last
          writing = writing.then(() =>
            writeFile(preview, bytes.subarray(8)).then(
              () => progress({ ...at, preview: true }),
              (error: unknown) => this.#log(`could not write a preview: ${String(error)}`),
            ),
          )
          return
        }
        let message: { type?: string; data?: Record<string, unknown> }
        try {
          message = JSON.parse(String(event.data)) as typeof message
        } catch {
          return // not a message of ComfyUI's protocol, so not about this workflow; a throw here would end the plugin host
        }
        const { type, data } = message
        if (data?.['prompt_id'] !== prompt) return
        if (type === 'execution_start') {
          started = true
          progress((last = { phase: '生成中' }))
        } else if (type === 'progress' && typeof data['value'] === 'number' && typeof data['max'] === 'number') {
          const [value, max] = [data['value'], data['max']]
          if (Number.isFinite(value) && Number.isFinite(max) && max > 0)
            progress((last = { phase: '生成中', fraction: Math.min(1, Math.max(0, value / max)) }))
        }
        // The server stores the history before it says the workflow is no longer executing anything.
        else if (type === 'executing' && data['node'] === null) resolve()
      })
    })
    // `images` awaits it; until then an end that comes first, such as a cancel, must not count as unhandled.
    ended.catch(() => undefined)
    return {
      set prompt(id: string) {
        prompt = id
      },
      /** Whether the server said that it started the workflow. */
      get started() {
        return started
      },
      images: async (): Promise<Image[]> => {
        following = true
        listen()
        await ended
        await writing
        const asked = this.json<Record<string, History>>(`/history/${prompt}`, undefined, within(ANSWER_MS, signal))
        const history = await asked.catch((error: unknown) => {
          throw dropped(error) ? lost() : error
        })
        return imagesOf(history[prompt] ?? {}, this.#mode === 'mesh')
      },
      stop: () => {
        following = false
        clearTimeout(quiet)
        socket.close()
      },
    }
  }
}

/** The pictures and videos a finished workflow made; it rejects with ComfyUI's reason when the workflow failed. */
function imagesOf(entry: History, mesh: boolean): Image[] {
  if (entry.status?.status_str === 'error') {
    const messages = entry.status.messages ?? []
    const failed = messages.find(([type]) => type === 'execution_error')?.[1]
    if (failed) {
      const error = nodeFailure(failed as NodeFailure)
      if (!mesh) throw error
      // Node tracebacks and file names may contain the person's inputs. Only report the failure category.
      throw failure('本机 ComfyUI 生成三维模型失败，请检查显存、原生节点和模型文件', error.code)
    }
    const interrupted = messages.some(([type]) => type === 'execution_interrupted')
    throw failure(interrupted ? 'ComfyUI 中断了这次运行' : '「ComfyUI」没有完成这次生成', 'comfy_execution')
  }
  if (mesh) {
    // The fixed graph intentionally pairs a *temporary* render with a saved GLB. Never use another node's preview.
    const models = entry.outputs?.['322']?.['3d']
    const renders = entry.outputs?.['324']?.images
    const model = models?.[0]
    const render = renders?.[0]
    if (
      entry.status?.status_str !== 'success' ||
      entry.status.completed !== true ||
      !Array.isArray(models) ||
      models.length !== 1 ||
      model?.type !== 'output' ||
      model.subfolder !== 'PiCreation' ||
      typeof model.filename !== 'string' ||
      !/^mesh_\d{5,}\.glb$/.test(model.filename) ||
      !Array.isArray(renders) ||
      renders.length !== 1 ||
      render?.type !== 'temp' ||
      render.subfolder !== '' ||
      typeof render.filename !== 'string' ||
      !/^ComfyUI_temp_[a-z]{5}_\d{5,}_\.png$/.test(render.filename) ||
      Object.entries(entry.outputs ?? {}).some(([id, o]) => o?.gifs || (id !== '322' && o?.['3d']) || (id !== '324' && o?.images))
    )
      throw failure('本机 ComfyUI 未返回唯一的三维模型和渲染预览，请检查原生三维节点', 'comfy_invalid_response')
    return [render, model]
  }
  const images = Object.values(entry.outputs ?? {}).flatMap((o) => [...(o.images ?? []), ...(o.gifs ?? [])])
  // A workflow that saves its pictures may preview steps on the way; what it saved is what it made.
  const saved = images.filter((i) => i.type === 'output')
  return saved.length ? saved : images
}

/** Reject a wrong file or incomplete transfer here. The kernel validates the actual glTF scene and its embedded textures. */
async function checkMeshFile(file: string, mesh: boolean) {
  const handle = await open(file)
  const bytes = Buffer.alloc(24)
  try {
    const { size } = await handle.stat()
    if (size >= 36 && (await handle.read(bytes, 0, 24, 0)).bytesRead === 24) {
      if (mesh) {
        const json = bytes.readUInt32LE(12)
        if (
          bytes.toString('latin1', 0, 4) === 'glTF' &&
          bytes.readUInt32LE(4) === 2 &&
          bytes.readUInt32LE(8) === size &&
          size % 4 === 0 &&
          json >= 4 &&
          json % 4 === 0 &&
          json <= size - 32 &&
          bytes.toString('latin1', 16, 20) === 'JSON' &&
          (await handle.read(bytes, 0, 8, 20 + json)).bytesRead === 8 &&
          bytes.readUInt32LE(0) === size - 28 - json &&
          bytes.toString('latin1', 4, 8) === 'BIN\0'
        )
          return
      } else if (
        bytes.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452' &&
        bytes.readUInt32BE(16) === 768 &&
        bytes.readUInt32BE(20) === 768 &&
        (await handle.read(bytes, 0, 8, size - 8)).bytesRead === 8 &&
        bytes.toString('hex', 0, 8) === '49454e44ae426082'
      )
        return
    }
    throw failure(mesh ? '本机 ComfyUI 未返回完整的 GLB 2.0 模型' : '本机 ComfyUI 未返回 768×768 的 PNG 渲染预览', 'comfy_invalid_response')
  } finally {
    await handle.close()
  }
}
