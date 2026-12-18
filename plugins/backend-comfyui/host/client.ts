/**
 * ComfyUI's HTTP and websocket API (its `server.py`): which nodes it has and what one takes (`/object_info`), the
 * workflow templates it serves (`/templates`), the workflows its user saved (`/api/userdata`), uploading an input picture,
 * queueing a workflow (`/prompt`) under an id of our own, following it on the websocket of the client that queued it,
 * reading what it made (`/history`, `/view`), and calling it off (`/queue`, `/interrupt`).
 */
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { CancelSignal, Progress } from '@picreation/plugin-api'
import { choicesOf, type NodeInfo, type ObjectInfo } from './editor.ts'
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
  outputs?: Record<string, { images?: Image[]; gifs?: Image[] }>
  status?: { status_str?: string; messages?: [string, Record<string, unknown>][] }
}

/** A websocket message's binary frame: a preview is event 1, then 1 for JPEG or 2 for PNG, then the picture. */
const PREVIEW = 1

export class Comfy {
  readonly base: string
  readonly #log: (message: string) => void

  constructor(base: string, log: (message: string) => void) {
    this.base = base.replace(/\/+$/, '')
    this.#log = log
  }

  /** Calls the API and reads its JSON answer; a failure says what went wrong in words for the user. */
  async json<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.#fetch(path, body, signal)
    const text = await response.text()
    if (!response.ok) throw failure(response.status, text)
    return (text ? JSON.parse(text) : null) as T
  }

  async #fetch(path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    const init =
      body === undefined ? {} : body instanceof FormData ? { method: 'POST', body } : { method: 'POST', body: JSON.stringify(body) }
    return fetch(`${this.base}${path}`, {
      ...init,
      ...(body === undefined || body instanceof FormData ? {} : { headers: { 'content-type': 'application/json' } }),
      ...(signal ? { signal } : {}),
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error
      throw new Error(`无法连接到 ${this.base} 上的 ComfyUI：请确认它在运行，或在插件设置中填写它的地址`)
    })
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
    if (!response.ok) throw failure(response.status, text)
    return JSON.parse(text) as unknown
  }

  /** The workflows the user saved, at any depth of the `workflows` folder; none while that folder does not exist yet. */
  async savedWorkflows(signal?: AbortSignal): Promise<SavedFile[]> {
    const response = await this.#fetch('/api/userdata?dir=workflows&recurse=true&full_info=true', undefined, signal)
    // The folder is made by the first workflow saved.
    if (response.status === 404) return []
    const text = await response.text()
    if (!response.ok) throw failure(response.status, text)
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
  async upload(file: string): Promise<string> {
    const form = new FormData()
    form.append('image', new Blob([await readFile(file)], { type: 'image/png' }), `${randomUUID()}.png`)
    form.append('type', 'input')
    form.append('subfolder', 'picreation')
    const { name, subfolder } = await this.json<{ name: string; subfolder?: string }>('/upload/image', form)
    return subfolder ? `${subfolder}/${name}` : name
  }

  /**
   * Queues `graph` and follows it to the end. `submitted` hears what finds it again before it is sent, so a restart
   * at any point after can pick it up.
   */
  async run(graph: Graph, follow: Follow, submitted: (queued: Queued) => void): Promise<Image[]> {
    const queued = { prompt: randomUUID(), client: randomUUID() }
    // Listening starts before the workflow is sent: a quick one can end before the server has answered.
    const watch = await this.#watch(queued, follow)
    try {
      submitted(queued)
      if (follow.signal.aborted) throw follow.signal.reason
      const sent = await this.json<{ prompt_id: string }>('/prompt', {
        prompt: graph,
        client_id: queued.client,
        prompt_id: queued.prompt,
        extra_data: { preview_method: 'auto' },
      })
      // A server older than client-chosen ids makes up its own.
      if (sent.prompt_id !== queued.prompt) {
        watch.prompt = sent.prompt_id
        submitted({ ...queued, prompt: sent.prompt_id })
      }
      // Called off while it was being sent: the first try may have reached the server before the workflow did.
      if (follow.signal.aborted) watch.cancel()
      return await watch.images()
    } finally {
      watch.stop()
    }
  }

  /**
   * Picks up a workflow queued before a restart: what it made, once it is done; null when the server no longer has
   * it, e.g. because it restarted too.
   */
  async resume(queued: Queued, follow: Follow): Promise<Image[] | null> {
    // Listening starts first, so the end cannot slip by between looking at the history and at the queue.
    const watch = await this.#watch(queued, follow)
    try {
      const history = await this.json<Record<string, History>>(`/history/${queued.prompt}`)
      if (history[queued.prompt]) return imagesOf(history[queued.prompt]!)
      const queue = await this.json<{ queue_running: unknown[][]; queue_pending: unknown[][] }>('/queue')
      if ([...queue.queue_running, ...queue.queue_pending].some((item) => item[1] === queued.prompt)) return await watch.images()
      // It may have finished between the two looks, leaving the queue for the history.
      const again = await this.json<Record<string, History>>(`/history/${queued.prompt}`)
      return again[queued.prompt] ? imagesOf(again[queued.prompt]!) : null
    } finally {
      watch.stop()
    }
  }

  /** Writes a picture or video the server made to `file`. */
  async download(image: Image, file: string): Promise<void> {
    const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder, type: image.type })
    const response = await fetch(`${this.base}/view?${query}`)
    if (!response.ok) throw new Error(`无法从 ComfyUI 取回文件 ${basename(image.filename)}（HTTP ${response.status}）`)
    await writeFile(file, Buffer.from(await response.arrayBuffer()))
  }

  #socket(client: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${this.base.replace(/^http/, 'ws')}/ws?clientId=${client}`)
      socket.binaryType = 'arraybuffer'
      socket.addEventListener('open', () => resolve(socket), { once: true })
      socket.addEventListener(
        'error',
        () => reject(new Error(`无法连接到 ${this.base} 上的 ComfyUI：请确认它在运行，或在插件设置中填写它的地址`)),
        { once: true },
      )
    })
  }

  /**
   * Follows one workflow on its client's websocket: reports its progress and previews, calls it off when the run is
   * cancelled, and once it has ended reads what it made (`images`). `prompt` can change until the server has said it.
   */
  async #watch(queued: Queued, { signal, progress, preview }: Follow) {
    const socket = await this.#socket(queued.client)
    let prompt = queued.prompt
    let last: Progress = { phase: '排队中' }
    progress(last)
    // Previews are written one after another, so an older one never lands over a newer one.
    let writing = Promise.resolve()
    const cancel = () => {
      // Taken off the queue if it is still waiting, stopped if it runs; neither touches anyone else's work.
      for (const [path, body] of [
        ['/queue', { delete: [prompt] }],
        ['/interrupt', { prompt_id: prompt }],
      ] as const)
        this.json(path, body).catch((error: unknown) => this.#log(`could not call off ${prompt}: ${String(error)}`))
    }
    signal.addEventListener('abort', cancel, { once: true })
    const ended = new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
      socket.addEventListener('close', () => reject(new Error('与 ComfyUI 的连接断开了')))
      socket.addEventListener('message', (event: MessageEvent) => {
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
        if (type === 'execution_start') progress((last = { phase: '生成中' }))
        else if (type === 'progress' && typeof data['value'] === 'number' && typeof data['max'] === 'number')
          progress((last = { phase: '生成中', fraction: data['value'] / data['max'] }))
        // The server stores the history before it says the workflow is no longer executing anything.
        else if (type === 'executing' && data['node'] === null) resolve()
      })
    })
    // `images` awaits it; until then an end that comes first, such as a cancel, must not count as unhandled.
    ended.catch(() => undefined)
    return {
      cancel,
      set prompt(id: string) {
        prompt = id
      },
      images: async (): Promise<Image[]> => {
        await ended
        await writing
        return imagesOf((await this.json<Record<string, History>>(`/history/${prompt}`))[prompt] ?? {})
      },
      stop: () => {
        signal.removeEventListener('abort', cancel)
        socket.close()
      },
    }
  }
}

/** The pictures and videos a finished workflow made; it rejects with ComfyUI's reason when the workflow failed. */
function imagesOf(entry: History): Image[] {
  if (entry.status?.status_str === 'error') {
    const messages = entry.status.messages ?? []
    const failed = messages.find(([type]) => type === 'execution_error')?.[1]
    if (failed) throw new Error(`ComfyUI 运行失败（${String(failed['node_type'])}）：${String(failed['exception_message']).trim()}`)
    throw new Error(messages.some(([type]) => type === 'execution_interrupted') ? 'ComfyUI 中断了这次运行' : 'ComfyUI 运行失败')
  }
  const images = Object.values(entry.outputs ?? {}).flatMap((o) => [...(o.images ?? []), ...(o.gifs ?? [])])
  // A workflow that saves its pictures may preview steps on the way; what it saved is what it made.
  const saved = images.filter((i) => i.type === 'output')
  return saved.length ? saved : images
}

/** A failed answer in words for the user: what ComfyUI said, then its status. */
function failure(status: number, text: string): Error {
  const why = explain(text)
  return new Error(`ComfyUI 出错${why ? `：${why}` : ''}（状态码 ${status}）`)
}

/** ComfyUI's error answer in words: the message and the first node error's details. */
function explain(text: string): string {
  try {
    const json = JSON.parse(text) as {
      error?: { message?: string; details?: string }
      node_errors?: Record<string, { errors?: { details?: string }[] }>
    }
    const nodeError = Object.values(json.node_errors ?? {})[0]?.errors?.[0]?.details
    return [json.error?.message, nodeError || json.error?.details].filter(Boolean).join('：')
  } catch {
    return text.slice(0, 300) // not JSON: a proxy in front of ComfyUI, or something else at that address
  }
}
