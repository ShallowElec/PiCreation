import { expect, it, vi } from 'vitest'
import { StepWriter, type Sending } from './stepWriter'

it('sends words after their 300 ms pause as one visit', async () => {
  vi.useFakeTimers()
  const put = vi.fn().mockResolvedValue(true)
  const sending: Sending = { last: Promise.resolve() }
  const writer = new StepWriter(sending, put)
  writer.type({ text: '一' })
  await vi.advanceTimersByTimeAsync(200)
  writer.type({ text: '一束光' })
  await vi.advanceTimersByTimeAsync(300)
  await sending.last
  expect(put).toHaveBeenCalledOnce()
  expect(put.mock.calls[0]?.[0]).toEqual({ text: '一束光' })
  expect(put.mock.calls[0]?.[1]).toEqual(expect.any(String))
  vi.useRealTimers()
})
it('flushes words typed in the last 300 ms before a run', async () => {
  vi.useFakeTimers()
  const put = vi.fn().mockResolvedValue(true)
  const sending: Sending = { last: Promise.resolve() }
  const writer = new StepWriter(sending, put)
  writer.type({ text: '未等 300 ms' })
  await expect(writer.flush()).resolves.toBe(true)
  expect(put).toHaveBeenCalledWith({ text: '未等 300 ms' }, expect.any(String))
  vi.useRealTimers()
})
it('keeps failed writes visible and retries them on the next flush', async () => {
  const put = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const sending: Sending = { last: Promise.resolve() }
  const writer = new StepWriter(sending, put)
  writer.set({ text: '留下' })
  await sending.last
  expect(writer.patch()).toEqual({ text: '留下' })
  await expect(writer.flush()).resolves.toBe(true)
  expect(put).toHaveBeenCalledTimes(2)
})

it('groups three pauses in the same field into one visit and starts another after leaving it', async () => {
  vi.useFakeTimers()
  const visits: (string | undefined)[] = []
  const writer = new StepWriter({ last: Promise.resolve() }, async (_, visit) => {
    visits.push(visit)
    return true
  })
  for (const text of ['一', '一束', '一束光']) {
    writer.type({ text })
    await vi.advanceTimersByTimeAsync(300)
  }
  writer.leave()
  writer.type({ text: '月光' })
  await writer.flush()
  expect(visits).toEqual([visits[0], visits[0], visits[0], expect.any(String)])
  expect(visits[0]).not.toBe(visits[3])
  vi.useRealTimers()
})

it('a new selection can override an outstanding object request but a run waits for the stored mask', async () => {
  const put = vi.fn().mockResolvedValue(true)
  const sending: Sending = { last: Promise.resolve() }
  const writer = new StepWriter(sending, put)
  const object = Promise.withResolvers<void>()
  writer.wait(object.promise)
  writer.set({ mask: 'inverted' })
  await Promise.resolve()
  expect(put).toHaveBeenCalledWith({ mask: 'inverted' }, undefined)
  const done = vi.fn()
  const flushed = writer.flush().then(done)
  await sending.last
  expect(done).not.toHaveBeenCalled()
  object.resolve()
  await flushed
  expect(done).toHaveBeenCalledWith(true)
})
