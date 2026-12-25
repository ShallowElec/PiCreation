/**
 * The kernel as the page reaches it: the same calls and events as in-process, over the HTTP of the kernel that served
 * this page. Calls carry the kernel's cookie, which the page got when it was first opened with the token. Every address
 * is relative, so it resolves against the page's base: the kernel's routes are under it, at `/` on a desktop and at
 * `/p/<project>/` on a server.
 */
import { CHANNELS, PROTOCOL, RPC_CALLS, type Api, type Channel, type Hello } from '@picreation/kernel/shared/api'
import { UPLOAD_PART, type SignedOutWhy } from '@picreation/kernel/shared/gateway'
import { CLIENT_HEADER, KernelError, PAUSED, PAUSED_CODE, type ErrorCode } from '@picreation/kernel/shared/rpc'
import { isReloading } from './reload'

/**
 * The kernel's `{ error, code }` as a KernelError, or a word on the status when it gave none. A server's answer that
 * the project is paused also pauses the page.
 */
export async function answer(res: Response): Promise<unknown> {
  const body = (await res.json()) as unknown
  if (!res.ok) {
    const { error, code, detail } = (body ?? {}) as { error?: string; code?: ErrorCode | typeof PAUSED_CODE; detail?: string }
    if (code === PAUSED_CODE) void tell('paused')
    throw new KernelError(
      code === PAUSED_CODE ? 'unavailable' : (code ?? 'internal'),
      error ?? `PiCreation 出错，请重试（状态码 ${res.status}）`,
      { detail },
    )
  }
  return body
}

/** 32 random hex. Not randomUUID: that needs a secure context, and a kernel reached by a network address is none. */
export const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')

/** This tab, as the kernel tells its pages apart. */
export const client = randomId()

/**
 * How long, in ms, a call without an answer waits before it fails. The browser cuts off the calls of a page that goes,
 * mostly before it says `pagehide`, while the kernel goes on with them: that is no refusal, and the page is gone by then.
 */
const GOING_MS = 1_000

/** Whether the kernel has another project open while the page stays on its own (`standStill`). */
let isStill = false

/**
 * Has the page make no more calls: the kernel has another project open, and most calls do not say which one they are for.
 * Each is refused as one to a paused project is, and the page says it is paused, until it is loaded anew.
 */
export function standStill(): void {
  isStill = true
  void tell('paused')
  back()
}

const refuseStill = () => {
  if (isStill) throw new KernelError('unavailable', PAUSED)
}

/** How long, in ms, a request waits at most for a kernel that is gone to be back, as while it is started again. */
const BACK_MS = 15_000
/** Settles once the kernel answers again, or the page stops trying; null while nothing says that it is gone. */
let gone: PromiseWithResolvers<void> | null = null

const pass = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Holds a request back while the kernel is gone, so that what is typed meanwhile is sent once it is back. Only one not
 * sent yet can wait: the kernel may have done what an unanswered one asked before it ended. Where another project is open
 * by then, it is not for that one: the page stands still, or goes, and a page that goes hears nothing of its calls.
 */
async function there(): Promise<void> {
  await Promise.race([gone?.promise, pass(BACK_MS)])
  refuseStill()
  if (!isReloading()) return
  await pass(GOING_MS)
  throw new Error('not sent: the page is loaded anew')
}

/** The kernel answers, or never will: what waited for it goes on. */
function back(): void {
  gone?.resolve()
  gone = null
}

async function send(name: string, body: string): Promise<unknown> {
  try {
    return await answer(
      await fetch(`rpc/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', [CLIENT_HEADER]: client }, body }),
    )
  } catch (error) {
    if (!(error instanceof KernelError)) await pass(GOING_MS)
    throw error
  }
}

/**
 * The last call of each name that waits for the kernel, which answers whoever asks the same again: a button that does
 * nothing yet is pressed more than once. Not an earlier one, or a value changed and changed back would stay changed.
 */
const waiting = new Map<string, { body: string; answer: Promise<unknown> }>()
/** The calls that take another back: each is a step of its own, and what is asked again after one is no repetition. */
const TAKES_BACK = new Set(['undo', 'redo', 'undoCancelSoonDownload'])
/**
 * The calls that can spend, by what the person asks for with them. None waits for the kernel: it would go ahead with what
 * others set meanwhile, which nobody here has seen.
 */
const SPENDS = new Map([
  ['run', '生成'],
  ['applyFix', '生成'],
  ['continueRuns', '生成'],
  ['colabGenerate', '生成'],
  ['runSteps', '运行'],
  ['runPluginCommand', '运行'],
  ['agentPrompt', '发送'],
  ['answerAsk', '发送'],
  ['answerQuestion', '发送'],
  ['selectObject', '选择'],
])

const call =
  (name: string) =>
  async (...args: unknown[]): Promise<unknown> => {
    refuseStill()
    const then = SPENDS.get(name)
    if (then && (gone || state === 'offline')) throw new KernelError('unavailable', `未连接，未${then}`)
    // JSON has no undefined: in a list it becomes null, which an optional argument refuses, so a left-out one is dropped.
    while (args.length && args.at(-1) === undefined) args.pop()
    const body = JSON.stringify(args)
    // Joined to the kernel again, the page asks for its session ahead of all that waits (`connected`).
    if (!gone || (name === 'session' && state === 'online')) return send(name, body)
    if (TAKES_BACK.has(name)) {
      waiting.clear()
      return there().then(() => send(name, body))
    }
    const last = waiting.get(name)
    if (last?.body === body) return last.answer
    const asked = {
      body,
      answer: there().then(() => {
        if (waiting.get(name) === asked) waiting.delete(name)
        return send(name, body)
      }),
    }
    waiting.set(name, asked)
    return asked.answer
  }

const listeners = new Map<Channel, Set<(payload: never) => void>>()

/**
 * How the page is joined to its kernel: `offline` while the event stream is lost and the page tries again, `paused`
 * once a server said the project's kernel has stopped, which only opening the page again starts, or the kernel has
 * another project open than the page (`standStill`), and `signedOut` once
 * the page's device was signed out, as by removing it in 我的设备, which only signing in again undoes.
 */
export type Connection = 'online' | 'offline' | 'paused' | 'signedOut'
/** Why the device was signed out, as a server said; `unsaid` where the answer gave no reason, as a desktop's kernel or a proxy's. */
export type SignedOutFor = SignedOutWhy | 'unsaid'
const connection = new Set<(state: Connection, why: SignedOutFor) => unknown>()
let state: Connection = 'online'
let why: SignedOutFor = 'unsaid'
/** Whether the page has stopped trying for good. */
const ended = () => state === 'paused' || state === 'signedOut'

/** Tells connection listeners of a change, and resolves once each is done with it; a page that stopped trying stays as it is. */
async function tell(next: Connection): Promise<void> {
  if (state === next || ended()) return
  state = next
  await Promise.all([...connection].map((listener) => listener(next, why)))
}

/**
 * How the kernel stands as the event stream is lost: `there` when it answers all the same, or why trying again would
 * not bring the stream back, a server that paused the project or the page's device signed out. It asks a call, not
 * `hello`, which a desktop's kernel answers anyone; `installs` only reads, and any device may make it. An answer that is
 * not JSON, or none, is a server or kernel not back yet, which the next try finds.
 */
const standing = (): Promise<'there' | 'paused' | 'signedOut' | null> =>
  fetch('rpc/installs', { method: 'POST', headers: { 'content-type': 'application/json', [CLIENT_HEADER]: client }, body: '[]' })
    .then(async (res) => {
      if (res.status === 401) {
        // One a proxy in between answers without JSON is signed out all the same, without saying why.
        why =
          (await res.json().then(
            (said: { signedOut?: SignedOutWhy }) => said.signedOut,
            () => undefined,
          )) ?? why
        return 'signedOut'
      }
      if (res.ok) return 'there'
      return ((await res.json()) as { code?: unknown }).code === PAUSED_CODE ? 'paused' : null
    })
    .catch(() => null)

/** How long, in ms, to wait before the first try to reconnect, and at most between later ones. */
const RETRY_FIRST_MS = 500
const RETRY_MAX_MS = 15_000
/** How long, in ms, a GET event stream may take to open before the page asks for it as a POST. */
const OPEN_WAIT_MS = 5_000

let wait = RETRY_FIRST_MS
/** Settles `start` once the stream first opens. */
let opened = () => {}
/**
 * Whether the event stream is asked for as a POST and read with fetch: once a GET's did not open, as behind a proxy
 * that holds a GET's answer back until it ends (Cloudflare's quick tunnels) but streams a POST's.
 */
let asPost = false
/** Where the stream is asked for, with the same id as the calls carry: while it is open, the kernel counts the tab as there to answer questions. */
const EVENTS = `events?client=${client}`

/**
 * Gives an event's payload to the listeners of its channel. A payload that does not parse, or a listener that throws,
 * is reported and the rest go on, as EventSource does: only failing to read the stream is the stream lost.
 */
function heard(channel: string, data: string): void {
  let payload: never
  try {
    payload = JSON.parse(data) as never
  } catch (error) {
    return reportError(error)
  }
  for (const listener of listeners.get(channel as Channel) ?? [])
    try {
      listener(payload)
    } catch (error) {
      reportError(error)
    }
}

/** How often the stream dropped. */
let drops = 0
/** Aborts as the stream drops the next time. */
let line = new AbortController()

/**
 * The stream opened: `start` settles, and a page that was offline is told it is back. What waited goes only once the page
 * has the project as it is by now, unless the stream dropped again meanwhile: another one can be open.
 */
async function connected(): Promise<void> {
  wait = RETRY_FIRST_MS
  opened()
  const had = drops
  await tell('online')
  if (drops === had) back()
}

/** The next try to open the stream, while one waits. */
let retry: ReturnType<typeof setTimeout> | undefined

/**
 * The stream dropped: it is asked for again after a wait that doubles each time, unless a server paused the project or
 * the device is signed out.
 */
function lost(): void {
  drops += 1
  line.abort()
  line = new AbortController()
  void tell('offline')
  gone ??= Promise.withResolvers()
  void standing().then((now) => {
    if (now) back()
    if (now === 'paused' || now === 'signedOut') return tell(now)
    retry = setTimeout(listen, wait)
    wait = Math.min(wait * 2, RETRY_MAX_MS)
  })
}

/** Opens the stream now rather than at the next try, while one waits; a try under way is left to finish. */
export function reconnect(): void {
  if (retry === undefined) return
  clearTimeout(retry)
  listen()
}

/** Hands each event of a Server-Sent Events body, as the kernel writes them, to `heard`; settles once the body ends. */
async function readEvents(body: NonNullable<Response['body']>): Promise<void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    text += value
    let end: number
    while ((end = text.indexOf('\n\n')) >= 0) {
      const block = text.slice(0, end)
      text = text.slice(end + 2)
      // A line starting with a colon is a comment, as the kernel's first line and keepalives are.
      const channel = /^event: (.*)$/m.exec(block)?.[1]
      const data = /^data: (.*)$/m.exec(block)?.[1]
      if (channel !== undefined && data !== undefined) heard(channel, data)
    }
  }
}

/** The event stream as a POST, read until it ends or fails, either of which is the stream lost. */
function listenAsPost(): void {
  fetch(EVENTS, { method: 'POST', headers: { [CLIENT_HEADER]: client } })
    .then(async (res) => {
      if (!res.ok || !res.body) return
      void connected()
      await readEvents(res.body)
    })
    .then(lost, lost)
}

/**
 * The one event stream. When it drops, it is opened again after a wait that doubles each time, and connection
 * listeners hear `offline` and then, once it is back, `online`: the page may have missed events in between. A server
 * that answers the project is paused, or that no longer signs the device in, gets no more tries.
 */
function listen(): void {
  retry = undefined
  if (ended()) return
  if (asPost) return listenAsPost()
  const source = new EventSource(EVENTS)
  // Both kernel messages and a broken stream use "error". Only the former carry data.
  for (const channel of CHANNELS)
    source.addEventListener(channel, (event) => {
      if ('data' in event) heard(channel, (event as MessageEvent<string>).data)
    })
  const slow = setTimeout(() => {
    source.close()
    asPost = true
    listenAsPost()
  }, OPEN_WAIT_MS)
  source.addEventListener('open', () => {
    clearTimeout(slow)
    void connected()
  })
  source.addEventListener('error', (event) => {
    if (event && 'data' in event) return
    clearTimeout(slow)
    // EventSource would retry by itself, but at its own steady pace, without saying it was gone, and it never sees why.
    source.close()
    lost()
  })
}

/** How many failed requests for parts in a row fail an upload. */
const PART_TRIES = 3

/**
 * What a platform's proxy answers in the gateway's place for a request it cut off or could not pass on, as Cloudflare's
 * 524 for one that ran too long.
 */
const CUT_OFF = new Set([502, 503, 504, 524])

/** `fetch`, where a proxy's `CUT_OFF` answer fails the request as a lost connection does. */
async function fromGateway(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init)
  if (CUT_OFF.has(res.status)) throw new KernelError('unavailable', `上传失败，请重试（状态码 ${res.status}）`)
  return res
}

/** Whether the kernel runs on a server, whose gateway takes a large upload in parts. */
const onServer = async () => (await api.session()).server !== undefined

/**
 * Sends `body` in parts of `UPLOAD_PART` to the gateway, for `path` under the page's base, and answers what the part
 * that completes it is answered, the kernel's answer to the whole. After a failed request, as a platform's proxy may
 * cut a long one off, the page asks the gateway which parts it keeps and goes on from the first it lacks, until
 * `PART_TRIES` requests failed in a row.
 */
async function inParts(path: string, body: Blob): Promise<Response> {
  const id = randomId()
  const count = Math.ceil(body.size / UPLOAD_PART)
  const to = encodeURIComponent(new URL(path, document.baseURI).pathname)
  const send = (n: number, request: (url: string, init: RequestInit) => Promise<Response>) =>
    request(`../../uploads/${id}/${n}?of=${count}&to=${to}`, {
      method: 'PUT',
      headers: { [CLIENT_HEADER]: client },
      body: body.slice(n * UPLOAD_PART, (n + 1) * UPLOAD_PART),
    })
  let n = 0
  let failed = 0
  // Whether a request failed since the gateway last said which parts it keeps.
  let lost = false
  while (lost || n < count - 1) {
    try {
      if (lost) {
        const res = await fromGateway(`../../uploads/${id}`)
        if (!res.ok) return res
        const kept = new Set((await res.json()) as number[])
        n = 0
        while (kept.has(n)) n += 1
        lost = false
        continue
      }
      const res = await send(n, fromGateway)
      if (!res.ok) return res
      n += 1
      failed = 0
    } catch (error) {
      if (++failed >= PART_TRIES) throw error
      lost = true
    }
  }
  // The last part's answer is the kernel's, which may have taken the whole before the answer was lost: sent again, it
  // could import it twice.
  return send(n, fetch)
}

/**
 * Posts `body` to `path` under the page's base, until `over` where it goes whole; on a server, one larger than a part
 * goes in parts.
 */
async function upload(
  path: 'assets' | 'media' | 'projects/import' | 'plugin-archive',
  body: Blob,
  over: AbortSignal | null = null,
): Promise<unknown> {
  refuseStill()
  if (gone) await there()
  const res =
    body.size > UPLOAD_PART && (await onServer()) ? await inParts(path, body) : await fetch(path, { method: 'POST', body, signal: over })
  return answer(res)
}

/**
 * Stores the picture `bytes` made on the page, as a mask is, until `over`; its asset id. It waits for the kernel for as
 * long as that is gone, and where the stream drops under it, it is sent anew: its own connection may be broken too, which
 * nothing says, and would never bring an answer.
 */
async function storePicture(bytes: Uint8Array, over: AbortSignal): Promise<string> {
  for (;;) {
    while (gone) await there()
    const cut = line.signal
    try {
      return ((await upload('assets', new Blob([bytes as Uint8Array<ArrayBuffer>]), AbortSignal.any([over, cut]))) as { id: string }).id
    } catch (error) {
      if (over.aborted || !cut.aborted || (error as Error).name !== 'AbortError') throw error
    }
  }
}

type RendererApi = Api & { importMedia(file: Blob): Promise<string>; storePicture: typeof storePicture }

export const api: RendererApi = {
  ...(Object.fromEntries(RPC_CALLS.map((name) => [name, call(name)])) as Omit<RendererApi, 'importImage' | 'importMedia' | 'on'>),
  importImage: async (bytes) => ((await upload('assets', new Blob([bytes as Uint8Array<ArrayBuffer>]))) as { id: string }).id,
  importMedia: async (file) => ((await upload('media', file)) as { id: string }).id,
  storePicture,
  on(channel, listener) {
    const set = listeners.get(channel) ?? new Set()
    listeners.set(channel, set)
    set.add(listener as (payload: never) => void)
    return () => set.delete(listener as (payload: never) => void)
  },
}

/** Sends a project file to the kernel for `importProject`; returns the upload id it answers. */
export async function uploadProject(file: Blob): Promise<string> {
  return ((await upload('projects/import', file)) as { upload: string }).upload
}

/** Sends a plugin archive to the server's worker, for its owner; returns the source `installPlugin` takes for it. */
export async function uploadPluginArchive(file: Blob): Promise<string> {
  return ((await upload('plugin-archive', file)) as { source: string }).source
}

/**
 * Listens for the event stream dropping, coming back, its project pausing, or the device being signed out, with why it
 * was once it is (`signedOut`). Calls that waited for the kernel go once what the listener returns for `online` settles.
 */
export function onConnection(listener: (state: Connection, why: SignedOutFor) => unknown): void {
  connection.add(listener)
}

/**
 * Checks that the kernel speaks this page's protocol and opens the event stream; settles once it is open, so a session
 * asked for after it misses no change.
 */
export async function start(): Promise<void> {
  const hello = (await answer(await fetch('hello'))) as Hello
  if (hello.protocol !== PROTOCOL) throw new Error(`页面版本过旧，请刷新（PiCreation ${hello.version}）`)
  await new Promise<void>((resolve) => {
    opened = resolve
    listen()
  })
}
