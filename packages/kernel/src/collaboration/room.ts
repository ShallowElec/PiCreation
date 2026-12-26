import type { TLSSocket } from 'node:tls'
import type { Vault } from '../secrets'
import type { Session } from '../session'
import type { PeerRoom, PeerSignal, PeerUpdate } from '../shared/calls/collaboration'
import { PeerChannel } from './channel'
import { type CollaborationClient, verifyCode } from './client'
import { receiveDirect, type DirectConnect } from './easyTier'
import { EasyTierKeys } from './easyTierKeys'
import { PeerSync, type Owner } from './sync'

interface Participants {
  state: PeerRoom
  service: string
  caller?: string
  self: string
  owner?: Owner
  member?: () => Session
  peer?: string
  vault: Vault
  api: CollaborationClient
  direct?: DirectConnect
  keys?: EasyTierKeys
}

/** One approved owner/member pair. Ending the room invalidates the dispatch guard synchronously. */
export class Room {
  readonly #members: Participants
  readonly #abort = new AbortController()
  readonly #signals: PeerSignal[] = []
  readonly #events: Promise<void>
  #channel?: PeerChannel
  #sync?: PeerSync
  #queue = Promise.resolve()
  #visible?: PeerUpdate
  #offer?: string
  #attempt?: AbortController
  #socket?: TLSSocket

  constructor(members: Participants) {
    this.#members = members
    this.#events = this.#watch().catch(() => this.pause('协作连接已断开'))
  }

  get state() {
    return this.#members.state
  }
  get caller() {
    return this.#members.caller
  }

  #live() {
    if (this.#abort.signal.aborted) throw new Error('协作已暂停')
    this.#members.owner?.current()
  }
  #approved(peer: string, secret?: Buffer) {
    this.#live()
    const { api, service, self, state, direct } = this.#members
    if (self === peer || api.session(service, state.room).peerKey !== peer) throw new Error('协作设备不匹配')
    this.#members.peer = peer
    this.#channel = new PeerChannel(api, service, state, self, peer)
    state.phase = 'approved'
    delete state.request
    delete state.code
    delete state.invite
    delete this.#members.keys
    this.#offer = undefined
    if (direct && secret) {
      state.easyTier = 'connecting'
      void this.#connect(direct, secret, peer)
    } else if (direct) state.easyTier = 'fallback'
  }

  componentChanged(path: string | undefined) {
    const { direct } = this.#members
    if (!direct || path === direct.executable) return
    // A replacement core does not inherit this room's pending offer or its active stream.
    delete this.#members.direct
    delete this.#members.keys
    this.#offer = undefined
    if (this.state.easyTier === 'connected') this.pause('EasyTier 直连已停用')
    else this.#fallback()
  }

  #fallback() {
    if (this.#abort.signal.aborted || this.state.easyTier !== 'connecting') return
    this.state.easyTier = 'fallback'
    this.#attempt?.abort()
  }

  async #connect(direct: DirectConnect, secret: Buffer, peer: string) {
    const attempt = (this.#attempt = new AbortController())
    const timer = setTimeout(() => this.#fallback(), 15_000).unref()
    let socket: TLSSocket
    try {
      socket = await direct.dial(this.state.owner, secret, attempt.signal)
    } catch {
      this.#fallback()
      return
    } finally {
      clearTimeout(timer)
    }
    if (attempt.signal.aborted) {
      socket.destroy()
      return
    }
    // A verified stream owns the room from here on. Never replay edits on a new transport after a disconnect.
    this.#socket = socket
    this.state.easyTier = 'connected'
    this.#connected(peer, 1)
    try {
      await receiveDirect(socket, (frame) => this.work(() => this.sync().receive(frame)))
      this.pause('协作连接已断开')
    } catch {
      this.pause('协作连接已中断')
    }
  }

  async #watch() {
    const { state, api, service, self } = this.#members
    let promoted: boolean
    do {
      promoted = false
      for await (const event of api.events(service, state.room, this.#abort.signal)) {
        this.#live()
        if (event.type === 'join') {
          if (!state.owner || state.phase !== 'waiting') throw new Error('邀请已失效')
          this.#members.peer = event.memberKey
          state.phase = 'checking'
          if (this.#members.direct && event.easyTier) {
            this.#members.keys = new EasyTierKeys(api, service, state.room, self, event.memberKey)
            this.#offer = event.easyTier
          }
          state.code = verifyCode(state.room, self, event.memberKey)
          state.request = event.requestId
          delete state.invite
        } else if (event.type === 'approved') {
          if (
            state.owner ||
            event.requestId !== state.request ||
            event.ownerKey !== this.#members.peer ||
            event.memberKey !== self ||
            event.verifyCode !== state.code
          )
            throw new Error('协作设备不匹配')
          const agreed = event.easyTier ? this.#members.keys?.accept(event.easyTier) : undefined
          if (agreed) state.permission = agreed.permission
          this.#approved(event.ownerKey, agreed?.secret)
          promoted = true
          break
        } else {
          if (event.from === (state.owner ? 'owner' : 'member') || this.#signals.length >= 128 || !this.#channel)
            throw new Error('协作连接无效')
          if (state.phase === 'connected') continue
          const { kind, transport, generation, value } = event
          const signal = this.#channel.receive({ kind, transport, generation, value })
          if (signal) {
            // The owner's signed WebRTC offer wins over a member still trying the direct socket.
            if (signal.kind === 'offer') this.#fallback()
            this.#signals.push(signal)
          }
        }
      }
    } while (promoted && !this.#abort.signal.aborted)
    this.pause('协作已结束')
  }

  async approve(request: string) {
    this.#live()
    const { api, service, state, peer } = this.#members
    if (!state.owner || !peer || request !== state.request || state.phase !== 'checking') throw new Error('没有待批准的请求')
    const agreed = this.#offer ? this.#members.keys?.answer(this.#offer, state.permission) : undefined
    const answer = await api.approve(service, state.room, request, agreed?.reply)
    if (answer.verifyCode !== state.code) throw new Error('协作设备不匹配')
    this.#approved(peer, agreed?.secret)
  }
  channel() {
    this.#live()
    if (!this.#channel || this.state.phase !== 'approved' || this.state.easyTier === 'connecting') throw new Error('尚未批准协作')
    return this.#channel
  }

  ready(generation: number, transport: PeerSignal['transport'], fingerprint?: string) {
    const { peer } = this.#members
    if (!peer || !this.channel().verify(generation, transport, fingerprint)) {
      this.pause('设备核对失败')
      return false
    }
    this.#connected(peer, generation)
    return true
  }

  #connected(peer: string, generation: number) {
    const { api, service, owner, vault, state, self } = this.#members
    const lease = owner
      ? {
          ...owner,
          current: () => {
            this.#live()
            return owner.current()
          },
        }
      : undefined
    this.#sync = new PeerSync(
      vault,
      api,
      { serviceId: service, room: state.room, generation, self, peer, permission: state.permission },
      lease,
      this.#members.member,
    )
    state.phase = 'connected'
  }

  // Serialize draft writes, approvals and incoming packets, including disk persistence, across overlapping RPCs.
  work<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task)
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
  sync() {
    this.#live()
    if (!this.#sync) throw new Error('协作尚未连接')
    return this.#sync
  }
  // A keystroke queued just before disconnection can still reach the local vault, never the peer.
  saveDraft(key: string, value: string) {
    if (!this.#sync || this.state.owner) throw new Error('协作尚未连接')
    return this.#sync.draft(key, value)
  }
  async poll(): Promise<PeerUpdate> {
    if (this.state.phase !== 'paused') {
      this.#live()
      if (this.#socket?.writableNeedDrain && this.#visible) return { ...this.#visible, state: { ...this.state } }
      const changes = await this.#sync?.poll()
      this.#visible = {
        state: this.state,
        signals: [],
        outgoing: [],
        document: changes?.document,
        draft: changes?.draft,
        transfer: changes?.transfer,
        availableMedia: changes?.availableMedia,
      }
      if (!this.#abort.signal.aborted) {
        const outgoing = changes?.outgoing ?? []
        if (this.#socket) {
          for (const frame of outgoing) this.#socket.write(frame + '\n')
          return { ...this.#visible, state: { ...this.state } }
        }
        return { ...this.#visible, state: { ...this.state }, signals: this.#signals.splice(0), outgoing }
      }
    }
    return { ...this.#visible, state: { ...this.state }, signals: [], outgoing: [] }
  }
  pause(reason?: string) {
    if (this.#abort.signal.aborted) return
    this.#abort.abort()
    this.#attempt?.abort()
    this.#socket?.destroy()
    delete this.#members.keys
    this.state.phase = 'paused'
    delete this.state.invite
    delete this.state.code
    delete this.state.request
    if (reason) this.state.error = reason
    this.#signals.length = 0
    // What it could not delete is a file half received in the system's folder for such, which nobody misses.
    this.#sync?.close().catch(() => undefined)
  }

  async leave() {
    this.pause()
    const { api, service, state } = this.#members
    await Promise.all([this.#events, this.#queue, this.#sync?.close()])
    try {
      if (state.owner) await api.close(service, state.room)
    } finally {
      await api.forgetSession(service, state.room)
    }
  }
}
