import type { Session } from '@picreation/kernel/shared/api'
import type { DiskInfo, JoinInfo } from '@picreation/kernel/shared/gateway'
import { afterEach, expect, it, vi } from 'vitest'
import { pageAsks, visibleAsks } from './ask/asks'
import { client } from './bridge'
import { followGateway, gateway } from './gateway'
import { Store } from './store'

/** The gateway's one event stream as the page opened it: `send` delivers an event on a channel to it. */
const stream = vi.hoisted(() => {
  // A page in a browser, which has no shell; the page's modules read the window at import.
  vi.stubGlobal('window', {})
  const listeners = new Map<string, ((event: { data: string }) => void)[]>()
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener(channel: string, listener: (event: { data: string }) => void) {
        listeners.set(channel, [...(listeners.get(channel) ?? []), listener])
      }
    },
  )
  return {
    send: (channel: string, payload: unknown) => {
      for (const listener of listeners.get(channel) ?? []) listener({ data: JSON.stringify(payload) })
    },
    reset: () => listeners.clear(),
  }
})

afterEach(() => {
  vi.useRealTimers()
  stream.reset()
})

const NOW = 1_000_000
const JOIN: JoinInfo = { id: 'j1', name: '平板', kind: 'browser', address: '10.0.0.2', at: NOW, expiresAt: NOW + 300_000 }
const DISK: DiskInfo = { free: 50e9, total: 500e9, floor: 25e9, low: false }

/** A page of a member on a server that follows its gateway, whose `server.disk` answers `disk`. */
async function page(disk: Promise<DiskInfo> = Promise.resolve(DISK)) {
  vi.useFakeTimers({ now: NOW })
  vi.spyOn(gateway, 'server.disk').mockReturnValue(disk)
  const session = { runs: [], asks: [], principal: { scopes: ['view', 'edit', 'run', 'own'] }, server: { name: '机房', role: 'member' } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  followGateway(store)
  await vi.advanceTimersByTimeAsync(0)
  const asked = () => visibleAsks(pageAsks(store.state.asks, store.state.joins), client).map((a) => a.title)
  return { store, asked }
}

it('asks about a device joining until another page of the person answered it', async () => {
  const { asked } = await page()
  stream.send('join', JOIN)
  expect(asked()).toEqual(['平板 想加入'])
  stream.send('joinEnded', 'j1')
  expect(asked()).toEqual([])
})

it('stops asking about a join once it stopped waiting, though the gateway told no one', async () => {
  const { asked } = await page()
  stream.send('join', JOIN)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(asked()).toEqual([])
})

it('keeps the disk the stream told over an older one read before it', async () => {
  const read = Promise.withResolvers<DiskInfo>()
  const { store } = await page(read.promise)
  stream.send('server', { ...DISK, low: true })
  read.resolve(DISK)
  await vi.advanceTimersByTimeAsync(0)
  expect(store.state.serverDisk?.low).toBe(true)
})
