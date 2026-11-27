/**
 * Node's HTTP on one side, the web's `Request` and `Response` on the other: the MCP SDK serves the latter, and these
 * few lines spare the kernel its Node adapter and the framework that comes with it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

/** `req` as a web `Request` whose body streams from it; `signal` ends the exchange early, as a client leaving does. */
export function toFetchRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new Headers()
  for (const [name, values] of Object.entries(req.headersDistinct)) for (const value of values ?? []) headers.append(name, value)
  const method = req.method ?? 'GET'
  const body = method === 'GET' || method === 'HEAD' ? null : (Readable.toWeb(req) as ReadableStream<Uint8Array>)
  // A streamed body needs `duplex`, which the DOM's types, read where a page's code includes this file, do not name.
  const init: RequestInit & { duplex: 'half' } = { method, headers, body, duplex: 'half', signal }
  // The address is only for the handler's reading: the gate has checked the Host it came with already.
  return new Request(new URL(req.url ?? '/', 'http://127.0.0.1'), init)
}

/** Writes `response` to `res` as it comes, so a stream of events reaches the client event by event. */
export async function sendFetchResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers))
  if (!response.body) return void res.end()
  // A client that leaves, or a token revoked meanwhile, destroys the response; that is how the exchange ends, not a failure.
  await pipeline(Readable.fromWeb(response.body as NodeReadableStream), res).catch((error: unknown) => {
    if (!res.destroyed) throw error
  })
}
