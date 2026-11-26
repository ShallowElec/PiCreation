import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { LogLevel } from '@picreation/plugin-api'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Engine, EngineError, type EngineEvent } from './engine.ts'

/**
 * A moss-server as far as these tests need one: `slow` is answered only after the next request, `fail` with an error,
 * `generate` at once and then ended with a warning and a log line, `crash` by exiting, and `shutdown` by saying so on
 * stderr and leaving.
 */
const SERVER = `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let slow = null
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (method === 'slow') return void (slow = id)
  if (method === 'crash') process.exit(1)
  if (method === 'shutdown') {
    process.stderr.write('shutting down\\n')
    process.exit(0)
  }
  if (method === 'fail') send({ id, error: { code: 'busy', message: 'a job is running' } })
  else send({ id, result: { method } })
  if (slow !== null) send({ id: slow, result: { method: 'slow' } }), (slow = null)
  if (method === 'generate') {
    send({ event: 'log', id, level: 'warning', message: 'tier high falls back to q8' })
    send({ event: 'done', id, status: 'ok', warnings: ['an explicit denoise 1 without a mask ignores the image'] })
  }
})
`

let dir = ''
let server = ''
let lines: [string, LogLevel][] = []
let processes = localProcesses((line, level) => lines.push([line, level]))

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'moss-engine-'))
  server = join(dir, 'moss-server.cjs')
  await writeFile(server, SERVER)
  await chmod(server, 0o755)
})

afterEach(async () => {
  await processes.close()
  lines = []
  processes = localProcesses((line, level) => lines.push([line, level]))
})

afterAll(() => rm(dir, { recursive: true, force: true }))

const start = () => Engine.start(processes, server, (line, level) => lines.push([line, level]))

/** Starts a generation and resolves with the events it got, up to its `done`. */
function generate(engine: Engine, about?: string): Promise<EngineEvent[]> {
  const events: EngineEvent[] = []
  return new Promise((resolve) => {
    void engine.request(
      'generate',
      {},
      (event) => {
        events.push(event)
        if (event.event === 'done') resolve(events)
      },
      about,
    )
  })
}

describe('the engine', () => {
  it('matches answers to their requests by id, whatever order they come in', async () => {
    const engine = await start()
    const slow = engine.request('slow')
    const fast = engine.request('hello')
    expect(await Promise.all([slow, fast])).toEqual([{ method: 'slow' }, { method: 'hello' }])
  })

  it('rejects with the code the server answered with', async () => {
    const engine = await start()
    await expect(engine.request('fail')).rejects.toStrictEqual(new EngineError('busy', 'a job is running'))
  })

  it('logs the warnings a generation ends with as warnings, naming the picture', async () => {
    const engine = await start()
    await generate(engine, '"a lighthouse"')
    expect(lines).toContainEqual(['"a lighthouse": an explicit denoise 1 without a mask ignores the image', 'warn'])
  })

  it('passes the log events of a generation to the log', async () => {
    const engine = await start()
    await generate(engine)
    expect(lines).toContainEqual(['moss-server: tier high falls back to q8', 'warn'])
  })

  it('rejects what is pending and ends the generations listening when the server crashes', async () => {
    const engine = await start()
    const exited = new Promise<Error>((resolve) => (engine.onExit = resolve))
    const events: EngineEvent[] = []
    const pending = [engine.request('slow', {}, (event) => events.push(event)), engine.request('crash')]
    for (const request of pending) await expect(request).rejects.toThrow('moss-server 已退出（代码 1）')
    await exited
    expect(engine.alive).toBe(false)
    expect(events).toMatchObject([{ event: 'done', status: 'error', error: { code: 'exited' } }])
  })

  it('is asked to shut down when its plugin stops', async () => {
    const engine = await start()
    await processes.close()
    expect(engine.alive).toBe(false)
    expect(lines).toContainEqual(['moss-server: shutting down', 'info'])
  })
})
