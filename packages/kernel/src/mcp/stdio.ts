/**
 * `picreation-kernel mcp`: the kernel's MCP for clients that only start servers as programs speaking stdio. Each line on
 * stdin, a JSON-RPC message, is posted to `/mcp` with the agent's token from `PICREATION_MCP_TOKEN`, and what the
 * kernel answers, a JSON body or each message of an event stream, goes to stdout as a line. The kernel serving on a data
 * folder writes its address to `<data>/mcp.json` and nothing else, so a client's config names the folder, which holds
 * across restarts on a new port, and the token stays in the environment the client keeps.
 */
import { readFile, rm } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { parseArgs } from 'node:util'
import { PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server'
import { isLoopback } from '../admin'
import { writeAtomic } from '../project'

const MCP_FILE = 'mcp.json'
export const NOT_RUNNING = '找不到正在运行的 PiCreation'
const USAGE = 'picreation-kernel mcp --data <dir> | --url <url>，令牌放在环境变量 PICREATION_MCP_TOKEN 里'

/** Writes where the stdio proxy finds `url`, the kernel's `/mcp`; the function returned removes it again, at a clean exit. */
export async function publishMcp(dataDir: string, url: string): Promise<() => Promise<void>> {
  const path = join(dataDir, MCP_FILE)
  await writeAtomic(path, JSON.stringify({ url }), 0o600)
  return () => rm(path, { force: true })
}

/**
 * The methods whose request repeats a field of its params in the `Mcp-Name` header, which the 2026-07-28 protocol
 * requires so that a proxy can route by it without reading the body; the server refuses such a request without it.
 */
const NAMED_BY: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
}
/** A value a header carries as it is: visible ASCII, inner spaces allowed. */
const PLAIN_HEADER = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/
const SENTINEL = /^=\?base64\?.*\?=$/

/** `value` as the protocol puts it in a header: as it is when it can be, else as Base64 of its UTF-8 in the sentinel. */
const headerValue = (value: string) =>
  PLAIN_HEADER.test(value) && !SENTINEL.test(value) ? value : `=?base64?${Buffer.from(value).toString('base64')}?=`

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    // The kernel answers a line that is no JSON with the protocol's parse error, which is the client's to read.
    return undefined
  }
}

/**
 * The data of each event of the event stream `body`, by the rules of the EventSource standard: lines end in CR, LF or
 * CRLF, `data:` lines of one event join with LF, a blank line ends the event, and an event cut off by the stream's end
 * is dropped. Events without data, such as the stream's first, which only carries the id to resume from, give nothing.
 */
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    // A CR at the end may be the first half of a CRLF, which is one line end and not two.
    const complete = buffer.endsWith('\r') ? buffer.length - 1 : buffer.length
    const lines = buffer.slice(0, complete).split(/\r\n|\r|\n/)
    buffer = lines.pop()! + buffer.slice(complete)
    for (const line of lines) {
      if (line === '') {
        const event = data.join('\n')
        data = []
        if (event !== '') yield event
        continue
      }
      const colon = line.indexOf(':')
      if (colon === 0) continue
      const field = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? '' : line.slice(colon + 1)
      if (field === 'data') data.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }
}

/** How the proxy posts a message to the kernel; `fetch` is one. */
type Post = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }) => Promise<Response>

/**
 * Posts over HTTPS without checking the certificate, which names the machine on its network, never 127.0.0.1: on
 * loopback the address in `mcp.json`, which only this user can read, is what says the kernel is there, as it is over
 * HTTP. The global `fetch` cannot skip the check for one request.
 */
const postUnchecked: Post = (url, { method, headers, body }) =>
  new Promise((resolve, reject) => {
    httpsRequest(url, { method, headers, rejectUnauthorized: false }, (res) => {
      const answered = new Headers()
      for (const [name, values] of Object.entries(res.headersDistinct)) for (const value of values ?? []) answered.append(name, value)
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode ?? 0, headers: answered }))
    })
      .on('error', reject)
      .end(body)
  })

/** How to post to `url`: unchecked over HTTPS to this machine, else with `fetch`. */
function postTo(url: string): Post {
  const { protocol, hostname } = new URL(url)
  const local = hostname === 'localhost' || isLoopback(hostname.replace(/^\[(.*)\]$/, '$1'))
  return protocol === 'https:' && local ? postUnchecked : globalThis.fetch
}

export interface ProxyOptions {
  /** The kernel's `/mcp`. */
  url: string
  /** An agent's token. */
  token: string
  /** The client's messages, one per line. */
  input: Readable
  /** Writes one line to the client. */
  print: (line: string) => void
  /** Writes one line for the person reading the client's log. */
  log: (line: string) => void
  /** How to post a message; by default `fetch`, without checking the certificate of HTTPS on this machine. */
  fetch?: Post
}

/**
 * Forwards the messages on `input` until it ends and every answer is written. Messages go on as they come, without
 * waiting for the answers before them, so a cancellation or a ping reaches the kernel while a long call runs. It rejects
 * when the kernel cannot be reached, since every message after would fail the same way.
 */
export async function proxyStdio({ url, token, input, print, log, fetch = postTo(url) }: ProxyOptions): Promise<void> {
  /**
   * The protocol version to name in the header of a message whose body names none: the one the last request named, or,
   * from a 2025-11-25 client, the one `initialize` agreed on, which the protocol requires on every request after it.
   */
  let version: string | undefined

  function headers(message: unknown): Record<string, string> {
    const sent: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (!isObject(message) || typeof message['method'] !== 'string') {
      if (version) sent['mcp-protocol-version'] = version
      return sent
    }
    const { method, params } = message
    sent['mcp-method'] = method
    const named = Object.hasOwn(NAMED_BY, method) && isObject(params) ? params[NAMED_BY[method]!] : undefined
    if (typeof named === 'string') sent['mcp-name'] = headerValue(named)
    const meta = isObject(params) ? params['_meta'] : undefined
    const claimed = isObject(meta) ? meta[PROTOCOL_VERSION_META_KEY] : undefined
    if (typeof claimed === 'string') version = claimed
    // `initialize` offers a version in its body; naming the one of an earlier exchange would contradict it.
    if (version && method !== 'initialize') sent['mcp-protocol-version'] = version
    return sent
  }

  /** What the kernel answered to `message`, as messages; a refusal outside the protocol becomes an error for its id. */
  async function* replies(message: unknown, response: Response): AsyncGenerator<unknown> {
    const type = response.headers.get('content-type') ?? ''
    if (type.startsWith('text/event-stream') && response.body) {
      for await (const data of events(response.body)) {
        const reply = parsed(data)
        if (reply === undefined) log(`[mcp] 内核发来的消息不是 JSON，已丢弃：${data.slice(0, 200)}`)
        else yield reply
      }
      return
    }
    const text = await response.text()
    const reply = type.startsWith('application/json') ? parsed(text) : undefined
    if (Array.isArray(reply) || (isObject(reply) && reply['jsonrpc'] === '2.0')) {
      yield reply
      return
    }
    const why = isObject(reply) && typeof reply['error'] === 'string' ? reply['error'] : text || response.statusText
    const id = isObject(message) ? message['id'] : undefined
    // A notification or a response has no id to answer, so its refusal can only go to the log.
    if (id === undefined) log(`[mcp] PiCreation 拒绝了一条消息（${response.status}）：${why}`)
    else yield { jsonrpc: '2.0', id, error: { code: -32000, message: `PiCreation 拒绝了请求（${response.status}）：${why}` } }
  }

  async function forward(line: string): Promise<void> {
    const message = parsed(line)
    const response = await fetch(url, { method: 'POST', headers: headers(message), body: line }).catch((error: unknown) => {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
      const why = cause instanceof Error ? cause.message : String(cause)
      // Only a refused connection says nothing listens there; a refused certificate, say, means something else is wrong.
      const refused = cause instanceof Error && (cause as NodeJS.ErrnoException).code === 'ECONNREFUSED'
      throw new Error(`${refused ? `${NOT_RUNNING}：` : ''}${url} 连不上（${why}）`)
    })
    if (response.status === 202) return void (await response.body?.cancel())
    const initialize = isObject(message) && message['method'] === 'initialize'
    for await (const reply of replies(message, response)) {
      print(JSON.stringify(reply))
      const result = initialize && isObject(reply) && reply['id'] === message['id'] ? reply['result'] : undefined
      if (isObject(result) && typeof result['protocolVersion'] === 'string') version = result['protocolVersion']
    }
  }

  const lines = createInterface({ input, crlfDelay: Infinity })
  const pending = new Set<Promise<void>>()
  let failure: { error: unknown } | undefined
  for await (const line of lines) {
    if (line.trim() === '') continue
    const sent = forward(line).catch((error: unknown) => {
      failure ??= { error }
      // Ends the loop at once, not at the client's next line.
      lines.close()
    })
    pending.add(sent)
    void sent.finally(() => pending.delete(sent))
  }
  await Promise.all(pending)
  if (failure) throw failure.error
}

/** The subcommand: finds the kernel by `--url` or by `--data`'s `mcp.json`, and proxies `input` to it. */
export async function mcpCommand(
  args: string[],
  env: Record<string, string | undefined>,
  io: Omit<ProxyOptions, 'url' | 'token'>,
): Promise<void> {
  const { values } = parseArgs({ args, options: { url: { type: 'string' }, data: { type: 'string' } } })
  const token = env['PICREATION_MCP_TOKEN']
  if (!token) throw new Error(`没有 Agent 令牌：${USAGE}`)
  if (!values.url === !values.data) throw new Error(USAGE)
  return proxyStdio({ ...io, url: values.url ?? (await publishedUrl(values.data!)), token })
}

async function publishedUrl(dataDir: string): Promise<string> {
  const text = await readFile(join(dataDir, MCP_FILE), 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`${NOT_RUNNING}：${dataDir} 上没有在运行的内核，请先打开 PiCreation`)
    throw error
  })
  const published = parsed(text)
  if (!isObject(published) || typeof published['url'] !== 'string') throw new Error(`${join(dataDir, MCP_FILE)} 已损坏`)
  return published['url']
}
