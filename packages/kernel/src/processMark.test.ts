import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { byPipe, system } from './processMark'

// The build job runs this file on Windows and macOS too, whose marks are other ones.

it('is of the process it names for as long as that runs', async () => {
  const program = `
    import { system } from ${JSON.stringify(new URL('./processMark.ts', import.meta.url).href)}
    console.log(await system.mark(process.pid))
    process.stdin.resume()
  `
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program], { stdio: ['pipe', 'pipe', 'inherit'] })
  onTestFinished(() => void child.kill('SIGKILL'))
  const pid = child.pid!
  const mark = String(await once(child.stdout, 'data')).trim()
  expect(mark).not.toBe('')
  expect(await system.is(pid, mark)).toBe(true)
  // On Windows a mark is a pipe that only its own process holds, so it tells of that one whatever pid stands beside it.
  expect(await system.is(pid, await system.mark(process.pid))).toBe(process.platform === 'win32')
  child.stdin.end()
  await once(child, 'exit')
  // Elsewhere than on Windows a process that is gone has no mark to compare: its lock is judged by its pid.
  expect(await system.is(pid, mark)).toBe(process.platform === 'win32' ? false : null)
})

it('is on Windows a pipe, never an address a lock made up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-mark-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const pipes = byPipe(process.platform === 'win32' ? undefined : (mark) => join(dir, mark))
  const mark = await pipes.mark(process.pid)
  expect(await pipes.is(process.pid, mark)).toBe(true)
  expect(await pipes.is(process.pid, randomUUID())).toBe(false)
  expect(await pipes.is(process.pid, `../${mark}`)).toBeNull()
})
