/**
 * One call to a provider: written from its template, signed in, sent, and its answer read; an error answer becomes a
 * message for the user, and a "too many requests" is waited out and tried again a few times.
 */
import type { CancelSignal, Json, Progress } from '@picreation/plugin-api'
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
}

/**
 * Whether `message`, the error of a request a provider made, tells of the content, the account or the network rather
 * than of the definition: no change to it fixes a refusal, an empty balance, too many requests or no connection.
 */
export function outsideDefinition(message: string): boolean {
  return [MESSAGES.refused, MESSAGES.quota, MESSAGES.busy, MESSAGES.unreachable, MESSAGES.stalled].includes(message)
}

/** Whether `message`, the error of a request a provider made, says the request never reached the platform. */
export function unreachable(message: string): boolean {
  return message === MESSAGES.unreachable || message === MESSAGES.stalled
}

/** Whether `message`, the error of a request a provider made, says the platform did not answer in time (`ANSWER_MS`). */
export function stalled(message: string): boolean {
  return message === MESSAGES.stalled
}

/**
 * `transport.fetch`, given up as `MESSAGES.stalled` when no answer comes within `answerMs` of its body being sent
 * (`SENDING_BYTES_PER_MS`), and as `MESSAGES.unreachable` when it cannot be sent; once the answer has come, only
 * `signal` stops reading its body.
 */
export async function answered(
  transport: Pick<Transport, 'fetch'>,
  url: URL | string,
  init: RequestInit,
  signal: CancelSignal,
  answerMs = ANSWER_MS,
): Promise<Response> {
  const late = new AbortController()
  const timer = setTimeout(() => late.abort(), answerMs + bodyBytes(init.body) / SENDING_BYTES_PER_MS)
  try {
    // The app hands every backend the platform's AbortSignal; plugin-api only names its shape.
    return await transport.fetch(url, { ...init, signal: AbortSignal.any([signal as AbortSignal, late.signal]) })
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (late.signal.aborted) throw new Error(MESSAGES.stalled, { cause: error })
    // What the system said, such as `connect ECONNREFUSED 127.0.0.1:9`, stays in the cause, which the plugin host logs.
    throw new Error(MESSAGES.unreachable, { cause: error })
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

/** An answer's body: JSON when it is, else its text, else null. */
async function answerOf(response: Response): Promise<Json> {
  const text = await response.text()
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

/** Keep a provider's explanation without displaying credentials or signed result links it may have echoed. */
function redact(message: string): string {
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

/**
 * Sends a request and answers its JSON, or throws what went wrong in words for the user. A call `aboutKey` holds
 * nothing but the key, such as the balance: only the statuses the definition lists in `keyRefused` say the key was
 * refused there, so that another refusal, such as a key without a scope or a wrong address, does not count as one.
 */
export async function send(
  definition: ProviderDefinition,
  transport: Transport,
  request: { url: URL; init: RequestInit },
  signal: CancelSignal,
  { progress, aboutKey = false, answerMs }: { progress?: (progress: Progress) => void; aboutKey?: boolean; answerMs?: number } = {},
): Promise<Json> {
  for (let attempt = 1; ; attempt++) {
    const response = await answered(transport, request.url, request.init, signal, answerMs)
    const answer = await answerOf(response)
    if (response.ok) return answer
    const { codes, message } = said(definition, answer)
    const kind = known(definition, codes)
    if (kind) throw new Error(kind)
    const { status } = response
    if (status === 402) throw new Error(MESSAGES.quota)
    if ((aboutKey ? definition.keyRefused : [401, 403]).includes(status)) throw new Error(MESSAGES.auth)
    const asked = retryAfter(response)
    if (status === 429 || (status === 503 && asked !== undefined)) {
      // Without a Retry-After, back off exponentially, as the providers' guides ask.
      const seconds = asked ?? 2 ** (attempt - 1)
      if (attempt >= ATTEMPTS || seconds > LONGEST_WAIT) throw new Error(MESSAGES.busy)
      progress?.({ phase: `请求过多，${Math.ceil(seconds)} 秒后重试` })
      await transport.wait(seconds * 1000, signal)
      continue
    }
    const detail = message ? `：${message}` : ''
    throw new Error(
      status >= 500 ? `平台暂时无法处理请求，稍后重试（状态码 ${status}）${detail}` : `平台拒绝了请求（状态码 ${status}）${detail}`,
    )
  }
}
