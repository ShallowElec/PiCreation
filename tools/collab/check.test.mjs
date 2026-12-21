import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const check = join(here, 'check.mjs')
let directory = ''

async function run(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [check, ...args], (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }))
  })
}

async function state(config) {
  directory = await mkdtemp(join(tmpdir(), 'picreation-collab-check-'))
  await writeFile(join(directory, 'config.json'), JSON.stringify(config), { mode: 0o600 })
  return directory
}

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = ''
})

it('reads public collaboration state without exposing private state', async () => {
  const folder = await state({
    serviceId: '49f85d84-0d50-4d46-bf4d-4c9b6d2f5c1a',
    publicOrigin: 'https://collab.example.com',
    publicKey: 'public-key',
    turn: { uri: 'turns:collab.example.com:5349?transport=tcp' },
  })

  const result = await run('--state', folder)

  expect(result).toEqual({
    code: 0,
    stdout: `${JSON.stringify({ serviceId: '49f85d84-0d50-4d46-bf4d-4c9b6d2f5c1a', origin: 'https://collab.example.com', turn: 'turns:collab.example.com:5349?transport=tcp' })}\n`,
    stderr: '',
  })
})

it('rejects a malformed TURN URI before contacting a service', async () => {
  const folder = await state({
    serviceId: '49f85d84-0d50-4d46-bf4d-4c9b6d2f5c1a',
    publicOrigin: 'https://collab.example.com',
    publicKey: 'public-key',
    turn: { uri: 'https://turn.example.com' },
  })

  const result = await run('--state', folder)

  expect(result.code).toBe(1)
  expect(result.stderr).toBe('turnUri must be a TURN URI\n')
})
