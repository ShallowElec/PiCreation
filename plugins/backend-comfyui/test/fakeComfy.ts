/**
 * A fake ComfyUI for tests: its HTTP routes answer from what a test sets, and its websocket (the few lines of RFC 6455
 * a server needs to send unmasked frames) lets a test play out a queued workflow the way ComfyUI reports one.
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Graph } from '../host/workflows.ts'

interface Received {
  method: string
  path: string
  query: URLSearchParams
  json?: Record<string, unknown>
  form?: FormData
}

export interface Queued {
  prompt: string
  client: string
  graph: Graph
}

export interface FakeComfy {
  url: string
  received: Received[]
  queued: Queued[]
  /** By prompt id, what `/history/<id>` answers. */
  history: Record<string, unknown>
  queue: { queue_running: unknown[][]; queue_pending: unknown[][] }
  /** What `/object_info/<node>` answers for each node class; `/object_info` answers them all. */
  nodes: Record<string, unknown>
  /** What `/system_stats` answers. */
  stats: Record<string, unknown>
  /** `/view` answers, by file name. */
  files: Record<string, Uint8Array>
  /**
   * What `/templates/<file>` answers, by file; a number is the HTTP status it fails with, and a file not here is not
   * found, as on a ComfyUI without templates.
   */
  templates: Record<string, unknown>
  /**
   * The workflows saved in its user's `workflows` folder, by path inside it, as `/api/userdata` lists and serves them
   * and as a POST saves one; with none the folder does not exist, which the listing answers with 404 as ComfyUI does.
   * A file's size is its JSON's length, and all were modified at the same time, so one changed must change in length.
   */
  saved: Record<string, unknown>
  /** The HTTP status reading a saved workflow fails with, by its path, though the listing still lists it. */
  unreadable: Record<string, number>
  /** Called with every request before it is answered, so a test can change what the answer will be. */
  before(received: Received): void
  /** Called once a workflow is queued; plays it out. */
  play(queued: Queued): void | Promise<void>
  /** Sends a JSON message, or a binary frame, to a client's websocket. */
  send(client: string, message: Record<string, unknown> | Uint8Array): void
  /** Ends a client's websocket, as a network that fails does; the workflow it queued goes on. */
  drop(client: string): void
  close(): Promise<void>
}

function frame(payload: Buffer, opcode: number): Buffer {
  const length = payload.length
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : Buffer.concat([Buffer.from([0x80 | opcode, 126]), Buffer.from([length >> 8, length & 0xff])])
  return Buffer.concat([head, payload])
}

async function receive(req: IncomingMessage): Promise<Received> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const body = Buffer.concat(chunks)
  const url = new URL(req.url ?? '/', 'http://fake')
  const type = req.headers['content-type'] ?? ''
  const received: Received = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams }
  if (body.length && type.includes('json')) received.json = JSON.parse(body.toString('utf8')) as Record<string, unknown>
  if (type.includes('multipart/form-data'))
    received.form = await new Request('http://fake', { method: 'POST', headers: { 'content-type': type }, body }).formData()
  return received
}

export async function fakeComfy(): Promise<FakeComfy> {
  const sockets = new Map<string, Socket>()
  const fake: FakeComfy = {
    url: '',
    received: [],
    queued: [],
    history: {},
    queue: { queue_running: [], queue_pending: [] },
    nodes: {},
    stats: { system: { comfyui_version: '0.45.0' }, devices: [{ type: 'cuda', torch_vram_total: 0 }] },
    files: {},
    templates: {},
    saved: {},
    unreadable: {},
    before: () => {},
    play: () => {},
    send: (client, message) => {
      const binary = message instanceof Uint8Array
      sockets.get(client)?.write(frame(binary ? Buffer.from(message) : Buffer.from(JSON.stringify(message)), binary ? 2 : 1))
    },
    drop: (client) => void sockets.get(client)?.destroy(),
    close: () => {
      for (const socket of sockets.values()) socket.destroy()
      server.closeAllConnections()
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
  const server = createServer((req, res) => {
    void receive(req).then(async (r) => {
      fake.received.push(r)
      fake.before(r)
      const json = (value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      // ComfyUI serves every route under /api too.
      const [, route, rest] = /^(?:\/api)?\/([^/]+)\/?(.*)$/.exec(r.path) ?? []
      if (r.method === 'GET' && route === 'object_info') return json(rest ? { [rest]: fake.nodes[rest] } : fake.nodes)
      if (r.method === 'GET' && route === 'history') return json(fake.history[rest!] ? { [rest!]: fake.history[rest!] } : {})
      if (r.method === 'GET' && route === 'queue') return json(fake.queue)
      if (r.method === 'GET' && route === 'system_stats') return json(fake.stats)
      if (r.method === 'GET' && route === 'templates') {
        const answer = fake.templates[decodeURIComponent(rest!)]
        return answer === undefined ? res.writeHead(404).end() : typeof answer === 'number' ? res.writeHead(answer).end() : json(answer)
      }
      if (route === 'userdata') {
        const saved = Object.keys(fake.saved)
        if (!rest && r.query.get('dir') === 'workflows')
          return saved.length
            ? json(saved.map((path) => ({ path, size: JSON.stringify(fake.saved[path]).length, modified: 1 })))
            : res.writeHead(404).end()
        const path = decodeURIComponent(rest!).replace(/^workflows\//, '')
        if (r.method === 'POST') {
          fake.saved[path] = r.json
          return json(`workflows/${path}`)
        }
        if (fake.unreadable[path]) return res.writeHead(fake.unreadable[path]).end()
        return fake.saved[path] === undefined ? res.writeHead(404).end() : json(fake.saved[path])
      }
      if (r.method === 'GET' && route === 'view') return res.writeHead(200).end(fake.files[r.query.get('filename')!])
      if (r.method === 'POST' && route === 'upload') {
        const image = r.form?.get('image') as File
        return json({ name: image.name, subfolder: r.form?.get('subfolder'), type: r.form?.get('type') ?? 'input' })
      }
      if (r.method === 'POST' && route === 'prompt') {
        const queued = { prompt: String(r.json!['prompt_id']), client: String(r.json!['client_id']), graph: r.json!['prompt'] as Graph }
        fake.queued.push(queued)
        json({ prompt_id: queued.prompt, number: 1, node_errors: {} })
        return fake.play(queued)
      }
      if (r.method === 'POST') return json({})
      res.writeHead(404).end()
    })
  })
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.set(new URL(req.url ?? '/', 'http://fake').searchParams.get('clientId') ?? '', socket)
    // A client's close frame is answered with one, which ends the connection as the protocol asks.
    socket.on('data', (data: Buffer) => (data[0]! & 0x0f) === 8 && socket.end(frame(Buffer.alloc(0), 8)))
    socket.on('error', () => socket.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return fake
}

/** Plays a workflow out as ComfyUI does: started, two steps with a preview after the first, then done with `outputs`. */
export function playsOut(fake: FakeComfy, outputs: Record<string, unknown>, status = { status_str: 'success', messages: [] as unknown[] }) {
  return ({ prompt, client }: Queued) => {
    fake.send(client, { type: 'execution_start', data: { prompt_id: prompt } })
    fake.send(client, { type: 'progress', data: { value: 1, max: 2, prompt_id: prompt, node: '7' } })
    fake.send(client, Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 1]), Buffer.from('jpeg preview')]))
    fake.send(client, { type: 'progress', data: { value: 2, max: 2, prompt_id: prompt, node: '7' } })
    fake.history[prompt] = { outputs, status }
    fake.send(client, { type: 'executing', data: { node: null, prompt_id: prompt } })
  }
}
