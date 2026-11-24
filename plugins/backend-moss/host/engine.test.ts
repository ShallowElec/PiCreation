import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LogLevel } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Engine, stderrLevel } from './engine.ts'

/** A moss-server that ends every generation at once with one warning, as the real one does for a denoise of 1 without a mask. */
const SERVER = `#!/usr/bin/env node
const lines = require('node:readline').createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
lines.on('line', (line) => {
  const { id, method } = JSON.parse(line)
  send({ id, result: {} })
  if (method === 'generate')
    send({ event: 'done', id, status: 'ok', warnings: ['an explicit denoise 1 without a mask ignores the image'] })
  if (method === 'shutdown') process.exit(0)
})
`

let dir = ''
let server = ''

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'moss-engine-'))
  server = join(dir, 'moss-server.cjs')
  await writeFile(server, SERVER)
  await chmod(server, 0o755)
})

afterAll(() => rm(dir, { recursive: true, force: true }))

describe('the engine', () => {
  it('logs the warnings a generation ends with as warnings, naming the picture', async () => {
    const lines: [string, LogLevel][] = []
    const engine = new Engine(server, (line, level) => lines.push([line, level]))
    await new Promise<void>((resolve) => void engine.request('generate', {}, (e) => e.event === 'done' && resolve(), '"a lighthouse"'))
    await engine.stop()
    expect(lines).toContainEqual(['"a lighthouse": an explicit denoise 1 without a mask ignores the image', 'warn'])
  })

  it.each<[string, LogLevel]>([
    ['warning: LoRA film: requantized on INT8 GEMMs', 'warn'],
    ['moss-server: cannot set up the protocol stream', 'error'],
    ['CUDA error: out of memory', 'error'],
    ['tier high: DiT resident, q8_fp8 attention', 'info'],
  ])('reads "%s" on stderr as %s', (line, level) => {
    expect(stderrLevel(line)).toBe(level)
  })
})
