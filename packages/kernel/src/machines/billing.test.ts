import type { Cost } from '@picreation/plugin-api'
import { expect, it } from 'vitest'
import type { LedgerEntry } from '../ledger'
import type { MachineCap } from '../shared/calls/machines'
import type { Spend } from '../spend'
import { INCREMENT_MS, MachineBilling, projectCharge, type Owed } from './billing'

const MINUTE = 60_000
const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })

/** Billing for 机房 at ¥6 an hour, on a clock the test moves, and the standing time it charged, to which project. */
function billing(cap?: MachineCap) {
  const clock = { now: 0 }
  const charged: { project: string | undefined; title: string; cost: Cost[] }[] = []
  const bill = new MachineBilling(
    {
      now: () => clock.now,
      upTo: () => clock.now,
      machine: () => ({ name: '机房', rate: yuan(6), ...(cap ? { cap } : {}) }),
      charge: async (project, spend) => void charged.push({ project, title: spend.title, cost: (await spend.spend()) ?? [] }),
      log: () => undefined,
    },
    '/projects/前一个',
  )
  return { bill, clock, charged }
}

it('charges standing time in increments to the project that last ran something on the machine', async () => {
  const { bill, clock, charged } = billing()
  bill.begin()
  clock.now = INCREMENT_MS
  await bill.settle()
  bill.runStarted()
  clock.now += 10 * MINUTE
  bill.runEnded(6 * 60, '/projects/海边')
  clock.now += 5 * MINUTE
  await bill.end()
  // ¥6 an hour: 15 idle minutes, then the 4 minutes of the run off the GPU and 5 idle ones.
  expect(charged).toEqual([
    { project: '/projects/前一个', title: '机房 空闲和准备', cost: [yuan(1.5)] },
    { project: '/projects/海边', title: '机房 空闲和准备', cost: [yuan(0.9)] },
  ])
})

it('counts a run’s time on the GPU as the run’s, and its time under way as standing time only once it ended', () => {
  const { bill, clock } = billing()
  bill.begin()
  clock.now = 5 * MINUTE
  bill.runStarted()
  clock.now = 20 * MINUTE
  expect(bill.info()).toEqual({ startedAt: 0, runSeconds: 0, standingSeconds: 300, cost: yuan(2) })
  bill.runEnded(600, undefined)
  expect(bill.info()).toEqual({ startedAt: 0, runSeconds: 600, standingSeconds: 600, cost: yuan(2) })
})

it.each<[string, MachineCap, number, string | null]>([
  ['money, below it', yuan(3), 29 * MINUTE, null],
  ['money, at it', yuan(3), 30 * MINUTE, '机房 已到花费上限（¥3.00）'],
  ['hours, at them', { hours: 1 }, 60 * MINUTE, '机房 已到时长上限（1 小时）'],
])('refuses new runs at the cap in %s', (_, cap, at, refused) => {
  const { bill, clock } = billing(cap)
  bill.begin()
  clock.now = at
  expect(bill.capped()).toBe(refused)
})

/** Charging through `projectCharge` with project `open` open and a closed project at `/projects/旧`. */
function charging(open: string | undefined) {
  const gated: string[] = []
  const written: LedgerEntry[] = []
  const charge = projectCharge({
    open: () => open,
    gate: async (spend) => void gated.push(spend.title),
    ledger: async (dir) => (dir === '/projects/旧' ? { add: async (entry) => void written.push(entry) } : null),
  })
  return { charge, gated, written }
}

const standing: Spend = { kind: 'spend', title: '机房 空闲和准备', estimate: async () => [], spend: async () => [yuan(1)] }

const entry = { actor: 'user', kind: 'tool', title: '机房 空闲和准备', cost: [yuan(1)], estimated: false }

it.each([
  ['through the gate when the project is open', '/projects/海边', ['机房 空闲和准备'], []],
  ['in the ledger of the project when it is closed', '/projects/旧', [], [expect.objectContaining(entry)]],
  ['to the open project when the last one is gone', '/projects/删了', ['机房 空闲和准备'], []],
])('charges standing time %s', async (_, project, gated, written) => {
  const c = charging('/projects/海边')
  await c.charge(project, standing)
  expect(c.gated).toEqual(gated)
  expect(c.written).toEqual(written)
})

it.each<[string, (bill: MachineBilling) => Promise<void>, number]>([
  ['during a session', (bill) => bill.settle(), 3],
  ['at its end', (bill) => bill.end(), 1.5],
  ['at the end of the session before', (bill) => bill.end().then(() => bill.begin()), 3],
])('keeps standing time it could not charge %s, as with no project open, and charges it once, the next time', async (_, refused, owed) => {
  const clock = { now: 0 }
  const charged: Cost[][] = []
  let open = false
  const bill = new MachineBilling({
    now: () => clock.now,
    upTo: () => clock.now,
    machine: () => ({ name: '机房', rate: yuan(6) }),
    charge: projectCharge({
      open: () => (open ? '/projects/海边' : undefined),
      gate: async (spend) => void charged.push((await spend.spend()) ?? []),
      ledger: async () => null,
    }),
    log: () => undefined,
  })
  bill.begin()
  clock.now = INCREMENT_MS
  await refused(bill)
  open = true
  clock.now = 2 * INCREMENT_MS
  await bill.settle()
  await bill.settle()
  expect(charged).toEqual([[yuan(owed)]])
})

it.each<[string, (bill: MachineBilling) => Promise<void>]>([
  ['during a session', (bill) => bill.settle()],
  ['at its end', (bill) => bill.end()],
])('charges what it could not %s to the project of then, at the price of then, also once the kernel started again', async (_, refused) => {
  const clock = { now: 0 }
  let rate = yuan(3)
  let full = true
  const charged: [string | undefined, Cost[]][] = []
  const deps = {
    now: () => clock.now,
    upTo: () => clock.now,
    machine: () => ({ name: '机房', rate }),
    charge: async (project: string | undefined, spend: Spend) => {
      if (full) throw new Error('ENOSPC')
      charged.push([project, (await spend.spend()) ?? []])
    },
    log: () => undefined,
  }
  const before = new MachineBilling(deps, '/projects/甲')
  before.begin()
  clock.now = 60 * MINUTE
  await refused(before)
  // As the machine's record keeps it, which is JSON.
  const owed = JSON.parse(JSON.stringify(before.owed)) as Owed[]
  const bill = new MachineBilling(deps, before.project, before.snapshot() ?? undefined, owed)
  full = false
  rate = yuan(6)
  bill.begin()
  bill.runStarted()
  bill.runEnded(0, '/projects/乙')
  clock.now += 30 * MINUTE
  await bill.settle()
  await bill.settle()
  expect(charged).toEqual([
    ['/projects/甲', [yuan(3)]],
    ['/projects/乙', [yuan(3)]],
  ])
})
