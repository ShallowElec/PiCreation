import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LogLevel } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Server, ServerError, stderrLevel, type ServerEvent } from './server.ts'

/**
 * A diffusers server that answers `generate` with two steps of progress and a seed, `oom` with an out-of-memory error,
 * `crash` by exiting, and `hangUp` by closing its stdin while it lives on, then taking a moment to die when killed,
 * noting in FAKE_ENDED that it did; it writes a line to stderr as Python's
 * warnings do, and one to stdout as a library that prints would.
 */
const FAKE = `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
process.stderr.write('UserWarning: the fake server is starting\\n')
process.stdout.write('a library printing\\n')
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (method === 'generate') {
    for (const step of [1, 2]) send({ id, event: 'progress', phase: 'sample', step, steps: 2 })
    send({ id, result: { seed: 7, width: 512, height: 512 } })
  }
  if (method === 'oom') send({ id, error: { code: 'out_of_memory', message: 'CUDA out of memory' } })
  if (method === 'crash') process.exit(3)
  if (method === 'hangUp') {
    process.stdin.destroy()
    require('node:fs').closeSync(0)
    setInterval(() => {}, 1000)
    process.on('SIGTERM', () =>
      setTimeout(() => {
        require('node:fs').writeFileSync(process.env.FAKE_ENDED, '')
        process.exit(0)
      }, 200),
    )
    process.stderr.write('hung up\\n')
  }
  if (method === 'shutdown') { send({ id, result: {} }); process.exit(0) }
})
`

let dir = ''
let fake = ''

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'diffusers-server-'))
  fake = join(dir, 'server.cjs')
  await writeFile(fake, FAKE)
  await chmod(fake, 0o755)
})

afterAll(() => rm(dir, { recursive: true, force: true }))

const start = (log: (line: string, level: LogLevel) => void = () => {}) => new Server(fake, [], process.env, log)

describe('the diffusers server', () => {
  it('passes a request its events, then resolves with the answer', async () => {
    const server = start()
    const events: ServerEvent[] = []
    const made = await server.request('generate', {}, (event) => events.push(event))
    await server.stop()
    expect(events.map((e) => e['step'])).toEqual([1, 2])
    expect(made).toEqual({ seed: 7, width: 512, height: 512 })
  })

  it('rejects with the code the server gave', async () => {
    const server = start()
    const failed = await server.request('oom').catch((error: unknown) => error)
    await server.stop()
    expect(failed).toBeInstanceOf(ServerError)
    expect((failed as ServerError).code).toBe('out_of_memory')
  })

  it('rejects what is waiting when the process exits', async () => {
    const server = start()
    await expect(server.request('crash')).rejects.toThrow('引擎已退出（代码 3）')
    expect(server.alive).toBe(false)
  })

  it('rejects, and kills the process, when it can no longer write to it', async () => {
    let hungUp = () => {}
    const closed = new Promise<void>((resolve) => (hungUp = resolve))
    const server = start((line) => line.includes('hung up') && hungUp())
    void server.request('hangUp').catch(() => undefined)
    await closed
    await expect(server.request('generate')).rejects.toThrow('引擎已退出')
    expect(server.alive).toBe(false)
  })

  it('stops only once a server it could no longer write to has ended', async () => {
    process.env['FAKE_ENDED'] = join(dir, 'ended')
    let hungUp = () => {}
    const closed = new Promise<void>((resolve) => (hungUp = resolve))
    const server = start((line) => line.includes('hung up') && hungUp())
    void server.request('hangUp').catch(() => undefined)
    await closed
    await server.request('generate').catch(() => undefined)
    await server.stop()
    await expect(access(join(dir, 'ended'))).resolves.toBeUndefined()
  })

  it('writes its stderr, and anything on stdout that is not the protocol, to the log', async () => {
    const lines: [string, LogLevel][] = []
    const server = start((line, level) => lines.push([line, level]))
    await server.request('generate')
    await server.stop()
    expect(lines).toContainEqual(['diffusers: UserWarning: the fake server is starting', 'warn'])
    expect(lines).toContainEqual(['diffusers: a library printing', 'warn'])
  })

  it.each<[string, LogLevel]>([
    ['Traceback (most recent call last):', 'error'],
    ['torch.OutOfMemoryError: CUDA out of memory.', 'error'],
    ['FutureWarning: `torch_dtype` is deprecated', 'warn'],
    ['loaded 6.5 GB of weights on the GPU (14.2 GB free)', 'info'],
  ])('reads "%s" on stderr as %s', (line, level) => {
    expect(stderrLevel(line)).toBe(level)
  })
})
