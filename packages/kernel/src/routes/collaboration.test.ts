import { randomUUID } from 'node:crypto'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { stun } from '../collaboration/trust'
import type { PeerRoom, PeerUpdate } from '../shared/calls/collaboration'
import { collaborationRoutes } from './collaboration'

const fake = vi.hoisted(() => {
  const rooms: FakeRoom[] = []
  let number = 0
  class FakeRoom {
    readonly state: PeerRoom
    readonly caller?: string
    leave = vi.fn(async () => {})
    pause = vi.fn((reason?: string) => {
      this.state.phase = 'paused'
      if (reason) this.state.error = reason
    })
    constructor({ state, caller }: { state: PeerRoom; caller?: string }) {
      this.state = state
      this.caller = caller
      rooms.push(this)
    }
    work<T>(task: () => Promise<T>) {
      return task()
    }
    poll = vi.fn((): Promise<PeerUpdate> => Promise.resolve({ state: this.state, signals: [], outgoing: [] }))
    approve = vi.fn()
    channel = vi.fn()
    ready = vi.fn()
    sync = vi.fn()
  }
  const vault = {
    read: () => ({ preferences: { enabled: 'yes', origin: 'https://collab.example.test', tls: 'pin', serviceId: randomUUID() } }),
    change: vi.fn(async () => {}),
  }
  const api = {
    creator: vi.fn(() => ({ credential: 'test-grant' })),
    identity: vi.fn(async () => ({ publicKey: 'owner' })),
    hello: vi.fn(async () => {}),
    createRoom: vi.fn(async () => ({ room: `${++number}`.padStart(8, '0') + '-0000-4000-8000-000000000000' })),
    invite: vi.fn(async () => 'invite'),
    close: vi.fn(async () => {}),
  }
  return {
    rooms,
    FakeRoom,
    vault,
    api,
    reset: () => {
      rooms.length = 0
      number = 0
      api.createRoom.mockClear()
    },
  }
})

vi.mock('../collaboration/room', () => ({ Room: fake.FakeRoom }))
vi.mock('../collaboration/storage', () => ({ collaborationVault: async () => fake.vault, projectKey: async () => 'project' }))
vi.mock('../collaboration/trust', () => ({
  checkService: vi.fn(),
  fingerprint: vi.fn(),
  inspect: vi.fn(),
  inviteLink: vi.fn((_service: unknown, room: string) => `invite:${room}`),
  pinned: vi.fn(() => fake.api),
  stun: vi.fn(async () => ({})),
}))
vi.mock('../collaboration/client', () => ({
  CollaborationClient: class {
    constructor() {
      return fake.api
    }
  },
  verifyCode: vi.fn(),
}))

const caller = { client: 'desktop' }

function serve(current?: () => unknown) {
  const project = { project: { dir: '/projects/one' } }
  return collaborationRoutes(
    { current: current ?? (() => project), dataDir: '/data', proxy: () => '' } as never,
    { present: () => true } as never,
    {} as never,
  )
}

beforeEach(() => fake.reset())

it('refuses an expired grant before asking the service to create a room', async () => {
  const routes = serve()
  fake.api.creator.mockImplementationOnce(() => {
    throw new Error('建房授权已过期')
  })

  await expect(routes.handlers.peerHost('edit', caller)).rejects.toThrow('建房授权已过期')
  expect(fake.api.createRoom).not.toHaveBeenCalled()
  expect(fake.rooms).toHaveLength(0)
})

it('keeps independently invited members in separate owner rooms', async () => {
  const routes = serve()
  const first = await routes.handlers.peerHost('edit', caller)
  const second = await routes.handlers.peerHost('view', caller)

  expect(first.room).not.toBe(second.room)
  expect(fake.rooms).toHaveLength(2)

  await routes.handlers.peerLeave(first.room, caller)
  expect(fake.rooms[0]?.leave).toHaveBeenCalledOnce()
  await expect(routes.handlers.peerPoll(second.room, caller)).resolves.toMatchObject({ state: { room: second.room } })
})

it('ends every room that belongs to a disconnected desktop', async () => {
  const routes = serve()
  await routes.handlers.peerHost('edit', caller)
  await routes.handlers.peerHost('edit', caller)

  await routes.disconnected('desktop')

  expect(fake.rooms.every((room) => room.leave.mock.calls.length === 1)).toBe(true)
})

it('waits no more than 5 s, as the kernel closes, for a service that does not answer', async () => {
  const routes = serve()
  await routes.handlers.peerHost('edit', caller)
  fake.rooms[0]?.leave.mockReturnValue(new Promise(() => undefined))
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())

  const closed = vi.fn()
  void routes.close().then(closed)
  await vi.advanceTimersByTimeAsync(5_000)

  expect(closed).toHaveBeenCalledOnce()
})

it('closes a new invitation if the owner switches projects during address resolution', async () => {
  let project = { project: { dir: '/projects/one' } }
  const routes = serve(() => project)
  vi.mocked(stun).mockImplementationOnce(async () => {
    project = { project: { dir: '/projects/two' } }
    return {}
  })
  fake.api.close.mockClear()
  await expect(routes.handlers.peerHost('view', caller)).rejects.toThrow('项目已切换')
  expect(fake.api.close).toHaveBeenCalledOnce()
  expect(fake.rooms).toHaveLength(0)
})

it('does not let another desktop address an owner room', async () => {
  const routes = serve()
  const room = await routes.handlers.peerHost('edit', caller)

  expect(() => routes.handlers.peerPoll(room.room, { client: 'other' })).toThrow('协作已结束')
  expect(fake.rooms[0]?.poll).not.toHaveBeenCalled()
})

it('pauses old owner rooms instead of hosting a different project through them', async () => {
  const first = { project: { dir: '/projects/one' } }
  const second = { project: { dir: '/projects/two' } }
  let project = first
  const routes = serve(() => project)
  await routes.handlers.peerHost('edit', caller)
  project = second

  await expect(routes.handlers.peerHost('edit', caller)).rejects.toThrow('项目已切换')
  expect(fake.rooms[0]?.pause).toHaveBeenCalledWith('项目已切换')
})
