/**
 * Running the system's OpenSSH (`ssh`) on a machine: the same options every time, so a connection trusts only the host
 * key pinned for that machine, signs only through the kernel's agent and asks only through its askpass helper, and its
 * failures sorted into what a caller does about them.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import { pluginEnvironment } from '../processes'
import type { Ask, Askpass } from './askpass'

/** A machine as ssh reaches it. */
interface SshTarget {
  host: string
  port: number
  user: string
  /** The name its host keys are pinned under, the machine's id, so a changed address keeps them. */
  alias: string
  /** The machine's own known_hosts file (`hostKeys.ts`). */
  knownHosts: string
}

export interface Connection {
  target: SshTarget
  /** The kernel's agent's endpoint (`agent.ts`). */
  agent: string
  askpass: Pick<Askpass, 'helper' | 'grant'>
  /** Where this machine's password and passphrase prompts go. */
  ask: Ask
  /**
   * Whether ssh may log in with a password, asking `ask` once. Only a run given one does: otherwise ssh would send the
   * server an empty password for each prompt `ask` declines, and servers penalise an address for failed logins
   * (OpenSSH's PerSourcePenalties), which would then refuse the logins that follow.
   */
  password?: boolean
  /** A cancelled installation stops its current command or upload and starts no later one. */
  signal?: AbortSignal
  /** Hears of each ssh that forwards as it starts, which outlives a kernel that is killed (`leftovers.ts`). */
  started?(child: ChildProcess): void
}

/**
 * What a failure means to the caller: `temporary` (the network, or the machine not up yet) is worth retrying;
 * `auth` and `hostKey` are not until the person acts; `other` is the remote command's own failure, or ssh's for a
 * reason not known here.
 */
export type SshFailure = 'temporary' | 'auth' | 'hostKey' | 'other'

/** What ssh, or a program on the machine, prints for an error of the system, by the code that has words (`inWords`). */
const CODES: [string, RegExp][] = [
  ['ECONNREFUSED', /Connection refused/i],
  ['ETIMEDOUT', /timed out|not responding/i],
  // ssh's own words, curl's, wget's and the C library's.
  ['ENOTFOUND', /Could not resolve host|unable to resolve host|name resolution/i],
  ['EHOSTUNREACH', /No route to host|Network is unreachable/i],
  ['ECONNRESET', /Connection reset|Connection closed|closed by remote host|Broken pipe/i],
  ['ENOSPC', /No space left on device|Disk quota exceeded/i],
  ['EROFS', /Read-only file system/i],
  // Of a file, not of a login, which lists in brackets what it takes.
  ['EACCES', /Permission denied(?! \()/i],
]

export class SshError extends Error {
  readonly kind: SshFailure
  readonly stderr: string
  readonly code: string | undefined
  constructor(kind: SshFailure, code: number, stderr: string) {
    super(stderr.trim().split('\n').at(-1) || `exited with ${code}`)
    this.name = 'SshError'
    this.kind = kind
    this.stderr = stderr
    this.code = CODES.find(([, pattern]) => pattern.test(kind === 'other' ? this.message : stderr))?.[0]
  }
}

/** Matched in this order: a host key failure also prints a closed connection, and the key is what to act on. */
const FAILURES: [SshFailure, RegExp][] = [
  ['hostKey', /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key is known for|Host key for .* has changed/i],
  ['auth', /Permission denied \(|Too many authentication failures|No more authentication methods/i],
  [
    'temporary',
    /Connection refused|timed out|Connection reset|Connection closed|closed by remote host|Network is unreachable|No route to host|Could not resolve hostname|kex_exchange_identification|Broken pipe|not responding/i,
  ],
]

/** Sorts a failed `ssh`, which exits with 255 when ssh itself failed, and otherwise with the remote's code. */
export function classify(code: number, stderr: string): SshFailure {
  if (code !== 255) return 'other'
  return FAILURES.find(([, pattern]) => pattern.test(stderr))?.[0] ?? 'other'
}

/**
 * A path as an `-o` value: ssh reads it like a config line, which splits at spaces, so it is quoted, and expands
 * `%` tokens in it, so those are doubled.
 */
function configPath(path: string): string {
  if (path.includes('"')) throw new Error(`ssh cannot be given a path with a double quote: ${path}`)
  return `"${path.replaceAll('%', '%%')}"`
}

/**
 * The options every run takes. The agent is named by `SSH_AUTH_SOCK`, not by path: a Windows pipe path's
 * backslashes would be read as escapes in an `-o` value. No `IdentitiesOnly`, so a key in the person's own files or
 * agent still works.
 *
 * The person's ssh config is still read, for its jump hosts, and an `-o` wins over it, so each option it could turn on
 * against us is turned off here: a forwarded agent would let the machine sign logins to every other machine with the
 * app's key, a shared master skips this run's host key check, a run of ours left as a master holds that agent, and
 * updated host keys break the pinned file. Forwardings in general stay allowed, as a tunnel needs `-L`.
 */
function options({ target, password }: Connection): string[] {
  return [
    `UserKnownHostsFile=${configPath(target.knownHosts)}`,
    `HostKeyAlias=${target.alias}`,
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    'IdentityAgent=SSH_AUTH_SOCK',
    'ForwardAgent=no',
    'ForwardX11=no',
    'ControlMaster=no',
    'ControlPath=none',
    'PermitLocalCommand=no',
    'ServerAliveInterval=15',
    'ConnectTimeout=15',
    // Lets ssh ask through the helper; ssh's retries are ours to make, so it never asks a terminal.
    'BatchMode=no',
    ...(password ? ['NumberOfPasswordPrompts=1'] : ['PasswordAuthentication=no', 'KbdInteractiveAuthentication=no']),
    `Port=${target.port}`,
    `User=${target.user}`,
  ].flatMap((option) => ['-o', option])
}

/**
 * The environment of an ssh run: the kernel's, without its token, and the askpass helper forced even without a
 * terminal. `DISPLAY` is set for Windows 10's OpenSSH 8.1, which predates `SSH_ASKPASS_REQUIRE` and asks only with one.
 */
function environment(connection: Connection, grant: Record<string, string>): Record<string, string | undefined> {
  return {
    ...pluginEnvironment(),
    SSH_AUTH_SOCK: connection.agent,
    SSH_ASKPASS: connection.askpass.helper,
    SSH_ASKPASS_REQUIRE: 'force',
    DISPLAY: 'x',
    ...grant,
  }
}

export interface Ran {
  code: number
  stdout: string
  stderr: string
}

/** Runs `program` to its end, feeding it `input`; one that cannot be read fails the run, which is then stopped. */
export function run(
  program: string,
  args: readonly string[],
  options: { env?: Record<string, string | undefined>; input?: string | Readable; signal?: AbortSignal } = {},
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    const child = spawn(program, args, { env: options.env ?? pluginEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const abort = () => {
      if (options.input && typeof options.input !== 'string') options.input.destroy()
      child.kill()
    }
    options.signal?.addEventListener('abort', abort, { once: true })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    // A program that exits before reading all of its input closes the pipe under us; its exit code tells why.
    child.stdin.on('error', () => undefined)
    let unread: unknown
    child.on('error', reject)
    child.on('close', (code, signal) => {
      options.signal?.removeEventListener('abort', abort)
      if (options.signal?.aborted) return reject(options.signal.reason)
      if (unread !== undefined) return reject(unread)
      resolve({
        code: code ?? (signal ? 128 : 1),
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
    const { input = '' } = options
    if (typeof input === 'string') return void child.stdin.end(input)
    input.once('error', (error) => {
      unread = error
      child.kill()
    })
    input.pipe(child.stdin)
  })
}

async function runSsh(connection: Connection, args: readonly string[], input?: string | Readable): Promise<string> {
  const grant = connection.askpass.grant(connection.ask)
  try {
    const ran = await run('ssh', [...options(connection), ...args], {
      env: environment(connection, grant.env),
      input,
      ...(connection.signal && { signal: connection.signal }),
    })
    if (ran.code !== 0) throw new SshError(classify(ran.code, ran.stderr), ran.code, ran.stderr)
    return ran.stdout
  } finally {
    grant.revoke()
  }
}

/** A word the remote's shell reads back as it is. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`
}

/** Runs `command` on the machine through its login shell, and returns what it printed. */
export function ssh(connection: Connection, command: readonly string[], input?: string | Readable): Promise<string> {
  return runSsh(connection, ['-T', '--', connection.target.host, command.map(shellQuote).join(' ')], input)
}

/**
 * Copies local file `from` to `to` on the machine through the session's own channel, a `cat` there writing what it
 * reads, and tells `sent` the bytes sent so far as they go. It needs no SFTP or scp server, which dropbear and
 * stripped-down images may lack, and the bytes are counted here, which scp does not tell a program.
 */
export async function sendFile(connection: Connection, from: string, to: string, sent?: (bytes: number) => void): Promise<void> {
  connection.signal?.throwIfAborted()
  const file = createReadStream(from)
  let bytes = 0
  file.on('data', (chunk) => {
    bytes += chunk.length
    sent?.(bytes)
  })
  await ssh(connection, ['sh', '-c', 'cat > "$1"', 'sh', to], file)
}

export interface Forward {
  /** Ends with the code ssh exited with and what it printed to stderr, as `classify` takes them. */
  exited: Promise<{ code: number; stderr: string }>
  /** Ends the forwarding, and with it the connection. */
  kill(): void
}

/** How much of a forwarding's stderr is kept: its last lines say why it ended, and it may run for weeks. */
const MAX_STDERR = 16 * 1024

/**
 * Forwards `127.0.0.1:<local>` on this computer, or the Unix socket at path `local`, to `127.0.0.1:<remote>` on the
 * machine, through one ssh connection that runs no command (`-N`) until it is killed or fails. ssh refuses to start
 * without its listener (`ExitOnForwardFailure`), and opens it only once logged in, so a connection to it means the login
 * is done. It asks through `connection.ask` for as long as it runs.
 */
export function forward(connection: Connection, local: number | string, remote: number): Forward {
  // ssh splits the forwarding at its colons, so a path with one would name another socket.
  if (typeof local === 'string' && local.includes(':')) throw new Error(`ssh cannot listen on a path with a colon: ${local}`)
  const grant = connection.askpass.grant(connection.ask)
  const listen = typeof local === 'number' ? `127.0.0.1:${local}` : local
  const args = [
    ...options(connection),
    ...['-o', 'ExitOnForwardFailure=yes', '-N', '-T', '-L', `${listen}:127.0.0.1:${remote}`],
    ...['--', connection.target.host],
  ]
  const child = spawn('ssh', args, { env: environment(connection, grant.env), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  connection.started?.(child)
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-MAX_STDERR)))
  const exited = new Promise<{ code: number; stderr: string }>((resolve) => {
    const end = (code: number) => {
      grant.revoke()
      resolve({ code, stderr })
    }
    // A program that cannot start fails as ssh does when it cannot connect, with 255.
    child.once('error', (error) => {
      stderr += error.message
      end(255)
    })
    child.once('close', (code, signal) => end(code ?? (signal ? 128 : 1)))
  })
  return { exited, kill: () => void child.kill() }
}
