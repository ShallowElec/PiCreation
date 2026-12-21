import { afterEach, expect, it, vi } from 'vitest'
import { createPeerTransport, type PeerSignal } from './rtc'

class Channel {
  binaryType: BinaryType = 'blob'
  bufferedAmountLowThreshold = 0
  bufferedAmount = 0
  readyState: RTCDataChannelState = 'connecting'
  onopen: ((event: Event) => void) | null = null
  onclose: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  readonly sent: ArrayBuffer[] = []

  send(data: string | Blob | ArrayBuffer | ArrayBufferView): void {
    if (!(data instanceof ArrayBuffer)) throw new Error('test channel expects a copied ArrayBuffer')
    this.sent.push(data)
  }

  open(): void {
    this.readyState = 'open'
    this.onopen?.(new Event('open'))
  }

  message(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent)
  }
}

class Connection {
  static emitCandidateOnLocalDescription = false
  readonly config: RTCConfiguration
  connectionState: RTCPeerConnectionState = 'new'
  iceConnectionState: RTCIceConnectionState = 'new'
  localDescription: RTCSessionDescription | null = null
  remoteDescription: RTCSessionDescription | null = null
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null
  oniceconnectionstatechange: ((event: Event) => void) | null = null
  onconnectionstatechange: ((event: Event) => void) | null = null
  readonly channels: Channel[] = []
  readonly candidates: RTCIceCandidateInit[] = []
  closed = false

  constructor(config: RTCConfiguration) {
    this.config = config
  }

  createDataChannel(): RTCDataChannel {
    const channel = new Channel()
    this.channels.push(channel)
    return channel as unknown as RTCDataChannel
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'offer' }
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'answer' }
  }

  async setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description as RTCSessionDescription
    if (Connection.emitCandidateOnLocalDescription)
      this.onicecandidate?.({
        candidate: { candidate: 'candidate', sdpMid: '0', sdpMLineIndex: 0, toJSON: () => ({ candidate: 'candidate' }) },
      } as unknown as RTCPeerConnectionIceEvent)
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description as RTCSessionDescription
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.candidates.push(candidate)
  }

  async getStats(): Promise<RTCStatsReport> {
    return new Map([['certificate', { type: 'remote-certificate', fingerprint: 'AA:BB' }]]) as unknown as RTCStatsReport
  }

  close(): void {
    this.closed = true
    this.connectionState = 'closed'
  }

  failIce(): void {
    this.iceConnectionState = 'failed'
    this.oniceconnectionstatechange?.(new Event('iceconnectionstatechange'))
  }

  state(next: RTCPeerConnectionState): void {
    this.connectionState = next
    this.onconnectionstatechange?.(new Event('connectionstatechange'))
  }
}

function setup() {
  const connections: Connection[] = []
  const signal = vi.fn(async (_message: PeerSignal) => undefined)
  const state = vi.fn()
  const received = vi.fn()
  const verifyPeer = vi.fn(async () => true)
  const requestRelay = vi.fn(async () => [{ urls: 'turns:turn.example.com:5349?transport=tcp', username: 'u', credential: 'p' }])
  const transport = createPeerTransport({
    signal,
    requestRelay,
    verifyPeer,
    onState: state,
    onApplicationMessage: received,
    directTimeoutMs: 100,
    createConnection: (config) => {
      const connection = new Connection(config)
      connections.push(connection)
      return connection as unknown as RTCPeerConnection
    },
  })
  return { connections, signal, state, received, verifyPeer, requestRelay, transport }
}

afterEach(() => {
  vi.useRealTimers()
  Connection.emitCandidateOnLocalDescription = false
})

it('sends direct signalling first and only carries authenticated binary application frames', async () => {
  const { connections, signal, state, received, verifyPeer, transport } = setup()

  await transport.start()
  expect(connections).toHaveLength(1)
  expect(connections[0]?.config.iceTransportPolicy).toBeUndefined()
  expect(signal).toHaveBeenLastCalledWith(expect.objectContaining({ generation: 1, transport: 'direct', kind: 'offer' }))

  const channel = connections[0]?.channels[0]
  channel?.message(new ArrayBuffer(2))
  expect(received).not.toHaveBeenCalled()
  channel?.open()
  await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith('connected-direct'))

  expect(verifyPeer).toHaveBeenCalledWith({ generation: 1, transport: 'direct', fingerprint: 'AA:BB' })
  channel?.message(new Uint8Array([1]).buffer)
  expect(received).toHaveBeenCalledWith(new Uint8Array([1]))
  transport.send(new Uint8Array([2, 3]))
  expect(new Uint8Array(channel?.sent[0] ?? new ArrayBuffer(0))).toEqual(new Uint8Array([2, 3]))
  expect(() => transport.send(new Uint8Array(65 * 1024))).toThrow('协作消息过大')
  transport.close()
})

it('sends a local SDP before an ICE candidate that arrives during local description setup', async () => {
  Connection.emitCandidateOnLocalDescription = true
  const { signal, transport } = setup()

  await transport.start()

  expect(signal).toHaveBeenNthCalledWith(1, expect.objectContaining({ kind: 'offer' }))
  expect(signal).toHaveBeenNthCalledWith(2, expect.objectContaining({ kind: 'candidate', value: { candidate: 'candidate' } }))
  transport.close()
})

it('requests TURN only after the direct deadline and replaces the generation with relay-only ICE', async () => {
  vi.useFakeTimers()
  const { connections, requestRelay, signal, transport } = setup()

  await transport.start()
  await transport.acceptSignal({ generation: 1, transport: 'direct', kind: 'answer', value: { type: 'answer', sdp: 'answer' } })
  await vi.advanceTimersByTimeAsync(100)
  await Promise.resolve()

  expect(requestRelay).toHaveBeenCalledOnce()
  expect(connections).toHaveLength(2)
  expect(connections[0]?.closed).toBe(true)
  expect(connections[1]?.config).toMatchObject({
    iceTransportPolicy: 'relay',
    iceServers: [{ urls: 'turns:turn.example.com:5349?transport=tcp' }],
  })
  expect(signal).toHaveBeenLastCalledWith(expect.objectContaining({ generation: 2, transport: 'relay', kind: 'offer' }))
  transport.close()
})

it('waits for slow offer signalling before starting the direct ICE deadline', async () => {
  vi.useFakeTimers()
  const connections: Connection[] = []
  let releaseSignal!: () => void
  const requestRelay = vi.fn(async () => [{ urls: 'turn:turn.example.com' }])
  const transport = createPeerTransport({
    signal: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseSignal = resolve
        }),
    ),
    requestRelay,
    verifyPeer: vi.fn(async () => true),
    onState: vi.fn(),
    onApplicationMessage: vi.fn(),
    directTimeoutMs: 100,
    createConnection: (config) => {
      const connection = new Connection(config)
      connections.push(connection)
      return connection as unknown as RTCPeerConnection
    },
  })

  const starting = transport.start()
  await Promise.resolve()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(requestRelay).not.toHaveBeenCalled()
  expect(connections).toHaveLength(1)

  releaseSignal()
  await starting
  await transport.acceptSignal({ generation: 1, transport: 'direct', kind: 'answer', value: { type: 'answer', sdp: 'answer' } })
  await vi.advanceTimersByTimeAsync(99)
  expect(requestRelay).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(requestRelay).toHaveBeenCalledOnce()
  transport.close()
})

it('pauses instead of requesting relay when direct SDP signalling times out', async () => {
  vi.useFakeTimers()
  const { requestRelay, transport } = setup()

  await transport.start()
  await vi.advanceTimersByTimeAsync(100)

  expect(requestRelay).not.toHaveBeenCalled()
  expect(transport.state).toBe('paused')
  transport.close()
})

it('pauses an authenticated direct connection when ICE reports a failure', async () => {
  const { connections, requestRelay, state, transport } = setup()

  await transport.start()
  connections[0]?.channels[0]?.open()
  await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith('connected-direct'))
  connections[0]?.failIce()
  await Promise.resolve()

  expect(requestRelay).not.toHaveBeenCalled()
  expect(connections).toHaveLength(1)
  expect(transport.state).toBe('paused')
  transport.close()
})

it('briefly blocks sends while an authenticated connection is disconnected, then resumes the same identity', async () => {
  vi.useFakeTimers()
  const { connections, state, transport } = setup()

  await transport.start()
  connections[0]?.channels[0]?.open()
  await vi.advanceTimersByTimeAsync(0)
  expect(transport.state).toBe('connected-direct')

  connections[0]?.state('disconnected')
  expect(transport.state).toBe('connecting-direct')
  expect(() => transport.send(new Uint8Array([1]))).toThrow('协作连接正在恢复')
  connections[0]?.state('connected')
  expect(transport.state).toBe('connected-direct')
  await vi.advanceTimersByTimeAsync(3_000)
  expect(transport.state).toBe('connected-direct')
  expect(state).toHaveBeenLastCalledWith('connected-direct')
  transport.close()
})

it('pauses an authenticated connection when recovery times out', async () => {
  vi.useFakeTimers()
  const { connections, transport } = setup()

  await transport.start()
  connections[0]?.channels[0]?.open()
  await vi.advanceTimersByTimeAsync(0)
  connections[0]?.state('disconnected')
  await vi.advanceTimersByTimeAsync(3_000)
  expect(transport.state).toBe('paused')
  transport.close()
})

it('does not downgrade an authenticated direct connection for a later relay offer', async () => {
  const { connections, requestRelay, state, transport } = setup()

  await transport.start()
  connections[0]?.channels[0]?.open()
  await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith('connected-direct'))
  await transport.acceptSignal({ generation: 2, transport: 'relay', kind: 'offer', value: { type: 'offer', sdp: 'relay' } })

  expect(requestRelay).not.toHaveBeenCalled()
  expect(connections).toHaveLength(1)
  expect(transport.state).toBe('connected-direct')
  transport.close()
})

it('delivers an early binary frame only after the peer identity is verified', async () => {
  const { connections, received, verifyPeer, transport } = setup()
  let verify!: (value: boolean) => void
  verifyPeer.mockImplementation(() => new Promise((resolve) => (verify = resolve)))

  await transport.acceptSignal({ generation: 1, transport: 'direct', kind: 'offer', value: { type: 'offer', sdp: 'remote' } })
  const incoming = new Channel()
  connections[0]?.ondatachannel?.({ channel: incoming as unknown as RTCDataChannel } as RTCDataChannelEvent)
  incoming.open()
  await vi.waitFor(() => expect(verifyPeer).toHaveBeenCalled())
  incoming.message(new Uint8Array([7]).buffer)
  expect(received).not.toHaveBeenCalled()

  verify(true)
  await vi.waitFor(() => expect(received).toHaveBeenCalledWith(new Uint8Array([7])))
  transport.close()
})

it('lets an answerer wait for the owner relay offer after direct ICE fails', async () => {
  const { connections, requestRelay, transport } = setup()
  transport.close()
  const member = createPeerTransport({
    signal: vi.fn(async () => undefined),
    requestRelay,
    verifyPeer: vi.fn(async () => true),
    onState: vi.fn(),
    onApplicationMessage: vi.fn(),
    mayStartRelay: false,
    createConnection: (config) => {
      const connection = new Connection(config)
      connections.push(connection)
      return connection as unknown as RTCPeerConnection
    },
  })

  await member.acceptSignal({ generation: 1, transport: 'direct', kind: 'offer', value: { type: 'offer', sdp: 'direct' } })
  connections[0]?.failIce()
  await Promise.resolve()

  expect(requestRelay).not.toHaveBeenCalled()
  await member.acceptSignal({ generation: 2, transport: 'relay', kind: 'offer', value: { type: 'offer', sdp: 'relay' } })
  expect(requestRelay).toHaveBeenCalledOnce()
  expect(connections[1]?.config.iceTransportPolicy).toBe('relay')
  member.close()
})

it('keeps a member available for the owner relay signal after the ten-second ICE attempt', async () => {
  vi.useFakeTimers()
  const connections: Connection[] = []
  const requestRelay = vi.fn(async () => [{ urls: 'turn:turn.example.com' }])
  const member = createPeerTransport({
    signal: vi.fn(async () => undefined),
    requestRelay,
    verifyPeer: vi.fn(async () => true),
    onState: vi.fn(),
    onApplicationMessage: vi.fn(),
    mayStartRelay: false,
    directTimeoutMs: 100,
    createConnection: (config) => {
      const connection = new Connection(config)
      connections.push(connection)
      return connection as unknown as RTCPeerConnection
    },
  })

  await member.acceptSignal({ generation: 1, transport: 'direct', kind: 'offer', value: { type: 'offer', sdp: 'direct' } })
  await vi.advanceTimersByTimeAsync(100)
  expect(member.state).toBe('waiting-relay')
  expect(requestRelay).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(20_000)
  expect(member.state).toBe('waiting-relay')
  await vi.advanceTimersByTimeAsync(115_000)
  expect(member.state).toBe('paused')
  member.close()
})

it('accepts only the current signalling generation and pauses when identity verification fails', async () => {
  const { connections, signal, received, verifyPeer, transport } = setup()
  verifyPeer.mockResolvedValue(false)

  await transport.acceptSignal({
    generation: 4,
    transport: 'direct',
    kind: 'offer',
    value: { type: 'offer', sdp: 'a=fingerprint:sha-256 CC:DD' },
  })
  await transport.acceptSignal({ generation: 3, transport: 'direct', kind: 'candidate', value: { candidate: 'late' } })

  expect(connections).toHaveLength(1)
  expect(connections[0]?.candidates).toEqual([])
  expect(signal).toHaveBeenLastCalledWith(expect.objectContaining({ generation: 4, kind: 'answer' }))
  const incoming = new Channel()
  connections[0]?.ondatachannel?.({ channel: incoming as unknown as RTCDataChannel } as RTCDataChannelEvent)
  incoming.open()
  await vi.waitFor(() => expect(transport.state).toBe('paused'))
  expect(verifyPeer).toHaveBeenCalledWith({ generation: 4, transport: 'direct', fingerprint: 'CC:DD' })
  incoming.message(new ArrayBuffer(1))

  expect(received).not.toHaveBeenCalled()
  expect(() => transport.send(new Uint8Array([1]))).toThrow('协作连接尚未核对')
  transport.close()
})
