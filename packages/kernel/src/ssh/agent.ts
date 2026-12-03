/**
 * An ssh agent inside the kernel, which ssh reaches through `SSH_AUTH_SOCK`: the app's key signs for ssh without ever
 * being written to a file, the same way on every OS. OpenSSH's `ssh-agent` would not do: on Windows it is a service
 * that needs an administrator to start and keeps the keys it is given. It speaks the ssh-agent protocol
 * (draft-miller-ssh-agent) for listing its keys and signing with them; every other request, such as adding a key or
 * the session binding OpenSSH sends, is answered with a failure, which ssh takes in its stride.
 */
import { sign } from 'node:crypto'
import type { Socket } from 'node:net'
import { serveAt } from './folder'
import { ED25519, sshString, type SshKey } from './keys'

export const AGENT_FAILURE = 5
const REQUEST_IDENTITIES = 11
const IDENTITIES_ANSWER = 12
export const SIGN_REQUEST = 13
const SIGN_RESPONSE = 14

/** OpenSSH's own agent refuses longer messages; a peer that sends one is not ssh. */
const MAX_MESSAGE = 256 * 1024

export interface Agent {
  /** What ssh's `SSH_AUTH_SOCK` is set to. */
  endpoint: string
  close(): Promise<void>
}

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}

/** A message is framed as an SSH string: its length, then its type and contents. */
function message(type: number, ...parts: Buffer[]): Buffer {
  return sshString(Buffer.concat([Buffer.of(type), ...parts]))
}

/** The first `count` SSH `string`s of `body`; null when it ends before they do. */
function strings(body: Buffer, count: number): Buffer[] | null {
  const out: Buffer[] = []
  let at = 0
  while (out.length < count) {
    if (at + 4 > body.length) return null
    const end = at + 4 + body.readUInt32BE(at)
    if (end > body.length) return null
    out.push(body.subarray(at + 4, end))
    at = end
  }
  return out
}

function answer(request: Buffer, keys: readonly SshKey[]): Buffer {
  if (request[0] === REQUEST_IDENTITIES) {
    return message(IDENTITIES_ANSWER, uint32(keys.length), ...keys.flatMap((key) => [sshString(key.blob), sshString(key.comment)]))
  }
  // The flags after these two ask for RSA's SHA-2 variants only, so for ed25519 there is nothing to choose.
  const [blob, data] = (request[0] === SIGN_REQUEST && strings(request.subarray(1), 2)) || []
  const key = blob && keys.find((candidate) => candidate.blob.equals(blob))
  if (key && data) {
    return message(SIGN_RESPONSE, sshString(Buffer.concat([sshString(ED25519), sshString(sign(null, data, key.privateKey))])))
  }
  return message(AGENT_FAILURE)
}

function serve(socket: Socket, keys: readonly SshKey[]): void {
  let pending = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0)
      if (length === 0 || length > MAX_MESSAGE) return void socket.destroy()
      if (pending.length < 4 + length) return
      socket.write(answer(pending.subarray(4, 4 + length), keys))
      pending = pending.subarray(4 + length)
    }
  })
}

/** Starts the agent on `endpoint` (from `privateFolder().endpoint`), holding `keys` in memory only. */
export async function startAgent(endpoint: string, keys: readonly SshKey[]): Promise<Agent> {
  const server = await serveAt(endpoint, (socket) => serve(socket, keys))
  return { endpoint, close: () => server.close() }
}
