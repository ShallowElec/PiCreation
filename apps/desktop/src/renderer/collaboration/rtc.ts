/**
 * The browser half of one approved collaboration link.  It carries only bytes
 * that the kernel has already authorised; it never decides what those bytes do.
 */

type PeerTransportKind = 'direct' | 'relay'

export type PeerTransportState =
  'connecting-direct' | 'waiting-relay' | 'connecting-relay' | 'verifying' | 'connected-direct' | 'connected-relay' | 'paused' | 'closed'

export interface PeerSignal {
  generation: number
  transport: PeerTransportKind
  kind: 'offer' | 'answer' | 'candidate'
  value: RTCSessionDescriptionInit | RTCIceCandidateInit
}

interface PeerIdentity {
  generation: number
  transport: PeerTransportKind
  /** The browser-reported remote DTLS certificate fingerprint, when exposed. */
  fingerprint?: string
}

export interface PeerTransportOptions {
  /** Sends one SDP or ICE message through the separately authenticated signal service. */
  signal(message: PeerSignal): Promise<void>
  /** Called only after direct ICE fails or its deadline expires. */
  requestRelay(): Promise<RTCIceServer[]>
  /** The kernel's signed handshake must approve this peer before bytes flow. */
  verifyPeer(identity: PeerIdentity): Promise<boolean>
  onState(state: PeerTransportState): void
  onApplicationMessage(message: Uint8Array): void
  /** STUN entries for the first attempt. Host candidates are always included by WebRTC. */
  directIceServers?: RTCIceServer[]
  /** Only the offerer may turn a failed direct attempt into a relay offer. */
  mayStartRelay?: boolean
  directTimeoutMs?: number
  maxMessageBytes?: number
  highWaterMark?: number
  lowWaterMark?: number
  createConnection?(configuration: RTCConfiguration): RTCPeerConnection
}

export interface PeerTransport {
  /** Starts the first, direct offer. Calling it again while live is harmless. */
  start(): Promise<void>
  /** Gives the connection one message obtained from the signal service. */
  acceptSignal(message: PeerSignal): Promise<void>
  /** Sends one already authorised collaboration frame. */
  send(message: Uint8Array): void
  /** Closes this link and makes all later signals inert. */
  close(): void
  /** Restarts with a direct attempt after a paused connection. */
  retry(): Promise<void>
  readonly state: PeerTransportState
}

const DEFAULT_DIRECT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024
const DEFAULT_HIGH_WATER_MARK = 256 * 1024
const DEFAULT_LOW_WATER_MARK = 64 * 1024
/** WebRTC may report a momentary disconnected state while ICE changes networks. */
const RECOVERY_TIMEOUT_MS = 3_000
// The owner can need a checked TURN lookup, credentials and a signed relay offer. Each kernel request may take 45s.
const RELAY_SIGNAL_TIMEOUT_MS = 3 * 45_000

function candidateValue(candidate: RTCIceCandidate): RTCIceCandidateInit {
  return typeof candidate.toJSON === 'function'
    ? candidate.toJSON()
    : {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
        usernameFragment: candidate.usernameFragment,
      }
}

async function remoteFingerprint(connection: RTCPeerConnection): Promise<string | undefined> {
  const fromSdp = connection.remoteDescription?.sdp?.match(/^a=fingerprint:sha-256 ([A-Fa-f0-9:]+)$/m)?.[1]
  if (fromSdp) return fromSdp
  const stats = await connection.getStats()
  for (const report of stats.values()) {
    if (report.type === 'remote-certificate' && typeof report.fingerprint === 'string') return report.fingerprint
  }
  return undefined
}

/**
 * A reliable ordered channel whose generation changes whenever it changes path.
 * Candidates, close callbacks and verification work from an older generation are
 * ignored, so late direct events cannot re-open a relay connection.
 */
export function createPeerTransport(options: PeerTransportOptions): PeerTransport {
  const directTimeoutMs = options.directTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
  const highWaterMark = options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK
  const lowWaterMark = options.lowWaterMark ?? DEFAULT_LOW_WATER_MARK
  const createConnection = options.createConnection ?? ((configuration) => new RTCPeerConnection(configuration))
  const mayStartRelay = options.mayStartRelay ?? true
  let current: RTCPeerConnection | undefined
  let channel: RTCDataChannel | undefined
  let currentKind: PeerTransportKind | undefined
  let generation = 0
  let closed = false
  let authenticated = false
  let requestingRelay = false
  let directTimer: ReturnType<typeof setTimeout> | undefined
  let signalTimer: ReturnType<typeof setTimeout> | undefined
  let relayTimer: ReturnType<typeof setTimeout> | undefined
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined
  let pendingCandidates: RTCIceCandidateInit[] = []
  let pendingMessages: Uint8Array[] = []
  let releaseLocalCandidates: (() => Promise<void>) | undefined
  let state: PeerTransportState = 'closed'
  let sequence = Promise.resolve()

  const update = (next: PeerTransportState) => {
    state = next
    options.onState(next)
  }

  const stopTimer = () => {
    if (directTimer !== undefined) clearTimeout(directTimer)
    directTimer = undefined
  }

  const stopSignalTimer = () => {
    if (signalTimer !== undefined) clearTimeout(signalTimer)
    signalTimer = undefined
  }

  const stopRelayTimer = () => {
    if (relayTimer !== undefined) clearTimeout(relayTimer)
    relayTimer = undefined
  }

  const stopRecovery = () => {
    if (recoveryTimer !== undefined) clearTimeout(recoveryTimer)
    recoveryTimer = undefined
  }

  const reset = () => {
    stopTimer()
    stopSignalTimer()
    stopRelayTimer()
    stopRecovery()
    const previous = current
    current = undefined
    channel = undefined
    currentKind = undefined
    authenticated = false
    pendingCandidates = []
    pendingMessages = []
    releaseLocalCandidates = undefined
    previous?.close()
  }

  const submit = (work: () => Promise<void>) => {
    const result = sequence.then(work, work)
    sequence = result.catch(() => undefined)
    return result
  }

  const isCurrent = (connection: RTCPeerConnection, messageGeneration: number) =>
    !closed && current === connection && generation === messageGeneration

  const emit = async (message: PeerSignal) => {
    if (!closed && message.generation === generation) await options.signal(message)
  }

  const pause = (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!isCurrent(connection, messageGeneration)) return
    reset()
    update('paused')
  }

  const startSignalDeadline = (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!isCurrent(connection, messageGeneration) || signalTimer !== undefined) return
    signalTimer = setTimeout(() => {
      if (!isCurrent(connection, messageGeneration) || authenticated) return
      // No remote SDP means ICE never had a direct path to try. Do not spend relay credentials for a signalling failure.
      pause(connection, messageGeneration)
    }, directTimeoutMs)
  }

  const startIceDeadline = (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!isCurrent(connection, messageGeneration) || directTimer !== undefined) return
    directTimer = setTimeout(() => {
      if (!isCurrent(connection, messageGeneration) || authenticated) return
      if (currentKind === 'direct' && mayStartRelay) void fallback(connection, messageGeneration)
      else if (currentKind === 'direct') waitForRelay(connection, messageGeneration)
      else pause(connection, messageGeneration)
    }, directTimeoutMs)
  }

  const waitForRelay = (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!isCurrent(connection, messageGeneration) || authenticated || mayStartRelay || currentKind !== 'direct') return
    stopTimer()
    update('waiting-relay')
    if (relayTimer !== undefined) return
    relayTimer = setTimeout(() => pause(connection, messageGeneration), RELAY_SIGNAL_TIMEOUT_MS)
  }

  const recover = (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!isCurrent(connection, messageGeneration) || !authenticated || recoveryTimer !== undefined) return
    update(currentKind === 'relay' ? 'connecting-relay' : 'connecting-direct')
    recoveryTimer = setTimeout(() => pause(connection, messageGeneration), RECOVERY_TIMEOUT_MS)
  }

  const recovered = (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!isCurrent(connection, messageGeneration) || !authenticated || recoveryTimer === undefined) return
    stopRecovery()
    update(currentKind === 'relay' ? 'connected-relay' : 'connected-direct')
  }

  const onOpen = async (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!isCurrent(connection, messageGeneration)) return
    update('verifying')
    const fingerprint = await remoteFingerprint(connection).catch(() => undefined)
    const verified = await options
      .verifyPeer({
        generation: messageGeneration,
        transport: currentKind ?? 'direct',
        fingerprint,
      })
      .catch(() => false)
    if (!isCurrent(connection, messageGeneration)) return
    if (!verified) return pause(connection, messageGeneration)
    authenticated = true
    stopTimer()
    stopSignalTimer()
    stopRelayTimer()
    stopRecovery()
    update(currentKind === 'relay' ? 'connected-relay' : 'connected-direct')
    for (const message of pendingMessages.splice(0)) {
      if (!isCurrent(connection, messageGeneration) || !authenticated) return
      try {
        options.onApplicationMessage(message)
      } catch {
        pause(connection, messageGeneration)
        return
      }
    }
  }

  const bindChannel = (connection: RTCPeerConnection, messageGeneration: number, next: RTCDataChannel) => {
    if (!isCurrent(connection, messageGeneration)) return
    channel = next
    next.binaryType = 'arraybuffer'
    next.bufferedAmountLowThreshold = lowWaterMark
    next.onopen = () => void onOpen(connection, messageGeneration)
    next.onclose = () => pause(connection, messageGeneration)
    next.onerror = () => pause(connection, messageGeneration)
    next.onmessage = (event) => {
      if (!isCurrent(connection, messageGeneration)) return
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > maxMessageBytes) return pause(connection, messageGeneration)
      const message = new Uint8Array(event.data)
      if (!authenticated) {
        if (pendingMessages.length >= 16) return pause(connection, messageGeneration)
        pendingMessages.push(message)
        return
      }
      try {
        options.onApplicationMessage(message)
      } catch {
        pause(connection, messageGeneration)
      }
    }
  }

  const begin = async (kind: PeerTransportKind, servers: RTCIceServer[], offer: boolean, generationHint?: number) => {
    reset()
    const messageGeneration = (generation = generationHint ?? generation + 1)
    currentKind = kind
    const configuration: RTCConfiguration = { iceServers: servers, ...(kind === 'relay' ? { iceTransportPolicy: 'relay' } : {}) }
    const connection = createConnection(configuration)
    current = connection
    let descriptionSent = false
    const localCandidates: RTCIceCandidateInit[] = []
    releaseLocalCandidates = async () => {
      if (!isCurrent(connection, messageGeneration)) return
      descriptionSent = true
      for (const candidate of localCandidates.splice(0)) {
        if (!isCurrent(connection, messageGeneration)) return
        await emit({ generation: messageGeneration, transport: kind, kind: 'candidate', value: candidate })
      }
    }
    update(kind === 'relay' ? 'connecting-relay' : 'connecting-direct')
    connection.onicecandidate = ({ candidate }) => {
      if (!candidate) return
      const value = candidateValue(candidate)
      if (!descriptionSent) {
        localCandidates.push(value)
        return
      }
      void emit({ generation: messageGeneration, transport: kind, kind: 'candidate', value }).catch(() =>
        pause(connection, messageGeneration),
      )
    }
    connection.ondatachannel = ({ channel: incoming }) => bindChannel(connection, messageGeneration, incoming)
    connection.oniceconnectionstatechange = () => {
      if (!isCurrent(connection, messageGeneration)) return
      if (connection.iceConnectionState === 'disconnected') return recover(connection, messageGeneration)
      if (connection.iceConnectionState === 'connected' || connection.iceConnectionState === 'completed')
        return recovered(connection, messageGeneration)
      if (connection.iceConnectionState === 'failed') {
        if (authenticated) return pause(connection, messageGeneration)
        if (kind === 'direct' && !mayStartRelay && relayTimer !== undefined) return
        if (kind === 'direct' && directTimer !== undefined && mayStartRelay) void fallback(connection, messageGeneration)
        else if (kind === 'direct' && directTimer !== undefined) waitForRelay(connection, messageGeneration)
        else if (signalTimer === undefined) pause(connection, messageGeneration)
      }
    }
    connection.onconnectionstatechange = () => {
      if (!isCurrent(connection, messageGeneration)) return
      if (connection.connectionState === 'disconnected') return recover(connection, messageGeneration)
      if (connection.connectionState === 'connected') return recovered(connection, messageGeneration)
      if (connection.connectionState === 'failed' || connection.connectionState === 'closed') {
        if (authenticated) return pause(connection, messageGeneration)
        if (kind === 'direct' && !mayStartRelay && relayTimer !== undefined) return
        if (kind === 'direct' && directTimer !== undefined && mayStartRelay) void fallback(connection, messageGeneration)
        else if (kind === 'direct' && directTimer !== undefined) waitForRelay(connection, messageGeneration)
        else if (signalTimer === undefined) pause(connection, messageGeneration)
      }
    }
    if (!offer) return
    bindChannel(connection, messageGeneration, connection.createDataChannel('picreation', { ordered: true }))
    const description = await connection.createOffer()
    if (!isCurrent(connection, messageGeneration)) return
    await connection.setLocalDescription(description)
    if (!isCurrent(connection, messageGeneration) || !connection.localDescription) return
    try {
      await emit({ generation: messageGeneration, transport: kind, kind: 'offer', value: connection.localDescription })
      await releaseLocalCandidates()
    } catch {
      pause(connection, messageGeneration)
      return
    }
    startSignalDeadline(connection, messageGeneration)
  }

  const fallback = async (connection: RTCPeerConnection, messageGeneration: number) => {
    if (!mayStartRelay || !isCurrent(connection, messageGeneration) || currentKind !== 'direct' || authenticated || requestingRelay) return
    requestingRelay = true
    stopTimer()
    let servers: RTCIceServer[]
    try {
      servers = await options.requestRelay()
    } catch {
      pause(connection, messageGeneration)
      requestingRelay = false
      return
    }
    if (!isCurrent(connection, messageGeneration) || authenticated || !servers.length) {
      if (!authenticated) pause(connection, messageGeneration)
      requestingRelay = false
      return
    }
    await begin('relay', servers, true)
    requestingRelay = false
  }

  const flushCandidates = async (connection: RTCPeerConnection, messageGeneration: number) => {
    for (const candidate of pendingCandidates.splice(0)) {
      if (!isCurrent(connection, messageGeneration)) return
      await connection.addIceCandidate(candidate)
    }
  }

  const accept = async (message: PeerSignal) => {
    if (closed || message.generation < generation) return
    if (message.kind === 'offer') {
      // A valid direct path is never replaced by a later relay offer.
      if (authenticated) return
      if (message.transport === 'relay') {
        // Relay offers can only be accepted after the signal service has authenticated their TURN allocation.
        stopRelayTimer()
        if (requestingRelay) return
        requestingRelay = true
        stopTimer()
        let servers: RTCIceServer[]
        try {
          servers = await options.requestRelay()
        } catch {
          const connection = current
          if (connection) pause(connection, generation)
          requestingRelay = false
          return
        }
        if (closed || !servers.length) {
          const connection = current
          if (connection) pause(connection, generation)
          requestingRelay = false
          return
        }
        await begin('relay', servers, false, message.generation)
        requestingRelay = false
      } else if (!current || message.generation > generation || currentKind !== 'direct') {
        await begin('direct', options.directIceServers ?? [], false, message.generation)
      }
      if (!current || currentKind !== message.transport) return
      const connection = current
      const messageGeneration = generation
      await connection.setRemoteDescription(message.value as RTCSessionDescriptionInit)
      await flushCandidates(connection, messageGeneration)
      const answer = await connection.createAnswer()
      if (!isCurrent(connection, messageGeneration)) return
      await connection.setLocalDescription(answer)
      if (connection.localDescription) {
        try {
          await emit({ generation: messageGeneration, transport: currentKind, kind: 'answer', value: connection.localDescription })
          await releaseLocalCandidates?.()
        } catch {
          pause(connection, messageGeneration)
          return
        }
        startIceDeadline(connection, messageGeneration)
      }
      return
    }
    if (!current || message.generation !== generation || message.transport !== currentKind) return
    const connection = current
    if (message.kind === 'answer') {
      await connection.setRemoteDescription(message.value as RTCSessionDescriptionInit)
      await flushCandidates(connection, generation)
      stopSignalTimer()
      startIceDeadline(connection, generation)
      return
    }
    const candidate = message.value as RTCIceCandidateInit
    if (connection.remoteDescription) await connection.addIceCandidate(candidate)
    else pendingCandidates.push(candidate)
  }

  return {
    get state() {
      return state
    },
    start: () =>
      submit(async () => {
        if (closed) return
        if (current) return
        await begin('direct', options.directIceServers ?? [], true)
      }),
    acceptSignal: (message) => submit(() => accept(message)),
    send: (message) => {
      if (!authenticated || !channel || channel.readyState !== 'open') throw new Error('协作连接尚未核对')
      if (state !== 'connected-direct' && state !== 'connected-relay') throw new Error('协作连接正在恢复')
      if (message.byteLength > maxMessageBytes) throw new Error('协作消息过大')
      if (channel.bufferedAmount > highWaterMark) throw new Error('协作连接正忙')
      // Copy so a SharedArrayBuffer-backed view never crosses the browser boundary.
      const copy = new Uint8Array(message.byteLength)
      copy.set(message)
      channel.send(copy.buffer)
    },
    close: () => {
      if (closed) return
      closed = true
      reset()
      update('closed')
    },
    retry: () =>
      submit(async () => {
        if (closed) return
        reset()
        await begin('direct', options.directIceServers ?? [], true)
      }),
  }
}
