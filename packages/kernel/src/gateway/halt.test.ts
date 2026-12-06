// The worker here is a fake that records the calls it is asked to make: nothing in these tests can shut anything down.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { IdleState } from '../shared/calls/worker'
import { HaltRule, readGatewayFile, type GatewayFile } from './halt'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

let calls: { name: string; args: unknown[]; at: number }[]
let closing: number[]
let rule: HaltRule | undefined

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000 * HOUR })
  calls = []
  closing = []
})
afterEach(() => {
  rule?.close()
  vi.useRealTimers()
})

/** A rule for a machine that booted `upMs` ago, with `settings`; its worker answers every call at once. */
async function started(settings: GatewayFile, upMs = 0): Promise<HaltRule> {
  rule = new HaltRule({
    settings,
    call: async <T>(name: string, args: unknown[]) => {
      calls.push({ name, args, at: Date.now() })
      return (name === 'workerHello' ? { bootedAt: Date.now() - upMs, now: Date.now() } : null) as T
    },
    now: Date.now,
    closing: (at) => closing.push(at),
    log: () => undefined,
  })
  await rule.start()
  return rule
}

const named = (name: string) => calls.filter((call) => call.name === name)

it('closes the queue and tells the pages five minutes before the cost cap, then asks the worker once to shut down', async () => {
  const start = Date.now()
  // 2 an hour, a cap of 3: an hour and a half, half an hour of which went before the gateway started.
  await started({ haltAllowed: true, rate: { amount: 2, currency: 'CNY' }, cap: { amount: 3, currency: 'CNY' } }, 30 * MINUTE)
  const capAt = start + HOUR

  await vi.advanceTimersByTimeAsync(HOUR - 5 * MINUTE - 1)
  expect([named('queueClose'), closing]).toEqual([[], []])
  await vi.advanceTimersByTimeAsync(1)
  expect(named('queueClose').map((call) => call.at)).toEqual([capAt - 5 * MINUTE])
  expect(closing).toEqual([capAt])
  expect(named('idleShutdown')).toEqual([])
  await vi.advanceTimersByTimeAsync(10 * HOUR)
  expect(named('idleShutdown').map((call) => call.at)).toEqual([capAt])
  expect(named('idleSettings').map((call) => call.args)).toEqual([[{ shutdown: true, minutes: 15 }]])
})

it('leaves a machine whose owner turned idle shutdown off on while idle, shutting it down at its cap alone', async () => {
  const start = Date.now()
  await started({ haltAllowed: true, cap: { hours: 2 }, idleMinutes: 20, idleShutdown: false })

  await vi.advanceTimersByTimeAsync(3 * HOUR)

  expect(named('idleSettings').map((call) => call.args)).toEqual([[{ shutdown: false, minutes: 20 }]])
  expect(named('idleShutdown').map((call) => call.at)).toEqual([start + 2 * HOUR])
})

it('puts off the idle shutdown while pages make calls, telling the worker at most once a minute', async () => {
  const idle = await started({ haltAllowed: true, idleMinutes: 15 })
  idle.heard({ since: Date.now(), shutdownAt: Date.now() + 15 * MINUTE } satisfies IdleState)

  for (let second = 0; second < 150; second += 10) {
    idle.activity()
    await vi.advanceTimersByTimeAsync(10_000)
  }

  // Each a minute after the last, keeping the machine on 15 minutes from then.
  expect(named('idleKeep').map((call) => call.args)).toEqual([[1], [1]])
})

it('refuses a gateway.json whose cap is in another currency than the rate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-halt-'))
  try {
    const settings = { haltAllowed: true, rate: { amount: 2, currency: 'CNY' }, cap: { amount: 3, currency: 'USD' } }
    await writeFile(join(dir, 'gateway.json'), JSON.stringify(settings))
    await expect(readGatewayFile(dir)).rejects.toThrow('different currencies')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
