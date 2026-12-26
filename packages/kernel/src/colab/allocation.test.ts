import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ColabWait } from '../shared/calls/colab'
import { acquireGpu } from './allocation'
import { ColabCommandError } from './cli'

const full = () => new ColabCommandError('full', 'create')
const gpu = 'T4'
beforeEach(() => {
  vi.useFakeTimers({ now: 0 })
})
afterEach(() => {
  vi.useRealTimers()
})

it('waits for the chosen time and backs off only between refused allocations', async () => {
  const at: number[] = []
  let shown: ColabWait | undefined
  const result = acquireGpu(
    'job',
    'task',
    { gpu, startAt: 90_000 },
    new AbortController().signal,
    (s) => (shown = s),
    async () => {
      at.push(Date.now())
      if (at.length < 7) throw full()
      return 'image'
    },
  )
  await vi.advanceTimersByTimeAsync(89_999)
  expect(at).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(shown).toMatchObject({ attempt: 1, nextAt: 95_000, until: 90_000 + 86_400_000 })
  await vi.advanceTimersByTimeAsync(4_999)
  expect(at).toEqual([90_000])
  await vi.runAllTimersAsync()
  expect(await result).toBe('image')
  expect(at).toEqual([90_000, 95_000, 125_000, 185_000, 305_000, 605_000, 905_000])
  expect(shown).toBeUndefined()
})

it.each([
  ['automatic backoff', undefined, 86_315_000],
  ['a fixed interval ending at the deadline', 43_200, 43_200_000],
  ['a fixed interval extending past the deadline', 50_000, 50_000_000],
] as const)('does not place another request at the end of the allocation window with %s', async (_, retrySeconds, last) => {
  const times: number[] = []
  const done = acquireGpu('id', 'reserve', { gpu, retrySeconds }, new AbortController().signal, vi.fn(), async () => {
    times.push(Date.now())
    throw full()
  })
  const failed = expect(done).rejects.toThrow('24 小时')
  await vi.runAllTimersAsync()
  await failed
  expect(times.at(-1)).toBe(last)
  expect(Date.now()).toBe(86_400_000)
})

it.each(['busy', 'terms', 'offline', 'quota', 'login', 'failed'] as const)('does not resubmit an allocation after %s', async (why) => {
  const error = new ColabCommandError(why, 'create')
  const run = vi.fn(async () => {
    throw error
  })
  await expect(acquireGpu('id', 'task', { gpu }, new AbortController().signal, vi.fn(), run)).rejects.toBe(error)
  expect(run).toHaveBeenCalledOnce()
})

it('does not replay an allocated job even if the same error escapes later', async () => {
  const run = vi.fn(async (_check: () => void, allocated: () => void) => {
    allocated()
    throw full()
  })
  await expect(acquireGpu('id', 'task', { gpu }, new AbortController().signal, vi.fn(), run)).rejects.toThrow('GPU')
  expect(run).toHaveBeenCalledOnce()
})

it('cancels the outstanding timer without a last attempt', async () => {
  const controller = new AbortController()
  const run = vi.fn(async () => {
    throw full()
  })
  const done = acquireGpu('id', 'reserve', { gpu }, controller.signal, vi.fn(), run)
  await vi.advanceTimersByTimeAsync(4_999)
  controller.abort()
  await expect(done).rejects.toBe(controller.signal.reason)
  await vi.runAllTimersAsync()
  expect(run).toHaveBeenCalledOnce()
})
