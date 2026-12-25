/**
 * Passes a tab's request on to its project's kernel and the answer back, both streamed as they come: an event stream's
 * each event reaches the tab when the kernel writes it, and an upload reaches the kernel, whose own limits apply, as
 * it is sent. The path is passed as it is, under the kernel's base.
 *
 * The kernel trusts the person a request names only with its launch token, so the gateway sends both and lets nothing
 * of the tab's stand in for either: the tab's `Authorization`, `Cookie`, `X-Forwarded-*` and `X-PiCreation-*` headers
 * are dropped, but for `x-picreation-client`, which only names the tab among the person's own. So is a request id of
 * the tab's: the gateway's own goes in its place (`REQUEST_HEADER`, `workerAdmin.ts`). The kernel's `Set-Cookie` is
 * dropped too: the gateway's cookie is the only one a server's page holds.
 */
import { request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { PRINCIPAL_HEADER, REQUEST_HEADER } from '../auth'
import type { DeviceRef, Principal, Scope } from '../shared/auth'
import { because } from '../shared/reason'
import { CLIENT_HEADER } from '../shared/rpc'
import { told } from '../told'

/** Who a request is from, as the kernel reads it from `PRINCIPAL_HEADER` (`principalFor`). */
export interface Person {
  /** Present only on a prompt for the built-in agent. Never a worker request. */
  agentTicket?: string
  device: DeviceRef
  account: { id: string; name: string }
  scopes: Scope[]
  /** Their folder, the only one whose paths they may use. */
  root: string
  /** The folders of the projects shared with them, which they may open and read too. */
  granted?: string[]
  /** The name of the project's owner, when the project is not theirs but shared with them. */
  projectOwner?: string
  /** The desktop app's main process sent it (`Principal.shell`). */
  shell?: true
  /** That the account is the server owner's, said for their browser extension, which holds `sites` alone. */
  serverOwner?: true
}

/**
 * An external agent acting for a person with an agent token of theirs (`agentTokens.ts`), as the kernel reads it from
 * `PRINCIPAL_HEADER`: by the token's id, so what it may spend and the questions it holds are the token's, and with
 * its person's account and folder, as it spends as them and uses their paths alone.
 */
export interface AgentPerson {
  /** Allows gateway actions only for this MCP request. */
  agentTicket?: string
  agent: { id: string; name: string }
  account: { id: string; name: string }
  scopes: Scope[]
  root: string
  limits?: Principal['limits']
  mode?: Principal['mode']
  stoppedAt?: Principal['stoppedAt']
  lastStop?: Principal['lastStop']
  /** When the token stops working, which ends its streams at the kernel too. */
  expiresAt: number | null
}

/** Headers about one connection, which are not passed on (RFC 9110 §7.6.1). */
const HOP = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

/** `headers` without those about one connection, those `Connection` names among them. */
function passed(headers: IncomingMessage['headers'], drop: (name: string) => boolean): OutgoingHttpHeaders {
  const named = String(headers.connection ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
  const out: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers))
    if (value !== undefined && !HOP.includes(name) && !named.includes(name) && !drop(name)) out[name] = value
  return out
}

/** `person` as the header's value: JSON in ASCII alone, as a header carries no other text safely. */
function personHeader(person: Person | AgentPerson): string {
  return JSON.stringify(person).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Sends `req` to the kernel on `port` as `path`, with its launch token `token` as `person` in the request the gateway
 * named `request`, or as no one, as a share link's visitor is, and its answer to `res`. With `body`, `req` goes as a
 * POST of that body in place of its own: an upload put together from its parts (`uploads.ts`).
 */
export function forward(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  port: number,
  as: { token: string; person: Person | AgentPerson; request: string } | null,
  body?: { stream: Readable; length: number },
): void {
  const headers = passed(
    req.headers,
    (name) =>
      name === 'authorization' ||
      name === 'cookie' ||
      name.startsWith('x-forwarded-') ||
      (name.startsWith('x-picreation-') && name !== CLIENT_HEADER),
  )
  if (as) {
    headers.authorization = `Bearer ${as.token}`
    headers[PRINCIPAL_HEADER] = personHeader(as.person)
    headers[REQUEST_HEADER] = as.request
  }
  if (body) headers['content-length'] = String(body.length)
  const upstream = request({ host: '127.0.0.1', port, method: body ? 'POST' : req.method, path, headers })
  upstream.on('response', (answer) => {
    res.writeHead(
      answer.statusCode ?? 502,
      passed(answer.headers, (name) => name === 'set-cookie'),
    )
    // An event stream's headers go at once, so the tab's stream opens before the kernel's first event.
    res.flushHeaders()
    answer.pipe(res)
    // A kernel that went mid-answer leaves it cut short, which the tab sees as such rather than as whole.
    answer.on('error', () => res.destroy())
  })
  upstream.on('error', (error) => {
    if (res.headersSent) return res.destroy()
    const { message, code, detail } = told(because('这个项目没有响应', error), true)
    res
      .writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ error: message, code, detail }))
  })
  // A tab that went stops what it asked for, an event stream above all, which would never end otherwise.
  res.on('close', () => {
    if (res.writableFinished) return
    upstream.destroy()
    // The file of the part being read is let go of, as its upload is removed.
    body?.stream.destroy()
  })
  if (body) {
    // A part that could not be read leaves the kernel's request cut short, which it refuses rather than keeps.
    body.stream.on('error', (error) => upstream.destroy(error))
    body.stream.pipe(upstream)
  } else req.pipe(upstream)
}
