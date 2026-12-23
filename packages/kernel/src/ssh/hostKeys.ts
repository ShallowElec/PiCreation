/**
 * A machine's host keys: read once with `ssh-keyscan` and shown to the person by fingerprint, then pinned in a
 * known_hosts file of the machine's own under its alias, which ssh checks strictly on every connection. A pinned key is
 * never replaced on the way: a different one is refused until the person repins. A machine behind an SSH proxy shows
 * the proxy's key, which a re-image does not change, so nothing is inferred from a key staying the same.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeAtomic } from '../project'
import { KernelError } from '../shared/rpc'
import { run } from './command'
import { fingerprint } from './keys'

export interface HostKey {
  /** `ssh-ed25519`, `ecdsa-sha2-nistp256`, `ssh-rsa`… */
  type: string
  /** The key's blob in base64, as known_hosts has it. */
  key: string
  /** As ssh shows it, `SHA256:…`. */
  fingerprint: string
}

/**
 * The keys of known_hosts lines, such as `ssh-keyscan` prints: `#` lines are its banners, and the host name, `host`
 * or `[host]:port`, is left out, as the keys are pinned under the machine's alias. Every key type is kept, so ssh
 * may agree on any of them.
 */
export function parseKnownHosts(text: string): HostKey[] {
  return text
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([host, type, key]) => host && !host.startsWith('#') && type && key)
    .map(([, type = '', key = '']) => ({ type, key, fingerprint: fingerprint(Buffer.from(key, 'base64')) }))
}

/**
 * Nothing answered on the port: the address or the port is wrong, the machine is off or a firewall drops the
 * connection. ssh-keyscan prints why once per key type it tries, so the same line comes several times.
 */
export class HostUnreachable extends KernelError {
  constructor(host: string, port: number) {
    super('unavailable', `连不上 ${host.includes(':') ? `[${host}]` : host}:${port}：检查地址和端口`)
  }
}

/**
 * What ssh-keyscan prints when no connection came about, by its own words and the system's: a timeout, a refusal, no
 * route, a name not found, or a connection cut before any key, such as by a proxy that resolves every name. A run
 * that printed nothing and found no key timed out too.
 */
const UNREACHABLE =
  /timed out|refused|No route to host|Network is unreachable|not known|name resolution|getaddrinfo|Connection closed|Connection reset/i

/** The keys `host` offers on `port`, read without logging in. */
export async function scanHostKeys(host: string, port: number): Promise<HostKey[]> {
  const ran = await run('ssh-keyscan', ['-T', '15', '-p', String(port), '--', host])
  const keys = parseKnownHosts(ran.stdout)
  if (keys.length) return keys
  const said = [...new Set(ran.stderr.split('\n').map((line) => line.trim()))].filter(Boolean)
  if (said.every((line) => UNREACHABLE.test(line))) throw new HostUnreachable(host, port)
  throw new Error(`${host} port ${port} offered no host key: ${said.join('; ')}`)
}

/** The keys pinned in `file`; none when it does not exist yet. */
export async function pinnedHostKeys(file: string): Promise<HostKey[]> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  return parseKnownHosts(text)
}

/** Refuses a machine whose keys differ from those pinned; both sets are kept for the person to compare. */
export class HostKeyChanged extends Error {
  readonly pinned: HostKey[]
  readonly offered: HostKey[]
  constructor(pinned: HostKey[], offered: HostKey[]) {
    super(`the host keys differ from those pinned: ${pinned.map((key) => key.fingerprint).join(', ')}`)
    this.name = 'HostKeyChanged'
    this.pinned = pinned
    this.offered = offered
  }
}

const same = (a: HostKey[], b: HostKey[]) => {
  const names = (keys: HostKey[]) => keys.map(({ type, key }) => `${type} ${key}`).sort()
  return names(a).join('\n') === names(b).join('\n')
}

/** Replaces the keys pinned in `file` with `keys`, under `alias`: only on the person's word. */
export async function repinHostKeys(file: string, alias: string, keys: HostKey[]): Promise<void> {
  if (!keys.length) throw new Error('no host key to pin')
  await mkdir(dirname(file), { recursive: true })
  await writeAtomic(file, keys.map(({ type, key }) => `${alias} ${type} ${key}\n`).join(''))
}

/** Pins `keys` in `file` when it has none; the same keys again change nothing, and others throw `HostKeyChanged`. */
export async function pinHostKeys(file: string, alias: string, keys: HostKey[]): Promise<void> {
  const pinned = await pinnedHostKeys(file)
  if (!pinned.length) return repinHostKeys(file, alias, keys)
  if (!same(pinned, keys)) throw new HostKeyChanged(pinned, keys)
}
