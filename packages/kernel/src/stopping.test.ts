import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { stopAndExit } from './stopping'

describe('a stop', () => {
  const said: string[] = []
  const exit = vi.fn()
  const stopping = (last: Promise<void>, logged = Promise.resolve()) =>
    stopAndExit(
      async (next) => {
        next('the machines')
        await Promise.resolve()
        next('the downloads')
        await last
      },
      (message) => said.push(message),
      () => logged,
      exit,
    )

  beforeEach(() => {
    vi.useFakeTimers()
    said.length = 0
    exit.mockClear()
  })
  afterEach(() => void vi.useRealTimers())

  it('that never ends says every 10 s what it waits for, and after 40 s the process ends without it', async () => {
    void stopping(new Promise(() => undefined))
    await vi.advanceTimersByTimeAsync(39_999)
    expect(exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(said).toEqual([10, 20, 30, 40].map((s) => `still stopping after ${s} s, waiting for the downloads`))
  })

  it('that fails says at what, and the process ends', async () => {
    await stopping(Promise.reject(new Error('disk full')))
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(said).toEqual(['could not stop the downloads: Error: disk full'])
  })

  it.each<[string, () => Promise<void>, number]>([
    ['fails', () => Promise.reject(new Error('disk full')), 0],
    ['never ends', () => new Promise(() => undefined), 40_000],
  ])('that %s leaves the log a second at most to be written before the process ends', async (_, last, ms) => {
    void stopping(last(), new Promise(() => undefined))
    await vi.advanceTimersByTimeAsync(ms + 999)
    expect(exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
  })
})

it.skipIf(process.platform === 'win32')(
  'a kernel that stopped is gone, though one of its threads waits for a file that never opens',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'picreation-stopping-'))
    const file = join(dir, 'pipe')
    execFileSync('mkfifo', [file])
    const program = `
    import { open } from 'node:fs'
    import { stopAndExit } from ${JSON.stringify(new URL('./stopping.ts', import.meta.url).href)}
    open(${JSON.stringify(file)}, 'r', () => undefined)
    setImmediate(() => stopAndExit(async () => undefined, console.error, async () => undefined))
  `
    // With a channel, as a shell starts a kernel.
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    onTestFinished(() => {
      child.kill('SIGKILL')
      rmSync(dir, { recursive: true })
    })
    expect(await once(child, 'exit')).toEqual([null, 'SIGKILL'])
  },
)
