import type { Api } from '@picreation/kernel/shared/api'
import type { PeerRoom, PeerSignal, PeerUpdate } from '@picreation/kernel/shared/calls/collaboration'
import { createPeerTransport, type PeerTransportState } from './rtc'

type Connection = 'connecting' | 'direct' | 'relay' | 'paused'

const POLL_MS = 250

function connectionFor(state: PeerTransportState): Connection {
  if (state === 'connected-direct') return 'direct'
  if (state === 'connected-relay') return 'relay'
  if (state === 'paused') return 'paused'
  return 'connecting'
}

function signalFrom(signal: PeerSignal) {
  const value: unknown = JSON.parse(signal.value)
  if (!value || typeof value !== 'object') throw new Error('协作信令无效')
  return { ...signal, value }
}

/** The kernel carries EasyTier frames itself; the page owns WebRTC only when that path is not in use. */
export function openPeerLink(
  api: Api,
  initialRoom: PeerRoom,
  onUpdate: (value: PeerUpdate, connection: Connection) => void,
  onError: (error: unknown) => void,
): () => void {
  let room = initialRoom
  let current: PeerUpdate = { state: room, signals: [], outgoing: [] }
  let live = true
  let polling = false
  let paused = false
  let started = false
  let verified = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let calls = Promise.resolve()
  const outgoing: string[] = []
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  const serial = <T>(work: () => Promise<T>) => {
    const next = calls.then(work, work)
    calls = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const update = (connection: Connection) => onUpdate(current, connection)
  const pause = () => {
    if (paused) return
    paused = true
    if (!live) return
    update('paused')
    void serial(() => api.peerPause(room.room)).catch(() => undefined)
  }
  const fail = (error: unknown) => {
    if (!live || paused) return
    onError(error)
    pause()
  }

  const transport = createPeerTransport({
    mayStartRelay: room.owner,
    directIceServers: room.stun ? [{ urls: room.stun }] : [],
    signal: async (signal) => {
      await serial(async () => {
        // ICE gathering may finish after peerReady has closed signalling, even for a candidate already queued here.
        if (verified && signal.kind === 'candidate') return
        await api.peerSignal(room.room, { ...signal, value: JSON.stringify(signal.value) })
      })
    },
    requestRelay: async () => {
      const relay = await serial(() => api.peerRelay(room.room))
      return [{ urls: relay.urls, username: relay.username, credential: relay.credential }]
    },
    verifyPeer: async ({ generation, transport: kind, fingerprint }) =>
      serial(async () => {
        verified = await api.peerReady(room.room, generation, kind, fingerprint)
        return verified
      }),
    onState: (state) => {
      if (!live) return
      const connection = connectionFor(state)
      update(connection)
      if (connection === 'paused') pause()
      else void drain()
    },
    onApplicationMessage: (message) => {
      void serial(() => api.peerReceive(room.room, decoder.decode(message))).catch(fail)
    },
  })

  const drain = async () => {
    if (transport.state !== 'connected-direct' && transport.state !== 'connected-relay') return
    while (live && outgoing.length && (transport.state === 'connected-direct' || transport.state === 'connected-relay')) {
      const message = outgoing[0]
      if (!message) return
      try {
        transport.send(encoder.encode(message))
        outgoing.shift()
      } catch (error) {
        if (error instanceof Error && error.message === '协作连接正忙') return
        fail(error)
        return
      }
    }
  }

  const apply = async (next: PeerUpdate) => {
    room = next.state
    current = next
    if (room.phase === 'paused') {
      transport.close()
      pause()
      return
    }
    if (room.easyTier === 'connecting' || room.easyTier === 'connected') {
      update(room.easyTier === 'connected' ? 'direct' : 'connecting')
      return
    }
    if (next.outgoing.length) outgoing.push(...next.outgoing)
    update(connectionFor(transport.state))
    for (const signal of next.signals) await transport.acceptSignal(signalFrom(signal))
    if (!started && !paused && room.owner && room.phase === 'approved') {
      started = true
      await transport.start()
    }
    await drain()
  }

  const poll = async () => {
    if (!live || polling) return
    polling = true
    try {
      await apply(await api.peerPoll(room.room))
    } catch (error) {
      fail(error)
    } finally {
      polling = false
      if (live && !paused) timer = setTimeout(() => void poll(), POLL_MS)
    }
  }

  void poll()
  return () => {
    if (!live) return
    live = false
    if (timer !== undefined) clearTimeout(timer)
    transport.close()
    pause()
  }
}
