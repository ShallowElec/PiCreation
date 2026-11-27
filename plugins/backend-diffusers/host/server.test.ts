import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Server, ServerError, type ServerEvent } from './server.ts'

/**
 * The environment's Python as a diffusers server: `slow` is answered only after the next request, `generate` with two
 * steps of progress and then a seed, `oom` with an out-of-memory error, and `shutdown` by noting which request asked in
 * `shutdown` beside it, then leaving as server.py does.
 */
const FAKE = `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let slow = null
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (method === 'slow') return void (slow = id)
  if (method === 'generate') {
    for (const step of [1, 2]) send({ id, event: 'progress', phase: 'sample', step, steps: 2 })
    send({ id, result: { seed: 7 } })
  }
  if (method === 'oom') send({ id, error: { code: 'out_of_memory', message: 'CUDA out of memory' } })
  if (method === 'shutdown') {
    require('node:fs').writeFileSync(require('node:path').join(__dirname, 'shutdown'), JSON.stringify(id))
    send({ id, result: {} })
    process.exit(0)
  }
  if (slow !== null) send({ id: slow, result: { method: 'slow' } }), (slow = null)
})
`

let dir = ''
let python = ''
let processes = localProcesses(() => {})

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'diffusers-server-'))
  python = join(dir, 'python')
  await writeFile(python, FAKE)
  await chmod(python, 0o755)
})

afterEach(async () => {
  await processes.close()
  processes = localProcesses(() => {})
})

afterAll(() => rm(dir, { recursive: true, force: true }))

const start = () => Server.start(processes, python, dir)

describe('the diffusers server', () => {
  it('matches answers to their requests by id, and passes a request the events that carry its id', async () => {
    const server = await start()
    const events: ServerEvent[] = []
    const slow = server.request('slow')
    const made = server.request('generate', {}, (event) => events.push(event))
    expect(await Promise.all([slow, made])).toEqual([{ method: 'slow' }, { seed: 7 }])
    expect(events.map((e) => e['step'])).toEqual([1, 2])
  })

  it('rejects with the code the server gave', async () => {
    const server = await start()
    const failed = await server.request('oom').catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(ServerError)
    expect((failed as ServerError).code).toBe('out_of_memory')
  })

  it('stops by asking the server to leave, and resolves once it has', async () => {
    const server = await start()
    let ended = false
    server.onExit(() => (ended = true))
    await server.stop()
    expect(JSON.parse(await readFile(join(dir, 'shutdown'), 'utf8'))).toBe('shutdown')
    expect(ended).toBe(true)
  })
})
