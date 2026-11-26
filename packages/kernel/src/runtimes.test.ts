import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { thisMachine } from './runtimes'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-runtimes-'))
})
afterEach(async () => {
  // The program outlives the kill it ignores, so the test ends it.
  const pid = await readFile(join(dir, 'pid'), 'utf8').catch(() => null)
  if (pid) {
    try {
      process.kill(Number(pid), 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  await rm(dir, { recursive: true, force: true })
})

describe('thisMachine', () => {
  it('rejects on time when a program does not exit when killed', async () => {
    // Stands in for nvidia-smi stuck in the kernel on a hung driver, which no signal ends.
    const stuck =
      "process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000)"
    const ran = thisMachine.run(process.execPath, ['-e', stuck], { env: { PID_FILE: join(dir, 'pid') }, timeout: 1_000, timedOut: 'late' })
    await expect(ran).rejects.toThrow('late')
  })
})
