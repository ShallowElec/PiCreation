import { createHash, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { EventEmitter, once } from 'node:events'
import type * as Https from 'node:https'
import { Duplex, Readable } from 'node:stream'
import type { DetailedPeerCertificate } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn(), identity: vi.fn() }))

vi.mock('node:dns/promises', () => ({ lookup: mocked.lookup }))
vi.mock(import('node:https'), async (original) => ({ ...(await original()), request: mocked.request }))
vi.mock('node:tls', () => ({ checkServerIdentity: mocked.identity }))

import { serviceTransport } from './transport'

const certificate = fileURLToPath(new URL('../fixtures/tls/cert.pem', import.meta.url))
const origin = 'https://collab.example.com'

class Reply extends Readable {
  statusCode = 200
  headers: Record<string, string> = { 'content-type': 'application/json' }

  constructor(text = '{}') {
    super()
    this.push(text)
    this.push(null)
  }

  _read(): void {}
}

class PendingReply extends Readable {
  statusCode = 200
  headers = { 'content-type': 'text/event-stream' }

  _read(): void {}
}

class Sent extends EventEmitter {
  readonly end = vi.fn()
  readonly destroy = vi.fn((error?: Error) => this.emit('error', error))
}

let raw = Buffer.alloc(0)
let last: { options: Record<string, unknown>; sent: Sent } | undefined

function pin() {
  return `sha256/${createHash('sha256')
    .update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64')}`
}

function answer(reply?: Reply | PendingReply) {
  mocked.request.mockImplementation((_url: URL, options: Record<string, unknown>, callback: (response: Reply) => void) => {
    const sent = new Sent()
    last = { options, sent }
    queueMicrotask(() => {
      const agent = options.agent as { options?: { checkServerIdentity?: unknown } } | undefined
      const checked = (
        (agent?.options?.checkServerIdentity ?? options.checkServerIdentity) as (
          host: string,
          certificate: { raw: Buffer },
        ) => Error | undefined
      )('collab.example.com', { raw })
      if (checked) sent.emit('error', checked)
      else callback(reply ?? new Reply())
    })
    return sent
  })
}

beforeEach(async () => {
  raw = new X509Certificate(await readFile(certificate)).raw
  last = undefined
  mocked.lookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }])
  mocked.identity.mockReturnValue(undefined)
  answer()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

// Run Node's real connection pool against in-memory HTTP replies without opening a socket.
async function connections(immediate = false) {
  const https = await vi.importActual<typeof Https>('node:https')
  const sockets: Duplex[] = []
  const writes: Duplex[] = []
  vi.spyOn(https.Agent.prototype, 'createConnection').mockImplementation((options) => {
    const socket = Object.assign(
      new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          writes.push(this)
          done()
        },
      }),
      { setKeepAlive: vi.fn(), setTimeout: vi.fn(), ref: vi.fn(), unref: vi.fn() },
    )
    sockets.push(socket)
    if (immediate)
      queueMicrotask(() => {
        const certificate: DetailedPeerCertificate = {
          ...new X509Certificate(raw).toLegacyObject(),
          get issuerCertificate() {
            return certificate
          },
        }
        const error = options.checkServerIdentity?.('collab.example.com', certificate)
        if (error) socket.destroy(error)
        else socket.emit('secureConnect')
      })
    return socket
  })
  mocked.request.mockImplementation((url: URL, options: Https.RequestOptions, callback: () => void) => {
    if (!(options.agent instanceof https.Agent)) throw new Error('Expected a dedicated service agent')
    const req = https.request(url, options, callback)
    req.once('finish', () => req.socket?.push('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}'))
    return req
  })
  return { sockets, writes }
}

describe('serviceTransport', () => {
  it('sends only one anonymous challenge when the initial handshake stalls and retires the probe socket', async () => {
    vi.useFakeTimers()
    const { sockets, writes } = await connections()
    const probe = serviceTransport(origin)
    const result = probe.fetch(new URL('/hello', origin), { method: 'POST', body: '{}' })
    await vi.advanceTimersByTimeAsync(6000)
    expect(sockets).toHaveLength(2)
    expect(writes).toHaveLength(0)
    sockets[1]!.emit('secureConnect')
    await expect(result).resolves.toMatchObject({ status: 200 })
    expect(mocked.request).toHaveBeenCalledOnce()
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.every((socket) => socket === sockets[1])).toBe(true)
    expect(sockets[0]?.destroyed).toBe(true)
    expect(sockets[1]?.writable).toBe(false)
    await expect(probe.fetch(new URL('/rooms', origin), { method: 'POST' })).rejects.toThrow('确认服务证书')
  })

  it('sends no invitation on the probe socket and rejects a different certificate after confirmation', async () => {
    const { sockets, writes } = await connections(true)
    const probe = serviceTransport(origin)
    await probe.fetch(new URL('/hello', origin), { method: 'POST' })
    const accepted = serviceTransport(origin, probe.pin())
    raw = new X509Certificate(await readFile(new URL('../fixtures/tls/renewed-cert.pem', import.meta.url))).raw
    await expect(accepted.fetch(new URL('/rooms/id/join', origin), { method: 'POST' })).rejects.toThrow('指纹不符')
    expect(sockets).toHaveLength(2)
    expect(sockets[0]?.writable).toBe(false)
    expect(writes.every((socket) => socket === sockets[0])).toBe(true)
  })

  it('uses a single connection for the signed handshake, room creation and invitation', async () => {
    const { sockets } = await connections(true)
    const service = serviceTransport(origin, pin())
    for (const path of ['/hello', '/rooms', '/rooms/id/invite']) {
      const response = await service.fetch(new URL(path, origin), { method: 'POST', body: '{}' })
      expect(response.status).toBe(200)
    }
    expect(sockets).toHaveLength(1)
    sockets[0]!.destroy()
  })

  it.each(['stalls', 'resets'])('sends a single room request when the initial TLS handshake %s', async (reason) => {
    vi.useFakeTimers()
    const { sockets, writes } = await connections()
    const result = serviceTransport(origin, pin()).fetch(new URL('/rooms', origin), { method: 'POST', body: '{}' })
    if (reason === 'resets') {
      await vi.advanceTimersByTimeAsync(500)
      sockets[0]!.destroy(Object.assign(new Error('reset before TLS'), { code: 'ECONNRESET' }))
      await vi.advanceTimersByTimeAsync(1)
    } else await vi.advanceTimersByTimeAsync(6000)
    expect(sockets).toHaveLength(2)
    expect(writes).toHaveLength(0)
    sockets[1]!.emit('secureConnect')
    await expect(result).resolves.toMatchObject({ status: 200 })
    expect(mocked.request).toHaveBeenCalledTimes(1)
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.every((socket) => socket === sockets[1])).toBe(true)
    expect(sockets[0]!.destroyed).toBe(true)
    sockets[1]!.destroy()
  })

  it.each(['abort', 'timeout', 'certificate'] as const)('closes both handshakes on %s without sending a room request', async (reason) => {
    vi.useFakeTimers()
    const { sockets, writes } = await connections()
    const controller = new AbortController()
    const attempted = serviceTransport(origin, pin()).fetch(new URL('/rooms', origin), {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    })
    const error = reason === 'abort' ? 'Stopped' : reason === 'timeout' ? '连接协作服务超时' : '协作服务证书无效'
    const rejection = expect(attempted).rejects.toThrow(error)
    await vi.advanceTimersByTimeAsync(6000)
    if (reason === 'abort') controller.abort(new Error('Stopped'))
    else if (reason === 'timeout') await vi.advanceTimersByTimeAsync(39000)
    else sockets[0]!.destroy(Object.assign(new Error('certificate mismatch'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))
    await rejection
    expect(sockets).toHaveLength(2)
    expect(sockets.every((socket) => socket.destroyed)).toBe(true)
    expect(writes).toHaveLength(0)
  })

  it('keeps approved signalling connections scoped to a single service and pin', async () => {
    const client = serviceTransport(origin, pin())
    await client.fetch(new URL('/hello', origin), { method: 'POST', body: '{}' })
    const agent = last?.options.agent
    expect(agent).toMatchObject({ keepAlive: true })
    await client.fetch(new URL('/rooms', origin), { method: 'POST', body: '{}' })
    expect(last?.options.agent).toBe(agent)
    await serviceTransport(origin, pin()).fetch(new URL('/rooms', origin), { method: 'POST', body: '{}' })
    expect(last?.options.agent).not.toBe(agent)
  })

  it('validates the destination and checks the certificate even with an application proxy', async () => {
    const via = serviceTransport(origin, pin(), 'http://127.0.0.1:7890')
    mocked.lookup.mockResolvedValueOnce([{ address: '192.168.0.1', family: 4 }])
    await expect(via.fetch(new URL('/rooms', origin))).rejects.toThrow('本机或内网')
    expect(mocked.request).not.toHaveBeenCalled()
    await via.fetch(new URL('/rooms', origin))
    expect(last?.options.agent).toBeInstanceOf(Object)
    await expect(serviceTransport(origin, 'sha256/wrong', 'http://127.0.0.1:7890').fetch(new URL('/rooms', origin))).rejects.toThrow(
      '指纹不符',
    )
  })

  it('reports a connection timeout without including the underlying address', async () => {
    mocked.request.mockImplementation(() => {
      const sent = new Sent()
      queueMicrotask(() => sent.emit('error', Object.assign(new Error('private endpoint'), { code: 'ETIMEDOUT' })))
      return sent
    })
    await expect(serviceTransport(origin).fetch(new URL('/hello', origin))).rejects.toMatchObject({
      message: '连接协作服务超时',
      code: 'unavailable',
    })
  })

  it('lets the socket fall back between verified public addresses without repeating the signed HTTP request', async () => {
    const addresses = [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '93.184.215.14', family: 4 },
    ]
    mocked.lookup.mockResolvedValue(addresses)
    await serviceTransport(origin, pin()).fetch(new URL('/rooms', origin), { method: 'POST', body: '{}' })
    expect(last!.options).toMatchObject({ autoSelectFamily: true })
    const lookup = last!.options.lookup as (
      host: string,
      options: { all: boolean },
      callback: (error: null, answers: unknown) => void,
    ) => void
    const answer = await new Promise((resolve) => lookup('collab.example.com', { all: true }, (_error, data) => resolve(data)))
    expect(answer).toEqual(addresses)
    expect(mocked.request).toHaveBeenCalledTimes(1)
  })

  it('probes only hello without credentials and exposes the observed SPKI pin', async () => {
    const transport = serviceTransport(origin)
    await expect(transport.fetch(new URL('/hello', origin), { method: 'POST', body: '{}' })).resolves.toMatchObject({ status: 200 })
    expect(transport.pin()).toBe(pin())
    expect(mocked.identity).toHaveBeenCalledWith('collab.example.com', expect.any(Object))
    expect(last!.options.lookup).toEqual(expect.any(Function))
    expect(last!.options).toMatchObject({ agent: { keepAlive: false, maxCachedSessions: 0 }, family: 4 })
    expect(
      await new Promise((resolve) =>
        (
          last!.options.lookup as (host: string, options: unknown, callback: (error: null, address: string, family: number) => void) => void
        )('changed.example.com', {}, (_error, address, family) => resolve({ address, family })),
      ),
    ).toEqual({ address: '93.184.215.14', family: 4 })
    await expect(transport.fetch(new URL('/rooms', origin), { headers: { authorization: 'Bearer never-send' } })).rejects.toThrow(
      '确认服务证书',
    )
    expect(mocked.request).toHaveBeenCalledTimes(1)
  })

  it('refuses IP and private DNS answers before opening a request', async () => {
    expect(() => serviceTransport('https://127.0.0.1')).toThrow('不能使用 IP')
    mocked.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    await expect(serviceTransport(origin, 'sha256/known').fetch(new URL('/rooms', origin))).rejects.toThrow('本机或内网')
    expect(mocked.request).not.toHaveBeenCalled()
  })

  it('requires the confirmed pin before credentials or service requests continue', async () => {
    answer()
    await expect(serviceTransport(origin, 'sha256/not-the-server').fetch(new URL('/rooms', origin))).rejects.toThrow('指纹不符')
    expect(last!.sent.destroy).not.toHaveBeenCalled()
  })

  it('keeps system certificate and hostname checks in front of pinning', async () => {
    mocked.identity.mockReturnValueOnce(new Error('hostname does not match'))
    await expect(serviceTransport(origin).fetch(new URL('/hello', origin))).rejects.toThrow('hostname does not match')
    expect(serviceTransport(origin, 'sha256/known').pin).toThrow('尚未读取')
  })

  it('bounds non-streaming service responses', async () => {
    const reply = new Reply()
    reply.headers['content-length'] = '65537'
    answer(reply)
    await expect(serviceTransport(origin, pin()).fetch(new URL('/rooms', origin))).rejects.toThrow('响应过大')
  })

  it('reports an interrupted room response without waiting for timeout or repeating the write', async () => {
    const reply = new PendingReply()
    reply.headers = { 'content-type': 'application/json' }
    answer(reply)
    const result = serviceTransport(origin, pin()).fetch(new URL('/rooms', origin), { method: 'POST', body: '{}' })
    const rejection = expect(result).rejects.toMatchObject({ code: 'unavailable', message: '协作服务连接中断' })
    await once(reply, 'resume')
    reply.push('{"room":')
    reply.destroy()
    await rejection
    expect(mocked.request).toHaveBeenCalledTimes(1)
  })

  it('attaches its error listener before tearing down a pre-aborted request', async () => {
    const controller = new AbortController()
    controller.abort(new DOMException('Stopped', 'AbortError'))
    await expect(serviceTransport(origin, pin()).fetch(new URL('/rooms', origin), { signal: controller.signal })).rejects.toThrow('Stopped')
    expect(last!.sent.destroy).toHaveBeenCalled()
  })

  it('requires an abort signal for event streams and tears the stream down on abort', async () => {
    const transport = serviceTransport(origin, pin())
    await expect(transport.fetch(new URL('/rooms/x/events', origin))).rejects.toThrow('取消信号')
    const controller = new AbortController()
    answer(new PendingReply())
    const response = await transport.fetch(new URL('/rooms/x/events', origin), { signal: controller.signal })
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    controller.abort(new DOMException('Stopped', 'AbortError'))
    expect(last!.sent.destroy).toHaveBeenCalled()
  })

  it('fails only the request that a service answers with an event stream of a status that has no body', async () => {
    const transport = serviceTransport(origin, pin())
    const reply = new PendingReply()
    reply.statusCode = 204
    answer(reply)
    const events = transport.fetch(new URL('/rooms/x/events', origin), { signal: new AbortController().signal })
    await expect(events).rejects.toThrow('Invalid response status code 204')
  })
})
