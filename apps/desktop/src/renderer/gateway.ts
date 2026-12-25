/**
 * A server's gateway as the page reaches it, beside its project's kernel (`bridge.ts`): the person's devices, a new
 * device asking to join, and the server's disk (`@picreation/kernel/shared/gateway`). They are at the server's root,
 * which the page at `/p/<project>/` reaches as `../../gateway/…`. Only a page on a server (`session().server`) uses it.
 */
import { GATEWAY_CALLS, JOINED_COOKIE, type GatewayChannel, type GatewayEvents, type JoinInfo } from '@picreation/kernel/shared/gateway'
import { CLIENT_HEADER, type ClientCalls } from '@picreation/kernel/shared/rpc'
import { answer, client } from './bridge'
import { stayed } from './modal'
import { jump, placeAt } from './places/places'
import { loadPage } from './reload'
import type { Store } from './store'
import { keep, toast } from './toast'
import { saveToOpen } from './unsaved'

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

/**
 * The fingerprints of the server's certificate when the server made it itself, from its `/hello`, which people compare
 * before they trust it: its key's, as an invite carries it, and the certificate's SHA-256. Null for any other.
 */
export const selfSigned = async (): Promise<{ spki: string; certificate: string } | null> => {
  const hello = (await (await fetch('../../hello')).json()) as { fingerprints?: { spki: string; certificate: string } }
  return hello.fingerprints ?? null
}

/** The server's id of the project this page is of, from its address, `/p/<id>/`. */
export const pageProject = (): string => /\/p\/([0-9a-f]{16})\//.exec(location.pathname)?.[1] ?? ''

let source: EventSource | null = null
const stream = () => (source ??= new EventSource('../../gateway/events'))

/**
 * Listens to the gateway's `channel`; returns a function that stops listening. The one stream opens with the first
 * listener and reconnects by itself, but sends nothing on open: what it told while it was down is lost, so whoever
 * keeps its news reads it again from the gateway when `onGatewayOpen` calls.
 */
export function onGateway<C extends GatewayChannel>(channel: C, listener: (payload: GatewayEvents[C]) => void): () => void {
  const heard = (event: Event) => listener(JSON.parse((event as MessageEvent<string>).data) as GatewayEvents[C])
  stream().addEventListener(channel, heard)
  return () => source?.removeEventListener(channel, heard)
}

/** Calls `listener` each time the gateway's stream opens or reopens; returns a function that stops calling it. */
export function onGatewayOpen(listener: () => void): () => void {
  stream().addEventListener('open', listener)
  return () => source?.removeEventListener('open', listener)
}

/**
 * Keeps in `store` what the gateway tells this page: the server's disk, and the devices asking to join the person's
 * account, each until it is answered on any page of theirs or stops waiting. An agent token made on another device of
 * theirs is said at once, with the way to it, as one they did not make is someone else holding their account. A device
 * that just signed in is told once that it joined, as the gateway marks its first page (`JOINED_COOKIE`). A project
 * shared with them is said at once too, with the way to it.
 */
export function followGateway(store: Store): void {
  const { server } = store.state
  if (server && document.cookie.split(/;\s*/).includes(`${JOINED_COOKIE}=1`)) {
    document.cookie = `${JOINED_COOKIE}=; Path=/; Max-Age=0`
    toast(`已加入「${server.name}」`)
  }
  const without = (id: string) => store.set({ joins: store.state.joins.filter((j) => j.id !== id) })
  const asked = (join: JoinInfo) => {
    store.set({ joins: [...store.state.joins.filter((j) => j.id !== join.id), join] })
    // The gateway forgets a lapsed join only when it next looks, and tells no one; the page stops asking on time.
    setTimeout(() => without(join.id), join.expiresAt - Date.now())
  }
  onGateway('server', (serverDisk) => store.set({ serverDisk }))
  onGateway('join', asked)
  onGateway('joinEnded', without)
  // Kept until closed: someone away from the screen for its ten seconds would never learn of a token they did not make.
  onGateway('agentLetLoose', ({ name, device }) =>
    keep(
      toast(`「${name}」已设为全部放行，来自「${device}」；不是本人设置的请改回`, 10_000, {
        label: '查看',
        run: () => {
          if (!stayed()) jump(store, placeAt('external-agents'))
        },
      }),
    ),
  )
  onGateway('agentTokenMade', ({ name, device, raised }) =>
    keep(
      toast(
        `${raised ? '令牌的权限已改为「全部」' : '新令牌已创建'}：「${name}」，来自「${device}」；不是本人${raised ? '操作' : '创建'}的请撤销`,
        10_000,
        {
          label: '查看',
          // A page that shows something once, such as a token just made, is not left by it.
          run: () => {
            if (!stayed()) jump(store, placeAt('external-agents'))
          },
        },
      ),
    ),
  )
  // A project shared with the person turns up on their project page without a word otherwise; 打开 goes to its page.
  onGateway('projectShared', ({ id, name, owner }) =>
    toast(`${owner} 共享了项目「${name}」`, 10_000, {
      label: '打开',
      run: () => void saveToOpen().then((goes) => goes && loadPage(`../${id}/`)),
    }),
  )
  // Each time the stream (re)opens, take again what it may have told while it was down. A join answered meanwhile
  // stays until it lapses: the gateway has no call that lists the joins still waiting. The lapse timers above do not
  // run while the computer sleeps, which is when the stream drops, so lapsed joins go here too.
  onGatewayOpen(() => {
    store.set({ joins: store.state.joins.filter((j) => j.expiresAt > Date.now()) })
    const before = store.state.serverDisk
    void gateway['server.disk']().then(
      // The disk the stream told meanwhile is newer.
      (serverDisk) => store.state.serverDisk === before && store.set({ serverDisk }),
      (error: unknown) => console.error('[server] could not read the disk:', error),
    )
  })
}
