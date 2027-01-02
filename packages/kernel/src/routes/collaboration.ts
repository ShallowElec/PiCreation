import { accountOf } from '../auth'
import type { Clients } from '../clients'
import { CollaborationClient, verifyCode } from '../collaboration/client'
import { directConnect, easyTierStatus } from '../collaboration/easyTier'
import { EasyTierKeys } from '../collaboration/easyTierKeys'
import { Room } from '../collaboration/room'
import { collaborationVault, projectKey } from '../collaboration/storage'
import { savedDrafts } from '../collaboration/sync'
import { checkService, fingerprint, inspect, inviteLink, pinned, stun, type Review } from '../collaboration/trust'
import type { KernelParts } from '../parts'
import { EASY_TIER_PLUGIN } from '../plugins'
import { within } from '../processes'
import type { Keychain, Vault } from '../secrets'
import type { Session } from '../session'
import type { ComponentInfo } from '../shared/api'
import type { PeerRoom, PeerSettings, collaborationCalls } from '../shared/calls/collaboration'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'

/**
 * How long a closing kernel waits for the service to end its rooms. One that does not answer is given up on after 45 s,
 * by when the kernel must have stopped (`stopping.ts`). A room it was not told of expires there.
 */
const CLOSE_MS = 5_000

/** A single local controller. Only the desktop holding the device identity may start or sign for its link. */
export function collaborationRoutes(
  parts: Pick<KernelParts, 'current' | 'dataDir' | 'proxy' | 'views' | 'components' | 'plugins'>,
  clients: Clients,
  keychain?: Keychain,
) {
  const { current, dataDir, proxy, views } = parts
  let opened: Promise<Vault> | undefined
  const active = new Map<string, { room: Room; owner?: Session }>()
  let review: Review | undefined
  let changing = false
  let closed = false
  function local(ctx: CallContext) {
    return !closed && keychain && !ctx.remote && (!ctx.principal || ctx.principal.kind === 'owner' || ctx.agent !== undefined)
  }
  function storage(ctx: CallContext) {
    if (!keychain || !local(ctx)) throw new KernelError('forbidden', '仅限本机所有者使用协作')
    return (opened ??= collaborationVault(dataDir, keychain).catch((error: unknown) => {
      opened = undefined
      throw error
    }))
  }
  async function enabled(ctx: CallContext) {
    const vault = await storage(ctx)
    if (vault.read().preferences?.enabled !== 'yes') throw new KernelError('unavailable', '请先开启协作')
    return vault
  }
  async function settings(ctx: CallContext): Promise<PeerSettings> {
    if (!local(ctx)) return { available: false, enabled: false }
    const vault = await storage(ctx)
    if (vault.read().preferences?.enabled !== 'yes') return { available: true, enabled: false }
    const api = new CollaborationClient({ vault })
    const { publicKey: deviceKey } = await api.identity()
    const serviceId = vault.read().preferences?.serviceId
    const base = { available: true, enabled: true, deviceKey, easyTier: easyTierStatus(parts, vault) }
    if (!serviceId) return base
    const service = api.service(serviceId)
    return {
      ...base,
      origin: service.origin,
      fingerprint: fingerprint(service.publicKey),
      ...(service.creatorExpired && { creatorExpired: true }),
    }
  }
  function controller(ctx: CallContext, room: string) {
    const found = active.get(room)
    if (!local(ctx) || !found || found.room.caller !== ctx.client) throw new KernelError('forbidden', '协作已结束')
    if (found.owner && current() !== found.owner) found.room.pause('项目已切换')
    return found.room
  }
  function checked(ctx: CallContext, id: string) {
    if (!review || review.public.id !== id || Date.now() >= review.expires || review.client !== ctx.client)
      throw new KernelError('conflict', '请重新核对服务身份')
    return review
  }
  async function joining<T>(ctx: CallContext, work: () => Promise<T>) {
    if (changing) throw new KernelError('conflict', '正在连接')
    changing = true
    try {
      if (active.size) throw new KernelError('conflict', '请先结束协作')
      const result = await work()
      // A reload can close the last stream while an invitation is still being exchanged.
      if (ctx.client && !clients.present(ctx.client)) {
        await leaveByClient(ctx.client)
        throw new KernelError('conflict', '协作已结束')
      }
      return result
    } finally {
      changing = false
    }
  }
  async function hosting<T>(ctx: CallContext, work: (owner: Session) => Promise<T>) {
    if (changing) throw new KernelError('conflict', '正在连接')
    changing = true
    try {
      const owner = current()
      for (const { room, owner: project } of active.values()) {
        if (!room.state.owner || room.caller !== ctx.client) throw new KernelError('conflict', '请先结束协作')
        if (project !== owner) {
          room.pause('项目已切换')
          throw new KernelError('conflict', '项目已切换，请先结束协作')
        }
      }
      const result = await work(owner)
      if (ctx.client && !clients.present(ctx.client)) {
        await leaveByClient(ctx.client)
        throw new KernelError('conflict', '协作已结束')
      }
      return result
    } finally {
      changing = false
    }
  }
  async function leave(roomId: string) {
    const found = active.get(roomId)
    if (!found) return
    active.delete(roomId)
    await found.room.leave()
  }
  async function leaveByClient(client?: string) {
    // Revoke every local lease before a slow service can hold up any other room.
    const rooms: Room[] = []
    for (const [id, { room }] of active) {
      if (client !== undefined && room.caller !== client) continue
      active.delete(id)
      room.pause()
      rooms.push(room)
    }
    // Room cleanup writes shared vault state; keep independent rooms ordered.
    const errors: unknown[] = []
    for (const room of rooms) {
      try {
        await room.leave()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, '结束协作失败')
  }
  function componentsChanged(list: ComponentInfo[]) {
    if (!active.size) return
    const path = list.find((c) => c.owner === EASY_TIER_PLUGIN && c.id === 'easytier-core')?.path
    for (const { room } of active.values()) room.componentChanged(path)
  }
  async function leavePaused(ctx: CallContext) {
    for (const { room } of active.values())
      if (room.caller !== ctx.client || room.state.phase !== 'paused') throw new KernelError('conflict', '请先结束协作')
    for (const room of [...active.keys()]) await leave(room)
  }
  const handlers: Handlers<typeof collaborationCalls> = {
    peerSettings: settings,
    async peerSavedDrafts(ctx) {
      // The desktop keychain belongs to its launch owner, not to an agent or a signed-in server account.
      if (ctx.agent || ctx.principal?.acting || ctx.principal?.account !== undefined)
        throw new KernelError('forbidden', '仅限本机所有者查看协作草稿')
      return savedDrafts(await storage(ctx))
    },
    async peerEnable(on, ctx) {
      const vault = await storage(ctx)
      return joining(ctx, async () => {
        review = undefined
        await vault.change((all) => ({ ...all, preferences: { ...all.preferences, enabled: on ? 'yes' : 'no' } }))
        return settings(ctx)
      })
    },
    async peerEasyTier(on, ctx) {
      const vault = await enabled(ctx)
      return joining(ctx, async () => {
        const status = easyTierStatus(parts, vault)
        if (on && (!status || status === 'missing')) throw new KernelError('unavailable', '请先安装并启用 EasyTier 直连插件及组件')
        await vault.change((all) => ({ ...all, preferences: { ...all.preferences, easyTier: on ? 'yes' : 'no' } }))
        return settings(ctx)
      })
    },
    async peerInspect(kind, text, ctx) {
      await enabled(ctx)
      if (changing) throw new KernelError('conflict', '正在连接')
      review = undefined
      review = inspect(kind, text, ctx.client)
      return { ...review.public }
    },
    async peerCheck(id, ctx) {
      await enabled(ctx)
      const selected = checked(ctx, id)
      if (selected.checking) throw new KernelError('conflict', '正在连接')
      delete selected.public.tls
      selected.checking = true
      try {
        const result = await checkService(selected, proxy())
        checked(ctx, id).public = result
        return { ...result }
      } finally {
        selected.checking = false
      }
    },
    async peerAccept(id, ctx) {
      const vault = await enabled(ctx)
      return joining(ctx, async () => {
        const choice = checked(ctx, id)
        const {
          value,
          public: { tls },
        } = choice
        if (choice.checking) throw new KernelError('conflict', '正在连接')
        if (!tls) throw new KernelError('refused', '请先核对服务身份')
        review = undefined
        const api = pinned(vault, value.origin, tls, proxy())
        const { serviceId, origin } = value
        const { publicKey: self } = await api.identity()
        if ('credential' in value) {
          await api.acceptService(value)
          await vault.change((all) => ({ ...all, preferences: { ...all.preferences, origin, serviceId, tls } }))
          return null
        }
        const { ownerKey: peer, room } = value
        if (peer === self) throw new KernelError('refused', '不能加入自己的协作')
        const trusted = vault.read().preferences
        if (trusted?.serviceId === serviceId && (trusted.tls !== tls || trusted.origin !== origin))
          throw new KernelError('refused', '协作服务身份已更改')
        const direct = directConnect(parts, vault)
        const keys = direct && new EasyTierKeys(api, serviceId, room, self, peer)
        const { request, verifyCode: code } = await api.joinInvite(value, keys?.offer())
        if (code !== verifyCode(room, peer, self) || api.session(serviceId, room).peerKey !== peer)
          throw new KernelError('refused', '设备核对失败')
        const state: PeerRoom = { room, request, code, owner: false, permission: 'view', phase: 'checking', ...(await stun(value.turnUri)) }
        if (closed) throw new KernelError('unavailable', '协作已结束')
        const target = current()
        active.set(room, {
          room: new Room({
            state,
            service: serviceId,
            caller: ctx.client,
            self,
            peer,
            api,
            vault,
            direct,
            keys,
            member: () => {
              if (current() !== target) throw new Error('项目已切换')
              return target
            },
          }),
        })
        if (direct) componentsChanged(parts.components.list())
        return { ...state }
      })
    },
    async peerForget(ctx) {
      const vault = await enabled(ctx)
      if (changing) throw new KernelError('conflict', '正在连接')
      changing = true
      try {
        await leavePaused(ctx)
        review = undefined
        const serviceId = vault.read().preferences?.serviceId
        if (serviceId) await new CollaborationClient({ vault }).removeService(serviceId)
        await vault.change((all) => ({ ...all, preferences: { enabled: 'yes' } }))
      } finally {
        changing = false
      }
    },
    async peerHost(permission, ctx) {
      const vault = await enabled(ctx)
      return hosting(ctx, async (target) => {
        const { origin, tls, serviceId } = vault.read().preferences ?? {}
        if (!origin || !tls || !serviceId) throw new KernelError('refused', '请先添加协作服务')
        const project = await projectKey(vault, target.project.dir)
        const api = pinned(vault, origin, tls, proxy())
        const service = api.creator(serviceId)
        const { publicKey: self } = await api.identity()
        await api.hello(serviceId)
        const direct = directConnect(parts, vault)
        const { room } = await api.createRoom(serviceId, !!direct)
        try {
          const invite = inviteLink(service, room, self, await api.invite(serviceId, room))
          const guard = () => {
            if (closed || current() !== target) throw new KernelError('conflict', '项目已切换')
            return target
          }
          const state: PeerRoom = { room, invite, owner: true, permission, phase: 'waiting', ...(await stun(service.turnUri)) }
          guard()
          active.set(room, {
            room: new Room({
              state,
              service: serviceId,
              caller: ctx.client,
              self,
              direct,
              owner: { project, current: guard, opened: () => views.active(accountOf(ctx.principal))?.view.film ?? { cuts: {} } },
              api,
              vault,
            }),
            owner: target,
          })
          if (direct) componentsChanged(parts.components.list())
          return { ...state }
        } catch (error) {
          await api.close(serviceId, room)
          throw error
        }
      })
    },
    peerApprove(room, request, ctx) {
      const link = controller(ctx, room)
      return link.work(() => link.approve(request))
    },
    peerPoll(room, ctx) {
      const link = controller(ctx, room)
      return link.work(() => link.poll())
    },
    peerMedia(room, asset, ctx) {
      const link = controller(ctx, room)
      return link.work(() => link.sync().requestMedia(asset))
    },
    peerSignal(room, signal, ctx) {
      return controller(ctx, room).channel().send(signal)
    },
    peerRelay(room, ctx) {
      return controller(ctx, room).channel().relay()
    },
    peerReady(room, generation, transport, cert, ctx) {
      return controller(ctx, room).ready(generation, transport, cert)
    },
    peerReceive(room, text, ctx) {
      const link = controller(ctx, room)
      return link.work(async () => {
        if (link.state.easyTier === 'connected') throw new KernelError('forbidden', '协作已通过 EasyTier 直连')
        try {
          await link.sync().receive(text)
        } catch (error) {
          link.pause('同步失败')
          throw error
        }
      })
    },
    peerDraft(room, key, value, ctx) {
      const link = controller(ctx, room)
      return link.work(() => link.saveDraft(key, value))
    },
    peerSubmit(room, overwrite, rev, ctx) {
      const link = controller(ctx, room)
      return link.work(() => link.sync().submit(overwrite, rev))
    },
    peerDiscard(room, ctx) {
      const link = controller(ctx, room)
      return link.work(() => link.sync().discard())
    },
    peerPause(room, ctx) {
      controller(ctx, room).pause()
    },
    peerLeave(room, ctx) {
      // The local lease is removed before the service acknowledges a close.
      if (local(ctx) && !active.has(room)) return Promise.resolve()
      controller(ctx, room)
      return leave(room)
    },
  }
  return {
    handlers,
    componentsChanged,
    async disconnected(client: string) {
      if (review?.client === client) review = undefined
      await leaveByClient(client)
    },
    close: () => {
      closed = true
      return within(leaveByClient(), CLOSE_MS)
    },
  }
}
