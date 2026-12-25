/**
 * The gateway's own calls and events for a signed-in device's pages (`shared/gateway.ts`): `POST /gateway/rpc/<name>`
 * with a JSON array of arguments, answered as the kernel answers its calls, and the event stream `GET /gateway/events`,
 * which carries the channels the device's account may hear, and of those about one account only that account's news.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { refusal } from '../auth'
import { body, TooLarge } from '../http'
import { ROLES, type Principal } from '../shared/auth'
import { GATEWAY_CALLS, GATEWAY_EVENTS, type GatewayCall, type GatewayChannel, type GatewayEvents } from '../shared/gateway'
import { KernelError, parseArgs, STATUS, type ArgsOut, type ErrorCode, type ResultOf } from '../shared/rpc'
import { told } from '../told'
import type { Account } from './accounts'
import type { Device } from './devices'

/** The signed-in device a request came from, and its account. */
export interface Caller {
  agent?: never
  device: Device
  account: Account
  /** The desktop app's main process made the request: its device's bearer token, with `SHELL_HEADER`. */
  shell?: true
  /**
   * A page of the gateway's own made the request: its `Origin` is the gateway's, which a browser sets and no other
   * site's page can. So counts what a desktop app's main process asks that has no mark (`Device.shell`).
   */
  page?: true
}

/** Unlike a device, an agent cannot speak for the shell or confirm a pairing. */
export type GatewayCaller = Caller | { account: Account; agent: Principal; device?: never; shell?: never; page?: never }
/** What answers each of the gateway's calls: its checked arguments, then who called. */
export type GatewayHandlers = {
  [K in GatewayCall]: (
    ...args: [...ArgsOut<(typeof GATEWAY_CALLS)[K]>, caller: GatewayCaller]
  ) => Promise<ResultOf<(typeof GATEWAY_CALLS)[K]>> | ResultOf<(typeof GATEWAY_CALLS)[K]>
}

/** A call's arguments are a few short strings. */
const BODY_LIMIT = 64 * 1024
/** As the kernel's streams: a tunnel or proxy that drops idle connections keeps one written to now and then. */
const KEEPALIVE_MS = 25_000

const answer = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value ?? null))
const failed = (res: ServerResponse, code: ErrorCode, error: string, detail?: string) => answer(res, STATUS[code], { error, code, detail })

/** `caller` as the kernel's scope checks take a token's holder: with their role's scopes. */
export const holder = ({ device, account }: Caller): Principal => ({
  id: device.id,
  name: account.name,
  kind: 'person',
  scopes: [...ROLES[account.role]],
  createdAt: device.createdAt,
  expiresAt: null,
})

/** Both the gateway's HTTP route and an agent action go through these checks and these same handlers. */
export function dispatchGateway(call: GatewayCall, sent: unknown, caller: GatewayCaller, handlers: GatewayHandlers): unknown {
  const def = GATEWAY_CALLS[call]
  const why = refusal(caller.agent ? caller.agent : holder(caller), def.scope)
  if (why) throw new KernelError('forbidden', why)
  const args = parseArgs(def, sent) as unknown[]
  const handler = handlers[call] as (...args: unknown[]) => unknown
  return handler(...args, caller)
}
/**
 * Answers the call `name` of `caller`. Its body may be held back for minutes, so once it came `signedOut` looks again: it
 * turns the request away, and says so, when the caller was disabled or their device signed out by then. Nothing ends the
 * call itself at that, as a device that signs itself out is answered.
 */
export async function gatewayCall(
  name: string,
  req: IncomingMessage,
  res: ServerResponse,
  caller: Caller,
  handlers: GatewayHandlers,
  signedOut: () => boolean,
) {
  if (!Object.hasOwn(GATEWAY_CALLS, name)) return failed(res, 'not-found', `no call ${name}`)
  const call = name as GatewayCall
  const why = refusal(holder(caller), GATEWAY_CALLS[call].scope)
  if (why) return failed(res, 'forbidden', why)
  let sent: unknown
  try {
    sent = JSON.parse((await body(req, BODY_LIMIT)).toString('utf8') || '[]')
  } catch (error) {
    if (error instanceof TooLarge || error instanceof SyntaxError) return failed(res, 'invalid', error.message)
    throw error
  }
  if (signedOut()) return
  try {
    answer(res, 200, await dispatchGateway(call, sent, caller, handlers))
  } catch (error) {
    if (!(error instanceof KernelError)) throw error
    const { code, message, detail } = told(error, true, caller.account.role === 'owner')
    failed(res, code, message, detail)
  }
}

/** The open event streams, each a device's, which hear what their account may. */
export class GatewayStreams {
  readonly #streams = new Set<{ res: ServerResponse; caller: Caller }>()

  /** Serves `res` as `caller`'s event stream until either side closes it. */
  open(res: ServerResponse, caller: Caller): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    // A first line, so the page's EventSource opens now rather than at the first event.
    res.write(': connected\n\n')
    const stream = { res, caller }
    this.#streams.add(stream)
    const beat = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
    res.on('close', () => {
      clearInterval(beat)
      this.#streams.delete(stream)
    })
  }

  /** Sends `channel` to each stream that may hear it, with what `payload` makes of its caller; none where it gives undefined. */
  emit<C extends GatewayChannel>(channel: C, payload: (caller: Caller) => GatewayEvents[C] | undefined): void {
    const { scope } = GATEWAY_EVENTS[channel]
    for (const { res, caller } of this.#streams) {
      if (refusal(holder(caller), scope)) continue
      const shown = payload(caller)
      if (shown !== undefined) res.write(`event: ${channel}\ndata: ${JSON.stringify(shown)}\n\n`)
    }
  }
}
