import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RunState } from './shared/api'
import { throttleRuns } from './runsThrottle'

const running = (progress: number): RunState[] => [{ node: 'a', state: 'running', kind: 'generate', progress }]

let sent: RunState[][] = []
let report: (runs: RunState[]) => void
beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  report = throttleRuns((runs) => sent.push(runs))
})
afterEach(() => {
  vi.useRealTimers()
})

it('passes on at most 4 lists a second while a run only makes progress, the newest of each quarter', () => {
  report(running(0))
  // A local engine reporting every 10 ms for a second.
  for (let step = 1; step <= 100; step++) {
    vi.advanceTimersByTime(10)
    report(running(step / 100))
  }
  vi.advanceTimersByTime(250)
  expect(sent.length - 1).toBeLessThanOrEqual(4)
  expect(sent.at(-1)).toEqual(running(1))
})

it.each<[string, RunState[]]>([
  ['ends', []],
  ['fails', [{ node: 'a', state: 'failed', kind: 'generate', message: '显存不足' }]],
  ['is joined by a queued run', [...running(0.5), { node: 'b', state: 'queued', kind: 'generate' }]],
  ['comes to an edit step', [{ node: 'a', state: 'running', kind: 'steps', progress: 0, step: { id: 's', index: 0, count: 1 } }]],
  ['is stopping', [{ node: 'a', state: 'running', kind: 'generate', progress: 0.4, stopping: true }]],
  ['has an engine that does not answer', [{ node: 'a', state: 'running', kind: 'generate', progress: 0.4, unanswered: true }]],
  ['gets a cost', [{ node: 'a', state: 'running', kind: 'generate', progress: 0.5, cost: { amount: 0.5, currency: 'CNY' } }]],
])('passes on at once, without waiting for held progress, a list in which a run %s', (_, next) => {
  report(running(0))
  report(running(0.4))
  report(next)
  expect(sent).toEqual([running(0), next])
  vi.advanceTimersByTime(1000)
  expect(sent).toHaveLength(2)
})
