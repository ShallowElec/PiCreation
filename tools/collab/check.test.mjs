import { execFile } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { endpointCheck } from './check.mjs'

vi.mock('node:https', () => ({ request: vi.fn() }))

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
  vi.resetAllMocks()
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = ''
})

const origin = 'https://collab.example.com'
const serviceId = '49f85d84-0d50-4d46-bf4d-4c9b6d2f5c1a'

function server(signed = true) {
  const keys = generateKeyPairSync('ed25519')
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' })
  request.mockImplementation((url, options, receive) =>
    Object.assign(new EventEmitter(), {
      end(body) {
        let reply = { ok: true, serviceId }
        if (url.pathname === '/hello' && options.method === 'POST') {
          const { nonce } = JSON.parse(body)
          const message = JSON.stringify({ version: 1, serviceId, publicKey, nonce: signed ? nonce : 'unrelated' })
          const signature = sign(null, Buffer.from(message), keys.privateKey).toString('base64url')
          reply = { protocolVersion: 1, serviceId, publicKey, nonce, signature }
        }
        receive(Object.assign(Readable.from([Buffer.from(JSON.stringify(reply))]), { statusCode: 200 }))
      },
    }),
  )
  return { serviceId, publicKey }
}

it('reports health without claiming the service identity was verified', async () => {
  server()
  await expect(endpointCheck(origin, 1000)).resolves.toEqual({ origin, ok: true, verified: false })
  expect(request).toHaveBeenCalledTimes(1)
})

it('confirms identity when the configured service signs the challenge', async () => {
  await expect(endpointCheck(origin, 1000, server())).resolves.toEqual({ origin, ok: true, verified: true })
})

it('rejects a healthy service when the signature belongs to a different challenge', async () => {
  await expect(endpointCheck(origin, 1000, server(false))).rejects.toThrow('/hello signature did not verify')
})

it('identifies the endpoint when a signed reply is interrupted after a successful health check', async () => {
  const expected = server()
  const respond = request.getMockImplementation()
  request.mockImplementationOnce(respond).mockImplementationOnce((_url, _options, receive) =>
    Object.assign(new EventEmitter(), {
      end() {
        const reply = new Readable({
          read() {
            this.destroy(new Error('connection reset'))
          },
        })
        receive(Object.assign(reply, { statusCode: 200 }))
      },
    }),
  )
  await expect(endpointCheck(origin, 1000, expected)).rejects.toThrow('/hello response interrupted')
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
