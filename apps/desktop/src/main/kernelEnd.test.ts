import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { endKernel } from './kernelEnd'

afterEach(() => void vi.useRealTimers())

/** A kernel that does `then` with each message, once it said that it listens for them. */
async function kernel(then: string) {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-end-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'kernel.mjs'), `process.on('message', (message) => ${then}); process.send('listens')`)
  const child = fork(join(dir, 'kernel.mjs'))
  onTestFinished(() => void child.kill('SIGKILL'))
  await once(child, 'message')
  return child
}

it.each([
  ['that is starting after 10 s', false, 10_000],
  ['that runs after 45 s, as its own stop may take 40 s', true, 45_000],
])('kills a kernel %s when it does not stop', async (_, runs, after) => {
  const child = await kernel('undefined')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const log = vi.fn()
  const ended = endKernel(child, runs, log)
  vi.advanceTimersByTime(after - 1)
  expect(child.killed).toBe(false)
  vi.advanceTimersByTime(1)
  await ended
  expect(child.signalCode).toBe('SIGKILL')
  expect(log).toHaveBeenCalledOnce()
})

it('finishes quitting when the kernel has already exited before the stop request', async () => {
  const child = await kernel('process.exit(0)')
  const exited = once(child, 'exit')
  child.send('leave')
  await exited
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const stopped = endKernel(child, true, () => undefined)
  expect(vi.getTimerCount()).toBe(0)
  await stopped
})

it('leaves a kernel that stops to end by itself', async () => {
  const child = await kernel("message.type === 'shutdown' && process.exit(0)")
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await endKernel(child, true, () => undefined)
  expect([child.exitCode, vi.getTimerCount()]).toEqual([0, 0])
})
