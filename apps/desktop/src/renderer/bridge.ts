/**
 * The kernel as the page reaches it: the same calls and events as in-process, over the HTTP of the kernel that served
 * this page. Calls carry the kernel's cookie, which the page got when it was first opened with the token. Every address
 * is relative, so it resolves against the page's base: the kernel's routes are under it, at `/` on a desktop and at
 * `/p/<project>/` on a server.
 */
import { CHANNELS, PROTOCOL, RPC_CALLS, type Api, type Channel, type Hello } from '@picreation/kernel/shared/api'
import { CLIENT_HEADER, KernelError, PAUSED_CODE, type ErrorCode } from '@picreation/kernel/shared/rpc'

/**
 * The kernel's `{ error, code }` as a KernelError, or a word on the status when it gave none. A server's answer that
 * the project is paused also pauses the page.
 */
export async function answer(res: Response): Promise<unknown> {
  const body = (await res.json()) as unknown
  if (!res.ok) {
    const { error, code } = (body ?? {}) as { error?: string; code?: ErrorCode | typeof PAUSED_CODE }
    if (code === PAUSED_CODE) tell('paused')
    throw new KernelError(code === PAUSED_CODE ? 'unavailable' : (code ?? 'internal'), error ?? `内核没有答应（${res.status}）`)
  }
  return body
}

/** This tab, as the kernel tells its pages apart. Not randomUUID: that needs a secure context, and a kernel reached by a network address is none. */
export const client = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')

const call =
  (name: string) =>
  async (...args: unknown[]): Promise<unknown> => {
    // JSON has no undefined: in a list it becomes null, which an optional argument refuses, so a left-out one is dropped.
    while (args.length && args.at(-1) === undefined) args.pop()
    return answer(
      await fetch(`rpc/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CLIENT_HEADER]: client },
        body: JSON.stringify(args),
      }),
    )
  }

const listeners = new Map<Channel, Set<(payload: never) => void>>()

/**
 * How the page is joined to its kernel: `offline` while the event stream is lost and the page tries again, `paused`
 * once a server said the project's kernel has stopped, which only opening the page again starts.
 */
export type Connection = 'online' | 'offline' | 'paused'
const connection = new Set<(state: Connection) => void>()
let state: Connection = 'online'

/** Tells connection listeners of a change; a paused page stays paused. */
function tell(next: Connection): void {
  if (state === next || state === 'paused') return
  state = next
  for (const listener of connection) listener(next)
}

/**
 * Whether a server answers that this page's project is paused. An answer that is not JSON, or none, is a server or
 * kernel not back yet, which the next try finds.
 */
const isPaused = () =>
  fetch('hello')
    .then(async (res) => !res.ok && ((await res.json()) as { code?: unknown }).code === PAUSED_CODE)
    .catch(() => false)

/** How long, in ms, to wait before the first try to reconnect, and at most between later ones. */
const RETRY_FIRST_MS = 500
const RETRY_MAX_MS = 15_000

let wait = RETRY_FIRST_MS
/** Settles `start` once the stream first opens. */
let opened = () => {}

/**
 * The one event stream. When it drops, it is opened again after a wait that doubles each time, and connection
 * listeners hear `offline` and then, once it is back, `online`: the page may have missed events in between. A server
 * that answers the project is paused gets no more tries.
 */
function listen(): void {
  if (state === 'paused') return
  // The same id as the calls carry: while this stream is open, the kernel counts the tab as there to answer questions.
  const source = new EventSource(`events?client=${client}`)
  for (const channel of CHANNELS) {
    source.addEventListener(channel, (event) => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as never
      for (const listener of listeners.get(channel) ?? []) listener(payload)
    })
  }
  source.addEventListener('open', () => {
    wait = RETRY_FIRST_MS
    opened()
    tell('online')
  })
  source.addEventListener('error', () => {
    // EventSource would retry by itself, but at its own steady pace, without saying it was gone, and it never sees why.
    source.close()
    tell('offline')
    void isPaused().then((paused) => {
      if (paused) return tell('paused')
      setTimeout(listen, wait)
      wait = Math.min(wait * 2, RETRY_MAX_MS)
    })
  })
}

export const api: Api = {
  ...(Object.fromEntries(RPC_CALLS.map((name) => [name, call(name)])) as Omit<Api, 'importImage' | 'on'>),
  importImage: async (bytes) => {
    const res = await fetch('assets', { method: 'POST', body: bytes as Uint8Array<ArrayBuffer> })
    return ((await answer(res)) as { id: string }).id
  },
  on(channel, listener) {
    const set = listeners.get(channel) ?? new Set()
    listeners.set(channel, set)
    set.add(listener as (payload: never) => void)
    return () => set.delete(listener as (payload: never) => void)
  },
}

/** Sends a project file to the kernel for `importProject`; returns the upload id it answers. */
export async function uploadProject(file: Blob): Promise<string> {
  const res = await fetch('projects/import', { method: 'POST', body: file })
  return ((await answer(res)) as { upload: string }).upload
}

/** Sends a plugin archive to the server's worker, for its owner; returns the source `installPlugin` takes for it. */
export async function uploadPluginArchive(file: Blob): Promise<string> {
  const res = await fetch('plugin-archive', { method: 'POST', body: file })
  return ((await answer(res)) as { source: string }).source
}

/** Listens for the event stream dropping, coming back, or its project pausing. */
export function onConnection(listener: (state: Connection) => void): void {
  connection.add(listener)
}

/**
 * Checks that the kernel speaks this page's protocol and opens the event stream; settles once it is open, so a session
 * asked for after it misses no change.
 */
export async function start(): Promise<void> {
  const hello = (await answer(await fetch('hello'))) as Hello
  if (hello.protocol !== PROTOCOL)
    throw new Error(`这个页面和内核 ${hello.version} 不匹配（协议 ${PROTOCOL} 对 ${hello.protocol}），请刷新页面`)
  await new Promise<void>((resolve) => {
    opened = resolve
    listen()
  })
}
