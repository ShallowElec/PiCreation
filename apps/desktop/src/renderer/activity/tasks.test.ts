import type { ActivityView } from '@picreation/kernel/shared/activity'
import { describe, expect, it } from 'vitest'
import { costOf, stepOf, stepsOf, tasksOf, wasUndone } from './tasks'

const MIN = 60_000
let made = 0
const entry = (at: number, more: Partial<ActivityView> = {}): ActivityView => ({
  id: `e${++made}`,
  at: at * MIN,
  kind: 'tool',
  actor: 'external:codex',
  title: '移动',
  outcome: 'done',
  ...more,
})
const change = { changes: [{ node: 'p', field: 'position' }] }
const grouped = (entries: ActivityView[]) => tasksOf(entries).map((t) => t.entries.map((e) => entries.indexOf(e)))

describe('tasksOf', () => {
  it('ends a task after ten quiet minutes, counted from when its last step ended', () => {
    expect(grouped([entry(0, { ms: 5 * MIN }), entry(14), entry(25)])).toEqual([[2], [0, 1]])
  })

  it('keeps what two did at the same time apart', () => {
    expect(grouped([entry(0), entry(1, { actor: 'user' }), entry(2), entry(3, { actor: 'user' })])).toEqual([
      [1, 3],
      [0, 2],
    ])
  })

  it('keeps a task its agent named together, however long it is quiet, with what comes after it apart', () => {
    const named = { turn: 't', task: '配齐画面' }
    expect(grouped([entry(0, named), entry(40, named), entry(41)])).toEqual([[2], [0, 1]])
  })

  it('puts a run with the call that started it, though it started long after', () => {
    const call = entry(0)
    expect(grouped([call, entry(30, { kind: 'run', of: [call.id] })])).toEqual([[0, 1]])
  })
})

it('counts looking several times in a row as one step, and not a look that failed', () => {
  const look = { effect: 'read' as const }
  const steps = stepsOf([entry(0, look), entry(1, look), entry(2, { ...look, outcome: 'failed' }), entry(3, look)])
  expect(steps.map((s) => s.looks)).toEqual([2, undefined, undefined])
})

it('tells a call that only started runs by those, with what it was asked for', () => {
  const call = entry(0, { effect: 'run', args: { items: ['p'] } })
  const run = entry(1, { kind: 'run', of: [call.id] })
  expect(stepsOf([call, run]).map((s) => [s.entry.id, s.entry.args])).toEqual([[run.id, call.args]])
})

it('calls a task undone only where no picture it made is left', () => {
  const undone = entry(0, { ...change, undone: true })
  expect(wasUndone({ id: 't', entries: [undone] })).toBe(true)
  expect(wasUndone({ id: 't', entries: [undone, entry(1, { ...change, kind: 'run' })] })).toBe(false)
})

it('counts what a call’s runs cost once, not with the call again', () => {
  const cost = [{ amount: 0.08, currency: 'USD' }]
  const call = entry(0, { cost })
  expect(costOf([call, entry(1, { kind: 'run', of: [call.id], cost }), entry(2, { cost })], {})).toEqual([
    { amount: 0.16, currency: 'USD' },
  ])
})

it('counts for a person who stopped an agent what they spent, not what its turn did', () => {
  const usd = (amount: number) => [{ amount, currency: 'USD' }]
  const stop = entry(1, { kind: 'agent', actor: 'user', turn: 't', title: '停止「Codex」' })
  expect(costOf([entry(0, { kind: 'run', actor: 'user', cost: usd(0.08) }), stop], { t: usd(1.5) })).toEqual(usd(0.08))
})

describe('stepOf', () => {
  const at = (id: number, rev: number) => ({ ...change, steps: [{ id, rev }] })
  it.each<[string, ActivityView[], ActivityView[], number | undefined]>([
    ['is the one step a task made', [entry(0, at(1, 3))], [entry(1, at(2, 4))], 3],
    ['has the revision last written by any entry of the step', [entry(0, at(1, 3)), entry(1, at(1, 6))], [], 6],
    ['is none for two steps, of which undo takes back one', [entry(0, at(1, 3)), entry(1, at(2, 4))], [], undefined],
    ['is none for an entry made in two', [entry(0, { ...change, steps: [...at(1, 3).steps, ...at(2, 4).steps] })], [], undefined],
    ['is none where another task wrote in the same step', [entry(0, at(1, 3))], [entry(1, at(1, 4))], undefined],
    ['is none for one undone already', [entry(0, { ...at(1, 3), undone: true })], [], undefined],
    ['is none for one from before the project was opened', [entry(0, change)], [], undefined],
  ])('%s', (_, mine, others, rev) => {
    expect(stepOf({ id: 't', entries: mine }, [...mine, ...others].reverse())).toBe(rev)
  })
})
