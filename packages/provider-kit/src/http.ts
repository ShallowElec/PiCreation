/**
 * One call to a provider: written from its template, signed in, sent, and its answer read; an error answer becomes a
 * message for the user, and a "too many requests" is waited out and tried again a few times.
 */
import { subscribe } from 'node:diagnostics_channel'
import type { CancelSignal, Cost, Json, Progress } from '@picreation/plugin-api'
import type { ProviderCall, ProviderDefinition } from './definition.ts'
import { render, select } from './template.ts'

/** How a call reaches the network and waits; tests replace both. */
export interface Transport {
  fetch: typeof fetch
  /** Resolves after `ms`, or rejects with the signal's reason once it aborts. */
  wait(ms: number, signal: CancelSignal): Promise<void>
}

/**
 * How long a request may go without the first byte of its answer before it is given up, in ms: as long as the kernel
 * waits for a key check. A stalled proxy or captive portal takes the request and never answers, and Node's fetch would
 * wait five minutes for the headers; polling a long job is many requests, each with this limit of its own.
 */
export const ANSWER_MS = 60_000

/**
 * How fast a request's body is taken to go out while its answer is waited for, in bytes per ms: 64 KB/s, a slow uplink.
 * The answer comes only once the body has been sent, so a large input picture or a submit carrying pictures inline is
 * given that long on top of `ANSWER_MS`, and only silence after it fails the request.
 */
const SENDING_BYTES_PER_MS = 64

/** About how many bytes body `body` sends: a string by its length, which is its size in bytes for the base64 it mostly is. */
function bodyBytes(body: RequestInit['body']): number {
  if (typeof body === 'string') return body.length
  if (body instanceof Blob) return body.size
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength
  if (body instanceof FormData) return [...body.values()].reduce((sum, v) => sum + (typeof v === 'string' ? v.length : v.size), 0)
  return 0
}

/**
 * The messages for the failures every provider has. A refused key says no more than that: where the key is fixed
 * depends on where the message shows, so the caller adds the way there, as the kernel does to a run's failure.
 */
export const MESSAGES = {
  refused: '未通过平台安全审核：修改提示词或输入图片后重试',
  auth: 'API 密钥无效或无权限',
  quota: '账户余额不足，请充值后重试',
  busy: '平台请求过多，稍后重试',
  // Whatever the system said, which is no reader's language.
  unreachable: '无法连接平台：检查网络或代理后重试',
  // No number of seconds, as the call that makes a picture of a slow model is given longer; the kernel names the platform
  // in place of 平台 where it shows a run's failure.
  stalled: '平台长时间没有回应：检查网络或代理后重试',
  expired: '任务已完成并计费，但结果已过期，无法取回',
  // Shown after the kernel's own words, that the job is done and paid for but not saved.
  unfetched: '平台没有提供结果文件，可能已过期：稍后重试，或在队列中移出列表',
  missing: '平台已找不到这个任务，可能已经计费',
  unnumbered: '平台没有给出任务编号，可能已经计费',
  nothing: '平台没有返回结果',
}

/** The amount an answer states as a charge by `value`, a number or a text that is one; undefined for anything else, or below zero. */
export function statedAmount(value: unknown): number | undefined {
  const amount = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(amount) && amount >= 0 ? amount : undefined
}

/**
 * What a run's error says besides (`RunError`) of a request the platform answered, for the kernel's books: `cost` is what
 * the answer says was charged. `empty` is of one that made nothing: `over`, refused or failed there, which only its charge
 * is told of; `done`, told as done with nothing in it, which costs nobody knows what where the answer names no charge.
 */
export interface Outcome {
  cost?: Cost
  empty?: 'done' | 'over'
}

/**
 * `MESSAGES.busy`, of a platform that said to come back in `seconds`: rounded up, so that no retry comes too early, and
 * in the smaller unit below two of the larger, as an hour and a second would read as two hours.
 */
function busyFor(seconds: number | undefined): string {
  if (!seconds) return MESSAGES.busy
  const [unit, size] = (
    [
      ['天', 86_400],
      ['小时', 3600],
      ['分钟', 60],
    ] as const
  ).find(([, size]) => seconds === size || seconds >= 2 * size) ?? ['秒', 1]
  return MESSAGES.busy.replace('稍后', `约 ${Math.ceil(seconds / size)} ${unit}后`)
}

/** Whether `message` is one of `busyFor`. */
const isBusy = (message: string): boolean => message.startsWith('平台请求过多，')

/**
 * A request the app sends nowhere by a rule of its own, with why: what a `Transport` rejects with for one. No other try
 * changes it, and it says nothing of the platform.
 */
export class NotAllowed extends Error {
  override name = 'NotAllowed'
}

/** A call that failed: what the platform answered, or that it did not, which says what is known of a job it was about. */
export class CallFailed extends Error {
  override name = 'CallFailed'
  /** The HTTP status of the answer; undefined when none came. */
  readonly status: number | undefined
  /** The platform never got the request, as no connection was made. */
  readonly unsent: boolean
  /** What the platform or the system said of it (`RunError.said`), without what an address is signed by. */
  readonly said: string | undefined

  constructor(
    message: string,
    { status, cause, unsent = false, said }: { status?: number; cause?: unknown; unsent?: boolean; said?: string | undefined } = {},
  ) {
    super(message, cause === undefined ? undefined : { cause })
    this.status = status
    this.unsent = unsent
    this.said = said
  }

  /** Asked again later the platform may answer: it could not be reached, had trouble of its own or was asked too often. */
  get passing(): boolean {
    if ([MESSAGES.refused, MESSAGES.quota, MESSAGES.auth].includes(this.message)) return false
    return this.status === undefined || this.status === 429 || this.status >= 500
  }

  /**
   * The request makes nothing and costs nothing: the platform never got it, or said no. A platform that timed out (408),
   * and a proxy or gateway that gave up on it (502, 504, Cloudflare's 52x), do not say whether it took the request.
   */
  get over(): boolean {
    const { status } = this
    return status === undefined ? this.unsent : ![408, 502, 504].includes(status) && (status < 520 || status > 530)
  }
}

/** The errors connections were not made for: no address, nobody there, no proxy to go through, no safe connection. */
const NOT_CONNECTED = new WeakSet<object>()
// A reset says the same, as `fetch` reports it, before the request left and after; only undici tells here which it was.
subscribe('undici:client:connectError', (message) => NOT_CONNECTED.add((message as { error: Error }).error))

/** Whether `error`, a fetch's, says that the request never left, as no connection was made for it. */
const neverConnected = (error: unknown): boolean => error instanceof Error && (NOT_CONNECTED.has(error) || neverConnected(error.cause))

/** The system's code for why `error`, a fetch's, failed, such as `ECONNREFUSED`: its words name the proxy's address. */
export function codeOf(error: unknown): string {
  if (!(error instanceof Error)) return 'no reason given'
  if (error.cause instanceof Error) return codeOf(error.cause)
  const { code } = error as NodeJS.ErrnoException
  return typeof code === 'string' ? code : error.name
}

/**
 * Whether `message`, the error of a request a provider made, tells of the content, the account or the network rather
 * than of the definition: no change to it fixes a refusal, an empty balance, too many requests, no connection or a
 * result fetched too late.
 */
export function outsideDefinition(message: string): boolean {
  const { refused, quota, unreachable, stalled, expired } = MESSAGES
  return isBusy(message) || [refused, quota, unreachable, stalled, expired].includes(message)
}

/** Whether `message`, the error of a request a provider made, says the request never reached the platform. */
export function unreachable(message: string): boolean {
  return message === MESSAGES.unreachable || message === MESSAGES.stalled
}

/** Whether `message`, the error of a request a provider made, says the platform did not answer in time (`ANSWER_MS`). */
export function stalled(message: string): boolean {
  return message === MESSAGES.stalled
}

/** As many as `fetch` follows. */
const REDIRECTS = 20

/**
 * `fetch` of a request that may carry the key, which a redirect to another origin never does: it goes on there without
 * its headers, where `fetch` itself would leave out Authorization alone, and with a body, which may hold the key too, it
 * goes nowhere.
 */
async function withoutKeyElsewhere(transport: Pick<Transport, 'fetch'>, url: URL, init: RequestInit): Promise<Response> {
  let [at, sent] = [url, init]
  for (let hop = 0; ; hop++) {
    const response = await transport.fetch(at, { ...sent, redirect: 'manual' })
    const { status } = response
    const location = [301, 302, 303, 307, 308].includes(status) ? response.headers.get('location') : null
    if (location === null) return response
    await response.body?.cancel()
    const next = URL.parse(location, at)
    if (!/^https?:$/.test(next?.protocol ?? '') || !next || hop >= REDIRECTS) throw new NotAllowed('平台把请求转到了无法访问的地址')
    // As `fetch` has it: what is done is looked at, and only 307 and 308 ask for the same again.
    if (sent.method !== 'GET' && (status === 303 || (status < 303 && sent.method === 'POST'))) {
      const headers = new Headers(sent.headers)
      headers.delete('content-type')
      const { body: _, ...rest } = sent
      sent = { ...rest, method: 'GET', headers }
    }
    if (next.origin !== at.origin) {
      if (sent.body != null) throw new NotAllowed(`平台把请求转到了 ${next.host}，密钥不会发送到那里`)
      const { headers: _, ...rest } = sent
      sent = rest
    }
    at = next
  }
}

/**
 * `transport.fetch`, given up as `MESSAGES.stalled` when no answer comes within `answerMs` of its body being sent
 * (`SENDING_BYTES_PER_MS`), and as `MESSAGES.unreachable` when it cannot be sent, unless that is not allowed
 * (`NotAllowed`); once the answer has come, only `signal` stops reading its body. Redirects are followed as
 * `withoutKeyElsewhere` does, or as `fetch` does for a request that is `keyless`.
 */
export async function answered(
  transport: Pick<Transport, 'fetch'>,
  url: URL | string,
  init: RequestInit,
  signal: CancelSignal,
  answerMs = ANSWER_MS,
  keyless = false,
): Promise<Response> {
  const to = URL.parse(url)
  const late = new AbortController()
  const waits = answerMs + bodyBytes(init.body) / SENDING_BYTES_PER_MS
  const timer = setTimeout(() => late.abort(), waits)
  try {
    // A platform may answer with an address in its own storage, such as gs://, which `fetch` fails as it does a lost connection.
    if (!to || !/^https?:$/.test(to.protocol)) throw new NotAllowed('平台给出的地址不是网址，无法访问')
    // The app hands every backend the platform's AbortSignal; plugin-api only names its shape.
    const request = { ...init, signal: AbortSignal.any([signal as AbortSignal, late.signal]) }
    return await (keyless ? transport.fetch(url, request) : withoutKeyElsewhere(transport, to, request))
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (late.signal.aborted)
      throw new CallFailed(MESSAGES.stalled, { cause: error, said: `no answer from ${to?.host} in ${Math.round(waits / 1000)} s` })
    // An address may be signed, so only where it leads is told.
    if (error instanceof NotAllowed) throw Object.assign(error, { said: to ? `not sent to ${to.protocol}//${to.host}` : 'not an address' })
    // What the system said, such as `connect ECONNREFUSED 127.0.0.1:9`, stays in the cause, which the plugin host logs.
    const said = `no connection to ${to?.host}: ${codeOf(error)}`
    throw new CallFailed(MESSAGES.unreachable, { cause: error, unsent: neverConnected(error), said })
  } finally {
    clearTimeout(timer)
  }
}

/** Whether `message`, the error of a request a provider made, says the platform refused the key it was sent. */
export function refusedKey(message: string): boolean {
  return message === MESSAGES.auth
}

/** Tries of a call the provider answers with "too many requests", and the longest wait between two, in seconds. */
const ATTEMPTS = 4
const LONGEST_WAIT = 60

/** The base URL for the region the credentials name, else the first. */
function base(definition: ProviderDefinition, credentials: Readonly<Record<string, string>>): string {
  const { baseUrl, region } = definition
  if (typeof baseUrl === 'string') return baseUrl
  const named = region ? baseUrl[credentials[region] ?? ''] : undefined
  return named ?? Object.values(baseUrl)[0] ?? ''
}

/** A request as fetch takes it, from a call's templates. */
export async function build(
  definition: ProviderDefinition,
  call: ProviderCall,
  variables: Record<string, unknown>,
): Promise<{ url: URL; init: RequestInit }> {
  const credentials = (variables['credentials'] ?? {}) as Record<string, string>
  const path = await render(call.url, variables)
  if (typeof path !== 'string') throw new Error(`the address ${call.url} needs a value the request does not have`)
  const url = new URL(/^https?:\/\//.test(path) ? path : `${base(definition, credentials).replace(/\/$/, '')}/${path.replace(/^\//, '')}`)
  for (const [key, template] of Object.entries(call.query ?? {})) {
    const value = await render(template, variables)
    if (value !== undefined) url.searchParams.set(key, String(value))
  }
  const headers = new Headers()
  for (const [key, template] of Object.entries(call.headers ?? {})) {
    const value = await render(template, variables)
    if (value !== undefined) headers.set(key, String(value))
  }
  const auth = definition.auth
  const signIn = await render(auth.value, variables)
  if (typeof signIn === 'string') {
    if ('header' in auth) headers.set(auth.header, signIn)
    else url.searchParams.set(auth.query, signIn)
  }
  let body: string | FormData | undefined
  if (call.json !== undefined) {
    headers.set('content-type', 'application/json')
    body = JSON.stringify(await render(call.json, variables))
  } else if (call.multipart) {
    const form = new FormData()
    for (const [key, template] of Object.entries(call.multipart)) {
      const value = await render(template, variables)
      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
        if (item instanceof File) form.append(key, item, item.name)
        else form.append(key, typeof item === 'string' ? item : JSON.stringify(item))
    }
    body = form
  }
  return { url, init: { method: call.method ?? (body === undefined ? 'GET' : 'POST'), headers, ...(body === undefined ? {} : { body }) } }
}

/** An answer's body: JSON when it is, else its text, else null. One cut off on its way is no answer. */
async function answerOf(response: Response, signal: CancelSignal): Promise<Json> {
  const text = await response.text().catch((error: unknown) => {
    if (signal.aborted) throw signal.reason
    throw new CallFailed(MESSAGES.unreachable, { cause: error, said: `the answer was cut off: ${codeOf(error)}` })
  })
  if (!text) return null
  try {
    return JSON.parse(text) as Json
  } catch {
    // Some errors come as plain text or HTML; the text is still what the provider said.
    return text
  }
}

/** The provider's codes and message in an error answer. */
export function said(definition: ProviderDefinition, answer: Json): { codes: string[]; message: string } {
  const codes = definition.errors.code.flatMap((p) => select(answer, p)).map(String)
  const message = redact(
    definition.errors.message.flatMap((p) => select(answer, p)).find((v): v is string => typeof v === 'string' && v.length > 0) ??
      (typeof answer === 'string' ? answer.slice(0, 300) : ''),
  )
  return { codes, message }
}

/** The same as one line, for `CallFailed.said`. */
export function wordsOf(definition: ProviderDefinition, answer: Json): string {
  const { codes, message } = said(definition, answer)
  // Some platforms put their sentence where others have a code.
  return [...new Set([...codes.map(redact), message])].filter(Boolean).join(' ')
}

/** Keep a provider's explanation without displaying credentials or signed result links it may have echoed. */
export function redact(message: string): string {
  return message
    .replace(
      /(["']?(?:api[_ -]?key|access[_ -]?token|token|authorization|password|secret)["']?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[已隐藏]',
    )
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [已隐藏]')
    .replace(/https?:\/\/[^\s)\]}]+/gi, '链接[已隐藏]')
}

/** The message for a failure the provider reports with these codes, when they say what kind it is. */
export function known(definition: ProviderDefinition, codes: string[]): string | undefined {
  const has = (list: string[]) => codes.some((c) => list.includes(c))
  if (has(definition.errors.refused)) return MESSAGES.refused
  if (has(definition.errors.quota)) return MESSAGES.quota
  if (has(definition.errors.auth)) return MESSAGES.auth
  return undefined
}

/** Seconds to wait from a Retry-After header, in seconds or as a date. */
function retryAfter(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const date = Date.parse(header)
  return Number.isNaN(date) ? undefined : Math.max(0, (date - Date.now()) / 1000)
}

/** What a request that may cost money tells the app (`JobContext`), for each time it is sent. */
export interface Paid {
  sending(): Promise<void>
  ended(): void
  /** What the request makes comes with its answer alone: there is no job to ask the platform about after. */
  once: boolean
}

/**
 * Sends a request and answers its JSON, or throws what went wrong in words for the user (`CallFailed`). A call `aboutKey`
 * holds nothing but the key, such as the balance: only the statuses the definition lists in `keyRefused` say the key was
 * refused there, so that another refusal, such as a key without a scope or a wrong address, does not count as one.
 * `during` is the run's own signal, which ends the wait between two tries at once, where `signal` lets one half sent end.
 */
export async function send(
  definition: ProviderDefinition,
  transport: Transport,
  request: { url: URL; init: RequestInit },
  signal: CancelSignal,
  {
    progress,
    aboutKey = false,
    answerMs,
    paid,
    during = signal,
  }: { progress?: (progress: Progress) => void; aboutKey?: boolean; answerMs?: number; paid?: Paid; during?: CancelSignal } = {},
): Promise<Json> {
  for (let attempt = 1; ; attempt++) {
    await paid?.sending()
    let failure: CallFailed
    let asked: number | undefined
    try {
      const response = await answered(transport, request.url, request.init, signal, answerMs)
      const answer = await answerOf(response, signal)
      if (response.ok) return answer
      asked = retryAfter(response)
      const { status } = response
      failure = new CallFailed(refusal(definition, status, answer, aboutKey), {
        status,
        said: `HTTP ${status} ${wordsOf(definition, answer)}`.trim(),
      })
    } catch (error) {
      if (error instanceof NotAllowed) paid?.ended()
      if (!(error instanceof CallFailed)) throw error
      failure = error
    }
    const { status } = failure
    // A platform that broke down over the picture itself, giving no reason, may have made it and charged for it.
    const unclear = paid?.once === true && status === 500 && failure.passing
    if (failure.over && !unclear) paid?.ended()
    const later = failure.message === MESSAGES.busy || (status === 503 && asked !== undefined)
    if (!later) throw failure
    // Without a Retry-After, back off exponentially, as the providers' guides ask.
    const seconds = asked ?? 2 ** (attempt - 1)
    if (attempt >= ATTEMPTS || seconds > LONGEST_WAIT)
      throw new CallFailed(busyFor(asked), { said: failure.said, ...(status === undefined ? {} : { status }) })
    progress?.({ phase: `请求过多，${Math.ceil(seconds)} 秒后重试` })
    await transport.wait(seconds * 1000, during)
  }
}

/** What an answer with an error `status` says, in words for the user. */
function refusal(definition: ProviderDefinition, status: number, answer: Json, aboutKey: boolean): string {
  const { codes, message } = said(definition, answer)
  const kind = known(definition, codes)
  if (kind) return kind
  if (status === 402) return MESSAGES.quota
  if ((aboutKey ? definition.keyRefused : [401, 403]).includes(status)) return MESSAGES.auth
  if (status === 429) return MESSAGES.busy
  const detail = message ? `：${message}` : ''
  return status >= 500 ? `平台暂时无法处理请求，稍后重试（状态码 ${status}）${detail}` : `平台拒绝了请求（状态码 ${status}）${detail}`
}
