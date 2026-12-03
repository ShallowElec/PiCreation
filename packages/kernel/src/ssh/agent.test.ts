import { spawnSync } from 'node:child_process'
import { createPublicKey, verify } from 'node:crypto'
import { connect } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { AGENT_FAILURE, SIGN_REQUEST, startAgent } from './agent'
import { run } from './command'
import { privateFolder, type PrivateFolder } from './folder'
import { authorizedKey, makeKey, sshString } from './keys'

// Windows' own OpenSSH, which the Windows runner checks the named pipe with (.github/workflows/build.yml); Git's
// ssh-add, earlier on PATH there, speaks to Unix sockets only. Windows ships it, so there it is never skipped.
const windows = process.platform === 'win32'
const sshAdd = windows ? `${process.env.SystemRoot}\\System32\\OpenSSH\\ssh-add.exe` : 'ssh-add'
const hasSshAdd = windows || !spawnSync(sshAdd, ['-L'], { env: { ...process.env, SSH_AUTH_SOCK: '' } }).error

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function agentWith(...keys: ReturnType<typeof makeKey>[]): Promise<string> {
  const folder: PrivateFolder = await privateFolder()
  cleanups.push(() => folder.remove())
  const agent = await startAgent(folder.endpoint('agent'), keys)
  cleanups.push(() => agent.close())
  return agent.endpoint
}

/** Sends one request of `type` with `body` and returns the reply's type and body. */
function request(endpoint: string, type: number, body: Buffer = Buffer.alloc(0)): Promise<{ type: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint)
    let reply = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      reply = Buffer.concat([reply, chunk])
      if (reply.length >= 4 && reply.length >= 4 + reply.readUInt32BE(0)) {
        socket.end()
        resolve({ type: reply[4] ?? -1, body: reply.subarray(5, 4 + reply.readUInt32BE(0)) })
      }
    })
    socket.on('error', reject)
    socket.write(sshString(Buffer.concat([Buffer.of(type), body])))
  })
}

const flags = Buffer.alloc(4)

it.skipIf(!hasSshAdd)('lists its key to a real ssh-add -L (skipped where ssh-add is not installed, never on Windows)', async () => {
  const key = makeKey('PiCreation')
  const endpoint = await agentWith(key)

  const listed = await run(sshAdd, ['-L'], { env: { ...process.env, SSH_AUTH_SOCK: endpoint } })

  // Windows' ssh-add ends its lines with CRLF.
  expect(listed.code).toBe(0)
  expect(listed.stdout.split(/\r?\n/).filter(Boolean)).toEqual([authorizedKey(key)])
})

it('signs with the key it holds, as ed25519 verifies', async () => {
  const key = makeKey('PiCreation')
  const endpoint = await agentWith(key)
  const data = Buffer.from('session id and the user auth request')

  const reply = await request(endpoint, SIGN_REQUEST, Buffer.concat([sshString(key.blob), sshString(data), flags]))

  // An SSH signature: string "ssh-ed25519", then string with the 64 bytes.
  const signature = reply.body.subarray(4 + 4 + 'ssh-ed25519'.length + 4)
  expect(reply.type).toBe(14)
  expect(verify(null, data, createPublicKey(key.privateKey), signature)).toBe(true)
})

it.each([
  ['adding a key', 17, Buffer.alloc(0)],
  ['OpenSSH binding a session', 27, sshString('session-bind@openssh.com')],
  ['signing with a key it does not hold', SIGN_REQUEST, Buffer.concat([sshString(makeKey('other').blob), sshString('data'), flags])],
  ['a sign request cut short', SIGN_REQUEST, sshString(Buffer.alloc(8))],
])('answers %s with a failure', async (_name, type, body) => {
  const endpoint = await agentWith(makeKey('PiCreation'))

  expect((await request(endpoint, type, body)).type).toBe(AGENT_FAILURE)
})
