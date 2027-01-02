import type { Api } from '@picreation/kernel/shared/api'
import type { PeerRoom, PeerUpdate } from '@picreation/kernel/shared/calls/collaboration'
import { afterEach, expect, it, vi } from 'vitest'
import { openPeerLink } from './link'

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
    this.sent.push(data as ArrayBuffer)
  }

  open() {
    this.readyState = 'open'
    this.onopen?.(new Event('open'))
  }
}

class Connection {
  static all: Connection[] = []
  readonly configuration: RTCConfiguration
  localDescription: RTCSessionDescription | null = null
  remoteDescription: RTCSessionDescription | null = null
  connectionState: RTCPeerConnectionState = 'new'
  iceConnectionState: RTCIceConnectionState = 'new'
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null
  ondatachannel: ((event: RTCDataChannelEvent) => void) | null = null
  oniceconnectionstatechange: ((event: Event) => void) | null = null
  onconnectionstatechange: ((event: Event) => void) | null = null
  readonly channels: Channel[] = []

  constructor(configuration: RTCConfiguration) {
    this.configuration = configuration
    Connection.all.push(this)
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
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description as RTCSessionDescription
  }

  async addIceCandidate(): Promise<void> {}

  async getStats(): Promise<RTCStatsReport> {
    return new Map() as unknown as RTCStatsReport
  }

  close(): void {
    this.connectionState = 'closed'
  }
}

const owner: PeerRoom = {
  room: '123e4567-e89b-12d3-a456-426614174000',
  owner: true,
  permission: 'edit',
  phase: 'approved',
}

function api(update: PeerUpdate) {
  return {
    peerPoll: vi.fn(async () => update),
    peerSignal: vi.fn(async () => undefined),
    peerRelay: vi.fn(async () => ({ urls: ['turns:turn.example.com:5349?transport=tcp'], username: 'user', credential: 'password' })),
    peerReady: vi.fn(async () => true),
    peerReceive: vi.fn(async () => undefined),
    peerPause: vi.fn(async () => undefined),
  } as unknown as Api
}

afterEach(() => {
  vi.unstubAllGlobals()
  Connection.all = []
})

it('starts only the approved owner and preserves ordered outbound frames until identity verification', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  const kernel = api({ state: owner, signals: [], outgoing: ['first', 'second'] })
  const close = openPeerLink(kernel, owner, vi.fn(), vi.fn())

  await vi.waitFor(() => expect(Connection.all).toHaveLength(1))
  expect(kernel.peerSignal).toHaveBeenCalledWith(
    owner.room,
    expect.objectContaining({ kind: 'offer', value: JSON.stringify({ type: 'offer', sdp: 'offer' }) }),
  )
  expect(Connection.all[0]?.channels[0]?.sent).toEqual([])

  Connection.all[0]?.channels[0]?.open()
  await vi.waitFor(() => expect(Connection.all[0]?.channels[0]?.sent).toHaveLength(2))
  expect(Connection.all[0]?.channels[0]?.sent.map((value) => new TextDecoder().decode(value))).toEqual(['first', 'second'])
  expect(kernel.peerReady).toHaveBeenCalledWith(owner.room, 1, 'direct', undefined)
  Connection.all[0]?.channels[0]?.onclose?.(new Event('close'))
  await vi.waitFor(() => expect(kernel.peerPause).toHaveBeenCalledWith(owner.room))
  close()
})

it('drops ICE candidates queued during verification once the channel is ready', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  const kernel = api({ state: owner, signals: [], outgoing: ['edit'] })
  const ready = Promise.withResolvers<boolean>()
  vi.mocked(kernel.peerReady).mockReturnValueOnce(ready.promise)
  const close = openPeerLink(kernel, owner, vi.fn(), vi.fn())
  try {
    await vi.waitFor(() => expect(kernel.peerSignal).toHaveBeenCalledTimes(1))
    const peer = Connection.all[0]!
    peer.channels[0]!.open()
    await vi.waitFor(() => expect(kernel.peerReady).toHaveBeenCalled())
    peer.onicecandidate?.({ candidate: { candidate: 'late' } } as RTCPeerConnectionIceEvent)
    ready.resolve(true)
    await vi.waitFor(() => expect(peer.channels[0]!.sent).toHaveLength(1))
    expect(kernel.peerSignal).toHaveBeenCalledTimes(1)
    expect(kernel.peerPause).not.toHaveBeenCalled()
  } finally {
    close()
  }
})

it('leaves EasyTier frames in the kernel and starts WebRTC only if the direct attempt falls back', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  vi.useFakeTimers()
  const state: PeerRoom = { ...owner, easyTier: 'connecting' }
  const kernel = api({ state, signals: [], outgoing: [] })
  const update = vi.fn()
  const close = openPeerLink(kernel, state, update, vi.fn())
  try {
    await vi.advanceTimersByTimeAsync(250)
    expect(update).toHaveBeenLastCalledWith(expect.anything(), 'connecting')
    expect(Connection.all).toHaveLength(0)
    state.easyTier = 'fallback'
    await vi.advanceTimersByTimeAsync(500)
    expect(Connection.all).toHaveLength(1)
    expect(kernel.peerRelay).not.toHaveBeenCalled()
  } finally {
    close()
    vi.useRealTimers()
  }
})

it('shows a connected EasyTier room as direct without starting an ICE exchange', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  const state: PeerRoom = { ...owner, phase: 'connected', easyTier: 'connected' }
  const kernel = api({ state, signals: [], outgoing: [] })
  const update = vi.fn()
  const close = openPeerLink(kernel, state, update, vi.fn())
  try {
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(expect.anything(), 'direct'))
    expect(Connection.all).toHaveLength(0)
  } finally {
    close()
  }
})

it('keeps an approved member waiting for the owner offer', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  const member = { ...owner, owner: false }
  const kernel = api({ state: member, signals: [], outgoing: [] })
  const close = openPeerLink(kernel, member, vi.fn(), vi.fn())

  await vi.waitFor(() => expect(kernel.peerPoll).toHaveBeenCalled())
  expect(Connection.all).toEqual([])
  expect(kernel.peerSignal).not.toHaveBeenCalled()
  close()
})

it('does not send a pause after an explicit room close', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  const kernel = api({ state: { ...owner, owner: false }, signals: [], outgoing: [] })
  const close = openPeerLink(kernel, { ...owner, owner: false }, vi.fn(), vi.fn())
  await vi.waitFor(() => expect(kernel.peerPoll).toHaveBeenCalled())
  close()
  expect(kernel.peerPause).not.toHaveBeenCalled()
})

it('pauses instead of replaying a poll whose response may have lost ordered frames', async () => {
  const kernel = api({ state: owner, signals: [], outgoing: ['edit'] })
  vi.mocked(kernel.peerPoll).mockRejectedValueOnce(new Error('temporary network'))
  const update = vi.fn()
  const lost = vi.fn()
  const close = openPeerLink(kernel, owner, update, lost)
  await vi.waitFor(() => expect(kernel.peerPause).toHaveBeenCalledWith(owner.room))
  expect(update).toHaveBeenLastCalledWith(expect.anything(), 'paused')
  expect(lost.mock.calls).toEqual([[new Error('temporary network')]])
  expect(kernel.peerPoll).toHaveBeenCalledTimes(1)
  close()
})

it('closes a verified connection on poll failure and drops queued and late frames', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  vi.useFakeTimers()
  const kernel = api({ state: owner, signals: [], outgoing: [] })
  const receiving = Promise.withResolvers<void>()
  vi.mocked(kernel.peerReceive).mockReturnValueOnce(receiving.promise)
  const update = vi.fn()
  const close = openPeerLink(kernel, owner, update, vi.fn())
  try {
    await vi.advanceTimersByTimeAsync(0)
    const peer = Connection.all[0]!
    const channel = peer.channels[0]!
    channel.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(update).toHaveBeenLastCalledWith(expect.anything(), 'direct')
    const send = (text: string) => channel.onmessage?.(new MessageEvent('message', { data: new TextEncoder().encode(text).buffer }))
    send('first')
    send('queued')
    vi.mocked(kernel.peerPoll).mockRejectedValueOnce(new Error('lost poll'))
    await vi.advanceTimersByTimeAsync(250)
    expect(peer.connectionState).toBe('closed')
    expect(update).toHaveBeenLastCalledWith(expect.anything(), 'paused')
    send('late')
    receiving.resolve()
    await vi.advanceTimersByTimeAsync(500)
    expect(vi.mocked(kernel.peerReceive).mock.calls).toEqual([[owner.room, 'first']])
    expect(kernel.peerPause).toHaveBeenCalledOnce()
    expect(kernel.peerPoll).toHaveBeenCalledTimes(2)
  } finally {
    close()
    vi.useRealTimers()
  }
})

it('lets a member obtain TURN credentials only to answer the owner relay offer', async () => {
  vi.stubGlobal('RTCPeerConnection', Connection)
  const member = { ...owner, owner: false }
  const kernel = api({
    state: member,
    signals: [{ generation: 2, transport: 'relay', kind: 'offer', value: JSON.stringify({ type: 'offer', sdp: 'relay' }) }],
    outgoing: [],
  })
  const close = openPeerLink(kernel, member, vi.fn(), vi.fn())

  await vi.waitFor(() => expect(kernel.peerRelay).toHaveBeenCalledWith(member.room))
  expect(Connection.all[0]?.configuration).toMatchObject({
    iceTransportPolicy: 'relay',
    iceServers: [{ urls: ['turns:turn.example.com:5349?transport=tcp'] }],
  })
  close()
})
