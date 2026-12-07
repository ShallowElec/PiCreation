import { createHash, type X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OWNER_INVITE, startGateway, type Gateway, type GatewayOptions } from './serve'
import type { GatewayTls } from './tls'

const KERNEL = fileURLToPath(new URL('../../test/fake-kernel.mjs', import.meta.url))
const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/tls/${name}`, import.meta.url))
const DAY = 86_400_000
const PUBLIC = 'https://picreation.example'

let root = ''
let printed: string[] = []
const running: Gateway[] = []
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-gateway-tls-'))
  printed = []
})
afterEach(async () => {
  for (const gateway of running.splice(0)) await gateway.close()
  await rm(root, { recursive: true, force: true })
})

async function start(options: Partial<GatewayOptions> = {}): Promise<Gateway> {
  const gateway = await startGateway({
    root,
    host: '127.0.0.1',
    port: 0,
    name: '测试服务器',
    ownerName: '阿明',
    newOwnerInvite: false,
    kernel: KERNEL,
    maxProjects: 8,
    idleProjectMinutes: 15,
    print: (line) => printed.push(line),
    log: () => undefined,
    ...options,
  })
  running.push(gateway)
  return gateway
}

async function stop(gateway: Gateway): Promise<void> {
  running.splice(running.indexOf(gateway), 1)
  await gateway.close()
}

/** A request over HTTP or HTTPS, taking the gateway's own certificate, whichever it is, as a person who accepted it would. */
function send(
  url: string,
  { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  const request = url.startsWith('https:') ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, rejectUnauthorized: false, agent: false }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }))
    })
    req.on('error', reject).end(body)
  })
}

/** The certificate the gateway at `url` serves. */
function served(url: string): Promise<X509Certificate> {
  const { hostname, port } = new URL(url)
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(port), rejectUnauthorized: false }, () => {
      resolve(socket.getPeerX509Certificate()!)
      socket.end()
    }).on('error', reject)
  })
}

const hello = async (url: string) =>
  JSON.parse((await send(new URL('hello', url).href)).text) as { fingerprints?: { spki: string; certificate: string } }

describe("the gateway's TLS", () => {
  it('shows the fingerprint of the key it serves on /hello, the console and the owner’s invite', async () => {
    const { url } = await start({ tls: { mode: 'self-signed' } })
    const key = (await served(url)).publicKey.export({ type: 'spki', format: 'der' })
    const spki = createHash('sha256').update(key).digest('hex').toUpperCase()
    const { fingerprints } = await hello(url)
    expect(spki.startsWith(fingerprints!.spki.replaceAll('-', ''))).toBe(true)
    expect(fingerprints!.spki).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){7}$/)
    expect(printed.join('\n')).toContain(fingerprints!.spki)
    expect(await readFile(join(root, OWNER_INVITE), 'utf8')).toContain(fingerprints!.spki)
  })

  it('makes a new certificate on the same key when the old one is within 30 days of lapsing', async () => {
    const before = await start({ tls: { mode: 'self-signed' } })
    const first = await hello(before.url)
    await stop(before)
    const after = await start({ tls: { mode: 'self-signed' }, now: () => Date.now() + 800 * DAY })
    const renewed = await hello(after.url)
    expect(renewed.fingerprints!.certificate).not.toBe(first.fingerprints!.certificate)
    expect((await served(after.url)).fingerprint256).toBe(renewed.fingerprints!.certificate)
    expect(renewed.fingerprints!.spki).toBe(first.fingerprints!.spki)
  })

  it('refuses to start without openssl, saying how to install it', async () => {
    const run = () => Promise.reject(Object.assign(new Error('spawn openssl ENOENT'), { code: 'ENOENT' }))
    await expect(start({ tls: { mode: 'self-signed' }, run })).rejects.toThrow(/apt install openssl/)
  })

  it('refuses --tls none on an address other machines reach', async () => {
    await expect(start({ host: '0.0.0.0', tls: { mode: 'none' } })).rejects.toThrow(/--tls none/)
  })

  it.each<[string, string[], (i: number) => string, boolean]>([
    ['a peer that is no trusted proxy', ['10.0.0.1'], (i) => `198.51.100.${i}`, true],
    ['a trusted proxy, for a sender each time', ['127.0.0.1'], (i) => `198.51.100.${i}`, false],
    ['a trusted proxy, for one sender who writes other addresses first', ['127.0.0.1'], (i) => `198.51.100.${i}, 203.0.113.9`, true],
    ['trusted proxies one behind another', ['127.0.0.0/8', '10.0.0.0/8'], (i) => `198.51.100.${i}, 10.0.0.2`, false],
  ])('counts tries by the address X-Forwarded-For gives through %s', async (_, trustProxy, forwarded, limited) => {
    const { url } = await start({ tls: { mode: 'platform', publicUrl: PUBLIC, trustProxy } })
    const statuses: number[] = []
    for (let i = 1; i <= 11; i++) {
      const answer = await send(new URL(`i/${'0'.repeat(32)}`, url).href, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-picreation-client': 'test', 'x-forwarded-for': forwarded(i) },
        body: JSON.stringify({ code: '123456' }),
      })
      statuses.push(answer.status)
    }
    expect(statuses.at(-1)).toBe(limited ? 429 : 404)
  })

  it.each<[GatewayTls, string]>([
    [{ mode: 'none' }, 'picreation'],
    [{ mode: 'self-signed' }, '__Host-picreation'],
    [{ mode: 'own', cert: fixture('cert.pem'), key: fixture('key.pem') }, '__Host-picreation'],
    [{ mode: 'platform', publicUrl: PUBLIC, trustProxy: ['127.0.0.1'] }, '__Host-picreation'],
  ])('signs a browser in with the cookie of its mode, %o: %s', async (tls, name) => {
    const { url } = await start({ tls })
    const invite = await readFile(join(root, OWNER_INVITE), 'utf8')
    const link = new URL(/链接\s+(\S+)/.exec(invite)![1]!)
    const code = /邀请码\s+(\d{6})/.exec(invite)![1]!
    const answer = await send(new URL(link.pathname, url).href, {
      method: 'POST',
      // The origin the browser sends: the address the person opened the invite at.
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', origin: link.origin },
      body: new URLSearchParams([...[...code].map((digit) => ['code', digit]), ['name', '书房的电脑']]).toString(),
    })
    const cookie = answer.headers['set-cookie']![0]!
    expect(cookie.startsWith(`${name}=pd_`)).toBe(true)
    expect(cookie.includes('; Secure;')).toBe(name !== 'picreation')
    const home = await send(url, { headers: { cookie: cookie.split(';')[0]!, accept: 'text/html' } })
    expect(home.status).toBe(302)
  })
})
