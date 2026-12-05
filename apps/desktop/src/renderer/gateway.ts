/**
 * A server's gateway as the page reaches it, beside its project's kernel (`bridge.ts`): the person's devices, a new
 * device asking to join, and the server's disk (`@picreation/kernel/shared/gateway`). They are at the server's root,
 * which the page at `/p/<project>/` reaches as `../../gateway/…`. Only a page on a server (`session().server`) uses it.
 */
import { GATEWAY_CALLS, type GatewayChannel, type GatewayEvents, type JoinInfo } from '@picreation/kernel/shared/gateway'
import { CLIENT_HEADER, type ClientCalls } from '@picreation/kernel/shared/rpc'
import { answer, client } from './bridge'
import type { Store } from './store'

export const gateway = Object.fromEntries(
  Object.keys(GATEWAY_CALLS).map((name) => [
    name,
    async (...args: unknown[]) =>
      answer(
        await fetch(`../../gateway/rpc/${name}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CLIENT_HEADER]: client },
          body: JSON.stringify(args),
        }),
      ),
  ]),
) as ClientCalls<typeof GATEWAY_CALLS>

let source: EventSource | null = null

/**
 * Listens to the gateway's `channel`; returns a function that stops listening. The one stream opens with the first
 * listener. It reconnects by itself: what it carries is news the page can do without for a moment, and the kernel's
 * own stream already tells the person when the server is out of reach.
 */
export function onGateway<C extends GatewayChannel>(channel: C, listener: (payload: GatewayEvents[C]) => void): () => void {
  source ??= new EventSource('../../gateway/events')
  const heard = (event: Event) => listener(JSON.parse((event as MessageEvent<string>).data) as GatewayEvents[C])
  source.addEventListener(channel, heard)
  return () => source?.removeEventListener(channel, heard)
}

/**
 * Keeps in `store` what the gateway tells this page: the server's disk, and the devices asking to join the person's
 * account, each until it is answered on any page of theirs or stops waiting.
 */
export function followGateway(store: Store): void {
  const without = (id: string) => store.set({ joins: store.state.joins.filter((j) => j.id !== id) })
  const asked = (join: JoinInfo) => {
    store.set({ joins: [...store.state.joins.filter((j) => j.id !== join.id), join] })
    // The gateway forgets a lapsed join only when it next looks, and tells no one; the page stops asking on time.
    setTimeout(() => without(join.id), join.expiresAt - Date.now())
  }
  onGateway('server', (serverDisk) => store.set({ serverDisk }))
  onGateway('join', asked)
  onGateway('joinEnded', without)
  const before = store.state.serverDisk
  void gateway['server.disk']().then(
    // The disk the stream told meanwhile is newer.
    (serverDisk) => store.state.serverDisk === before && store.set({ serverDisk }),
    (error: unknown) => console.error('[server] could not read the disk:', error),
  )
}
