import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import cert from '../fixtures/tls/cert.pem?raw'
import key from '../fixtures/tls/key.pem?raw'
import { ToolRegistry } from '../tools/registry'
import { mcpCommand, NOT_RUNNING, proxyStdio, publishMcp } from './stdio'
import { agent, testServer } from './testing'

const URL = 'http://127.0.0.1:4100/mcp'
const TOKEN = 'agent-token'

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-mcp-stdio-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

type Fetch = typeof globalThis.fetch
interface Posted {
  headers: Headers
  body: string
}

/** A proxy over `fetch`, fed `lines` and then the end of its input; what it wrote, posted and logged. */
async function run(fetch: (posted: Posted) => Response | Promise<Response>, lines: unknown[]) {
  const input = new PassThrough()
  const printed: unknown[] = []
  const posted: Posted[] = []
  const logged: string[] = []
  const done = proxyStdio({
    url: URL,
    token: TOKEN,
    input,
    print: (line) => printed.push(JSON.parse(line)),
    log: (line) => logged.push(line),
    fetch: async (_, init) => {
      const sent = { headers: new Headers(init?.headers), body: String(init?.body) }
      posted.push(sent)
      return fetch(sent)
    },
  })
  for (const line of lines) input.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`)
  input.end()
  await done
  return { printed, posted, logged }
}

const request = (id: number, method: string, params: object = {}) => ({ jsonrpc: '2.0', id, method, params })
/** What Node's `fetch` rejects with when the connection fails with `code`. */
const failed = (code: string, message: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) })
const sse = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } })

describe('picreation-kernel mcp', () => {
  it('gives a 2026-07-28 tool call the kernel answer, its headers being what the protocol requires', async () => {
    const registry = new ToolRegistry()
    registry.register({
      name: 'look',
      title: '看',
      description: 'Looks.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: () => Promise.reject(new Error('the dispatcher answers')),
    })
    const mcp = testServer({
      registry,
      dispatcher: { call: () => Promise.resolve({ text: 'seen' }), taskTurn: () => 'turn', turnedAway: () => undefined },
    })
    const call = request(7, 'tools/call', {
      name: 'look',
      arguments: {},
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    })
    const { printed, posted } = await run(
      ({ headers, body }) => mcp.fetch(new Request(URL, { method: 'POST', headers, body }), agent(['view'])),
      [call],
    )
    expect(posted[0]?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(printed).toEqual([
      expect.objectContaining({ id: 7, result: expect.objectContaining({ content: [{ type: 'text', text: 'seen' }] }) }),
    ])
  })

  it('writes each message of an event stream as a line of its own', async () => {
    const progress = { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 1, progress: 1 } }
    const answer = { jsonrpc: '2.0', id: 1, result: { text: 'two\nlines' } }
    // The stream's first event only carries an id; one message comes split over two data lines, with CRLF line ends.
    const stream = `id: 0\ndata: \n\n: still there\n\ndata: ${JSON.stringify(progress)}\n\ndata: {"jsonrpc":"2.0","id":1,\r\ndata: "result":{"text":"two\\nlines"}}\r\n\r\n`
    const { printed, logged } = await run(() => sse(stream), [request(1, 'tools/call', { name: 'look' })])
    expect([printed, logged]).toEqual([[progress, answer], []])
  })

  it('writes nothing for a message the kernel takes with 202', async () => {
    const { printed, posted } = await run(
      () => new Response(null, { status: 202 }),
      [{ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }],
    )
    expect([printed, posted.length]).toEqual([[], 1])
  })

  it('answers a request the kernel refuses outside the protocol with an error for its id', async () => {
    const refusal = () => Response.json({ error: 'MCP 需要 Agent 令牌', code: 'forbidden' }, { status: 401 })
    const { printed } = await run(refusal, [request(3, 'tools/list')])
    expect(printed).toEqual([{ jsonrpc: '2.0', id: 3, error: { code: -32000, message: expect.stringContaining('MCP 需要 Agent 令牌') } }])
  })

  it('posts a message while the answer to an earlier one is still coming', async () => {
    let cancelled!: () => void
    const cancelPosted = new Promise<void>((resolve) => (cancelled = resolve))
    const order: string[] = []
    // Were messages sent one after the other, the call would wait for a cancellation that is never posted.
    const { printed } = await run(
      async ({ body }) => {
        if (body.includes('notifications/cancelled')) {
          order.push('cancel posted')
          cancelled()
          return new Response(null, { status: 202 })
        }
        await cancelPosted
        order.push('call answered')
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32800, message: 'cancelled' } })
      },
      [request(1, 'tools/call', { name: 'look' }), { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }],
    )
    expect([order, printed]).toEqual([['cancel posted', 'call answered'], [expect.objectContaining({ id: 1 })]])
  })

  it('reaches a kernel on this machine that serves HTTPS with a certificate for another name', async () => {
    const answer = { jsonrpc: '2.0', id: 1, result: {} }
    const kernel = createServer({ cert, key }, (_, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\n\n`)
    })
    await new Promise<void>((resolve) => kernel.listen(0, '127.0.0.1', resolve))
    try {
      const input = new PassThrough()
      input.end(`${JSON.stringify(request(1, 'ping'))}\n`)
      const printed: unknown[] = []
      const url = `https://127.0.0.1:${(kernel.address() as AddressInfo).port}/mcp`
      await mcpCommand(
        ['--url', url],
        { PICREATION_MCP_TOKEN: TOKEN },
        { input, print: (line) => printed.push(JSON.parse(line)), log: () => undefined },
      )
      expect(printed).toEqual([answer])
    } finally {
      await new Promise((resolve) => kernel.close(resolve))
    }
  })

  it('names the version initialize agreed on in every later 2025-11-25 request', async () => {
    const input = new PassThrough()
    const versions: (string | null)[] = []
    const printed: string[] = []
    const answered = () => new Promise<void>((resolve) => input.once('answered', resolve))
    const done = proxyStdio({
      url: URL,
      token: TOKEN,
      input,
      print: (line) => {
        printed.push(line)
        input.emit('answered')
      },
      log: () => undefined,
      fetch: (_, init) => {
        versions.push(new Headers(init?.headers).get('mcp-protocol-version'))
        return Promise.resolve(Response.json({ jsonrpc: '2.0', id: printed.length + 1, result: { protocolVersion: '2025-11-25' } }))
      },
    })
    input.write(`${JSON.stringify(request(1, 'initialize', { protocolVersion: '2025-11-25' }))}\n`)
    await answered()
    input.end(`${JSON.stringify(request(2, 'tools/list'))}\n`)
    await done
    expect(versions).toEqual([null, '2025-11-25'])
  })

  it.each<[string, (data: string) => string[], Fetch]>([
    ['no kernel publishes its address', (data) => ['--data', data], () => Promise.reject(new Error('no request is made'))],
    [
      'the published kernel does not answer',
      () => ['--url', URL],
      () => Promise.reject(failed('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:4100')),
    ],
  ])('fails saying PiCreation is not running when %s', async (_, args, fetch) => {
    const input = new PassThrough()
    input.end(`${JSON.stringify(request(1, 'tools/list'))}\n`)
    const proxied = mcpCommand(args(dir), { PICREATION_MCP_TOKEN: TOKEN }, { input, print: () => undefined, log: () => undefined, fetch })
    await expect(proxied).rejects.toThrow(NOT_RUNNING)
  })

  it('fails with the reason, not saying PiCreation is not running, when a kernel answers but the connection is refused', async () => {
    const input = new PassThrough()
    input.end(`${JSON.stringify(request(1, 'tools/list'))}\n`)
    const fetch = () => Promise.reject(failed('ERR_TLS_CERT_ALTNAME_INVALID', "Hostname/IP does not match certificate's altnames"))
    const proxied = proxyStdio({
      url: 'https://kernel.example.ts.net/mcp',
      token: TOKEN,
      input,
      print: () => undefined,
      log: () => undefined,
      fetch,
    })
    await expect(proxied).rejects.toThrow(/^(?!.*找不到).*altnames/)
  })

  it('finds the kernel by the address it publishes without its token, readable by this user only and gone at close', async () => {
    const unpublish = await publishMcp(dir, URL)
    const file = join(dir, 'mcp.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ url: URL })
    expect(process.platform === 'win32' || ((await stat(file)).mode & 0o777) === 0o600).toBe(true)

    const input = new PassThrough()
    input.end(`${JSON.stringify(request(1, 'ping'))}\n`)
    const reached: string[] = []
    const fetch: Fetch = (url) => {
      reached.push(String(url))
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: {} }))
    }
    await mcpCommand(['--data', dir], { PICREATION_MCP_TOKEN: TOKEN }, { input, print: () => undefined, log: () => undefined, fetch })
    expect(reached).toEqual([URL])

    await unpublish()
    await expect(stat(file)).rejects.toThrow('ENOENT')
  })
})
