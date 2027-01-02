/**
 * A fake provider for tests: a local HTTP server that answers from fixtures the way the real API does, and a fetch
 * that sends every request to it whatever its host, so a definition keeps its real addresses and the addresses a
 * provider answers with work too. Its clock does not wait: it records how long it was asked to.
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Backend, CancelSignal, Cost, Credentials, GenerateRequest, JobState, Made } from '@picreation/plugin-api'
import { decodePng, encodePng } from '../src/png.ts'

export { decodePng, encodePng }

/** A request the fake provider received, with its address as the backend wrote it. */
export interface Received {
  method: string
  url: URL
  headers: Headers
  /** The body as JSON, when it was. */
  json?: unknown
  /** The body as form fields, when it was multipart. */
  form?: FormData
}

export interface Reply {
  status?: number
  headers?: Record<string, string>
  json?: unknown
  bytes?: Uint8Array
}

/**
 * Replies by `METHOD host/path`, e.g. `GET api.bfl.ai/v1/credits`. A list is answered in turn, its last reply from
 * then on; a function answers from what was received.
 */
export type Routes = Record<string, Reply | Reply[] | ((received: Received) => Reply)>

export interface FakeProvider {
  fetch: typeof fetch
  wait(ms: number, signal: CancelSignal): Promise<void>
  received: Received[]
  /** Every wait asked for, in ms. */
  waits: number[]
  close(): Promise<void>
}

const HOST = 'x-fake-host'

async function receive(req: IncomingMessage): Promise<Received> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const body = Buffer.concat(chunks)
  const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : [])))
  const url = new URL(req.url ?? '/', `https://${headers.get(HOST) ?? 'localhost'}`)
  const type = headers.get('content-type') ?? ''
  const received: Received = { method: req.method ?? 'GET', url, headers }
  if (type.includes('json')) received.json = JSON.parse(body.toString('utf8'))
  if (type.includes('multipart/form-data'))
    received.form = await new Request('http://fake', { method: 'POST', headers: { 'content-type': type }, body }).formData()
  return received
}

export async function fakeProvider(routes: Routes): Promise<FakeProvider> {
  const received: Received[] = []
  const turns = new Map<string, number>()
  const server = createServer((req, res) => {
    void receive(req).then((r) => {
      received.push(r)
      const key = `${r.method} ${r.url.host}${r.url.pathname}`
      const route = routes[key]
      const turn = turns.get(key) ?? 0
      turns.set(key, turn + 1)
      const reply: Reply =
        route === undefined
          ? { status: 404, json: { error: `the fake provider has no route ${key}` } }
          : typeof route === 'function'
            ? route(r)
            : Array.isArray(route)
              ? (route[Math.min(turn, route.length - 1)] ?? {})
              : route
      const body = reply.bytes ?? (reply.json === undefined ? new Uint8Array() : Buffer.from(JSON.stringify(reply.json)))
      res.writeHead(reply.status ?? 200, {
        ...(reply.json === undefined ? {} : { 'content-type': 'application/json' }),
        ...reply.headers,
      })
      res.end(body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const waits: number[] = []
  return {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const headers = new Headers(init?.headers)
      headers.set(HOST, url.host)
      return fetch(new URL(url.pathname + url.search, origin), { ...init, headers })
    },
    wait: async (ms, signal) => {
      waits.push(ms)
      if (signal.aborted) throw signal.reason
    },
    received,
    waits,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/** A plain PNG of this size. */
export const png = (width: number, height: number): Uint8Array => encodePng(new Uint8Array(width * height * 4).fill(200), width, height)

/** The first bytes of an MP4, enough to be told one. */
export const mp4 = (): Uint8Array => Buffer.from('000000206674797069736f6d0000020069736f6d69736f32617663316d703431', 'hex')

/** A PNG input picture in a folder of its own, by its path. */
export async function inputPicture(width = 64, height = 64, bytes = png(width, height)): Promise<string> {
  const file = join(await mkdtemp(join(tmpdir(), 'picreation-input-')), 'input.png')
  await writeFile(file, bytes)
  return file
}

/** What a run did besides what it made. */
export interface Ran {
  made: Made
  submitted: JobState[]
  phases: string[]
}

/** A whole request with these fields, and a new folder to write into; unset fields are what a new picture has. */
export async function requestFor(request: Partial<GenerateRequest> & Pick<GenerateRequest, 'model'>): Promise<GenerateRequest> {
  return {
    kind: 'image',
    prompt: 'a lighthouse at dusk',
    negative: '',
    tier: 'standard',
    vae: '',
    loras: [],
    sampler: '',
    scheduler: '',
    steps: 30,
    cfg: 3,
    shift: 5,
    seed: 7,
    width: 1024,
    height: 1024,
    dir: await mkdtemp(join(tmpdir(), 'picreation-run-')),
    ...request,
  }
}

/**
 * Runs a request on a backend as the app would, into a new folder: with `state`, as a job picked up after a restart.
 * `heard` gets what the run tells the app of its paid requests, in order, and `submitted` each state it hands over.
 */
export async function runOn(
  backend: Backend,
  request: Partial<GenerateRequest> & Pick<GenerateRequest, 'model'>,
  options: {
    credentials?: Credentials
    state?: JobState
    signal?: AbortSignal
    sending?: (cost?: Cost) => Promise<void>
    heard?: string[]
    submitted?: JobState[]
    /** Writes a job down, which the backend waits for. */
    kept?: () => Promise<void>
  } = {},
): Promise<Ran> {
  const r = await requestFor(request)
  const submitted = options.submitted ?? []
  const phases: string[] = []
  const job = {
    signal: options.signal ?? new AbortController().signal,
    credentials: options.credentials ?? { apiKey: 'test-key' },
    progress: (p: { phase?: string }) => void (p.phase && phases.push(p.phase)),
    submitted: (state: JobState) => {
      submitted.push(state)
      options.heard?.push('submitted')
      return options.kept?.()
    },
    sending: async (cost?: Cost) => {
      await options.sending?.(cost)
      options.heard?.push('sending')
    },
    ended: () => void options.heard?.push('ended'),
  }
  if (options.state !== undefined && !backend.resume) throw new Error(`backend ${backend.id} cannot resume a job`)
  const made = options.state === undefined ? await backend.generate(r, job) : await backend.resume!(r, options.state, job)
  return { made, submitted, phases }
}
