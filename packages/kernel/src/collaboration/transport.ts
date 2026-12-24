/** A pinned, public-Internet-only transport for the collaboration signalling service. */
import { createHash, X509Certificate } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { Agent, request, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { type Duplex, Readable } from 'node:stream'
import { checkServerIdentity } from 'node:tls'
import { NO_PROXY } from '../download'
import { isPublicAddress } from '../net/address'
import { KernelError } from '../shared/rpc'

const JSON_LIMIT = 65_536
// A fresh TLS handshake on a high-latency link can take nearly 30s. A write must not be replayed on timeout.
const REQUEST_TIMEOUT = 45_000
// Some routes reset TLS after 5s or leave TCP open without ever completing the handshake.
const SECOND_HANDSHAKE = 5_500
const connectionSignal = Symbol('connectionSignal')
type ConnectionOptions = RequestOptions & { [connectionSignal]?: AbortSignal }

/** Direct probes and pinned requests can try a second handshake before writing the request once. */
class DirectAgent extends Agent {
  override createConnection(options: ConnectionOptions, ready?: (err: Error | null, socket: Duplex) => void) {
    const signal = options[connectionSignal]
    const first = super.createConnection(options)
    if (!first || !ready || !signal) return first
    const pending = new Set<Duplex>()
    let startedSecond = false
    let settled = false
    const finish = (error: Error | null, socket: Duplex) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      for (const candidate of pending) if (error || candidate !== socket) candidate.destroy()
      pending.clear()
      ready(error, socket)
    }
    const abort = () => finish(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'), first)
    const watch = (socket: Duplex) => {
      pending.add(socket)
      const failed = (error: NodeJS.ErrnoException) => {
        if (settled) return
        pending.delete(socket)
        socket.destroy()
        // Certificate and identity failures must never be hidden by the other candidate.
        if (error.code !== 'ECONNRESET' && error.code !== 'ETIMEDOUT') return finish(error, socket)
        if (!startedSecond) startSecond()
        if (!pending.size) finish(error, socket)
      }
      socket.once('error', failed)
      socket.once('secureConnect', () => {
        socket.off('error', failed)
        finish(null, socket)
      })
    }
    const startSecond = () => {
      if (settled || startedSecond) return
      startedSecond = true
      const second = super.createConnection(options)
      if (second) watch(second)
    }
    const timer = setTimeout(startSecond, SECOND_HANDSHAKE).unref()
    watch(first)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    return undefined
  }
}

type Address = { address: string; family: 4 | 6 }

const failed = (message: string) => new KernelError('refused', message)

function requestError(error: Error) {
  const code = (error as NodeJS.ErrnoException).code
  if (error.name === 'TimeoutError' || code === 'ETIMEDOUT') return new KernelError('unavailable', '连接协作服务超时')
  if (code === 'ERR_PROXY_TUNNEL') return new KernelError('unavailable', '代理连接失败')
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH')
    return new KernelError('unavailable', '无法连接协作服务')
  if (typeof code === 'string' && (code.startsWith('ERR_TLS_') || code.startsWith('CERT_'))) return failed('协作服务证书无效')
  return error
}

function serviceOrigin(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw failed('地址无效')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash)
    throw failed('必须是 HTTPS 服务地址')
  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1')
  if (isIP(host)) throw failed('不能使用 IP 地址')
  return parsed
}

export async function publicAddresses(host: string): Promise<Address[]> {
  let answers: { address: string; family: number }[]
  try {
    answers = await lookup(host, { all: true, order: 'verbatim' })
  } catch {
    throw failed('无法解析服务地址')
  }
  if (answers.length === 0) throw failed('无法解析服务地址')
  const unsafe = answers.find((answer) => !isPublicAddress(answer.address))
  if (unsafe) throw failed('服务地址解析到本机或内网')
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }))
}

type FetchInput = string | URL | Request

function requestUrl(input: FetchInput): URL {
  return new URL(input instanceof Request ? input.url : input.toString())
}

function sameOrigin(value: URL, origin: URL): void {
  if (value.origin !== origin.origin) throw failed('请求地址不属于已确认的服务')
}

function requestHeaders(input: FetchInput, init: RequestInit | undefined): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
  return headers
}

async function requestBody(input: FetchInput, init: RequestInit | undefined): Promise<Buffer | undefined> {
  const body = init?.body
  if (body === undefined && !(input instanceof Request)) return undefined
  if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)) throw failed('请求内容无效')
  const bytes = body === undefined ? Buffer.from(await (input as Request).arrayBuffer()) : Buffer.from(body)
  if (bytes.byteLength > JSON_LIMIT) throw failed('请求内容过大')
  return bytes
}

function headersOf(values: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(values)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item)
    else if (value !== undefined) headers.set(name, value)
  }
  return headers
}

function readJson(stream: Readable, length: number | undefined): Promise<Buffer> {
  if (length !== undefined && length > JSON_LIMIT) {
    stream.destroy()
    return Promise.reject(failed('服务响应过大'))
  }
  return new Promise((resolve, reject) => {
    let size = 0
    const parts: Buffer[] = []
    stream.on('data', (part: Buffer) => {
      size += part.byteLength
      if (size > JSON_LIMIT) stream.destroy(failed('服务响应过大'))
      else parts.push(part)
    })
    stream.once('error', (error) => reject(requestError(error)))
    stream.once('end', () => resolve(Buffer.concat(parts)))
    stream.once('close', () => {
      if (!stream.readableEnded) reject(new KernelError('unavailable', '协作服务连接中断'))
    })
  })
}

/**
 * Fetches only the confirmed collaboration service. Without `expectedPin`, the returned fetch can make just an
 * unauthenticated `/hello` probe; construct a new transport with the confirmed pin before sending credentials.
 */
export function serviceTransport(origin: string, expectedPin?: string, proxy = ''): { fetch: typeof fetch; pin(): string } {
  const service = serviceOrigin(origin)
  let seen: string | undefined
  const checkIdentity: typeof checkServerIdentity = (host, certificate) => {
    const identity = checkServerIdentity(host, certificate)
    if (identity) return identity
    try {
      const spki = new X509Certificate(certificate.raw).publicKey.export({ type: 'spki', format: 'der' })
      const pin = `sha256/${createHash('sha256').update(spki).digest('base64')}`
      const required = expectedPin ?? seen
      if (required && required !== pin) return failed('服务证书与已确认指纹不符')
      seen = pin
      return undefined
    } catch {
      return failed('服务证书无效')
    }
  }
  // Node retires sockets with per-request identity checks. Each pool owns exactly one origin, pin and proxy.
  const Pool = proxy ? Agent : DirectAgent
  const agent = new Pool({
    ...(proxy ? { proxyEnv: { HTTPS_PROXY: proxy, NO_PROXY } } : {}),
    checkServerIdentity: checkIdentity,
    maxCachedSessions: 0,
    // A probe must never lend an idle connection to the first authenticated request.
    keepAlive: !!expectedPin,
    maxFreeSockets: 1,
  })
  const guarded: typeof fetch = async (input, init) => {
    const url = requestUrl(input)
    sameOrigin(url, service)
    const headers = requestHeaders(input, init)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const events = method === 'GET' && url.pathname.endsWith('/events')
    const credentials = headers.has('authorization') || headers.has('cookie') || headers.has('proxy-authorization')
    if (!expectedPin && (url.pathname !== '/hello' || credentials)) throw failed('请先确认服务证书')
    if (events && !init?.signal) throw failed('事件流需要取消信号')
    const body = await requestBody(input, init)
    const addresses = await publicAddresses(service.hostname)
    const selected = addresses[0]!
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(new DOMException('The operation timed out.', 'TimeoutError')), REQUEST_TIMEOUT).unref()
    const signal = init?.signal ? AbortSignal.any([timeout.signal, init.signal]) : timeout.signal
    return new Promise<Response>((resolve, reject) => {
      let settled = false
      let abortRequest: () => void = () => undefined
      const finish = (run: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        signal?.removeEventListener('abort', abortRequest)
        run()
      }
      const abort = () =>
        finish(() =>
          reject(
            signal.reason instanceof Error ? requestError(signal.reason) : new DOMException('The operation was aborted.', 'AbortError'),
          ),
        )
      const options: ConnectionOptions = {
        [connectionSignal]: signal,
        method,
        headers: Object.fromEntries(headers),
        agent,
        ...(addresses.length > 1 ? { autoSelectFamily: true } : { family: selected.family }),
        rejectUnauthorized: true,
        // Let Node race the approved addresses before TLS, without replaying an invitation or approval.
        lookup: (_host, options, callback) => (options.all ? callback(null, addresses) : callback(null, selected.address, selected.family)),
      }
      const requestStarted = request(url, options, (response) => {
        void (async () => {
          // Whatever the service answers with, such as an event stream of a status that has none, fails this request only.
          try {
            const status = response.statusCode ?? 0
            const answered = headersOf(response.headers)
            const contentLength = Number(response.headers['content-length'])
            if (events && status >= 200 && status < 300 && /^text\/event-stream(?:;|$)/i.test(answered.get('content-type') ?? '')) {
              clearTimeout(timer)
              response.once('close', () => finish(() => undefined))
              resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers: answered }))
              return
            }
            const bytes = await readJson(response, Number.isSafeInteger(contentLength) && contentLength >= 0 ? contentLength : undefined)
            finish(() => resolve(new Response(status === 204 ? null : Uint8Array.from(bytes), { status, headers: answered })))
          } catch (error) {
            finish(() => reject(error))
          }
        })()
      })
      requestStarted.once('error', (error) => finish(() => reject(requestError(error))))
      abortRequest = () => requestStarted.destroy(signal?.reason instanceof Error ? signal.reason : undefined)
      if (signal?.aborted) {
        abortRequest()
        abort()
        return
      }
      signal?.addEventListener('abort', abortRequest, { once: true })
      signal?.addEventListener('abort', abort, { once: true })
      requestStarted.end(body)
    })
  }
  return {
    fetch: guarded,
    pin() {
      if (!seen) throw failed('尚未读取服务证书')
      return seen
    },
  }
}
