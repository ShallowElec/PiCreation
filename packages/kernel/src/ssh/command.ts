/**
 * Running the system's OpenSSH (`ssh`, `scp`) on a machine: the same options every time, so a connection trusts only
 * the host key pinned for that machine, signs only through the kernel's agent and asks only through its askpass helper,
 * and its failures sorted into what a caller does about them.
 */
import { spawn } from 'node:child_process'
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
}

/**
 * What a failure means to the caller: `temporary` (the network, or the machine not up yet) is worth retrying;
 * `auth` and `hostKey` are not until the person acts; `other` is the remote command's own failure, or ssh's for a
 * reason not known here.
 */
export type SshFailure = 'temporary' | 'auth' | 'hostKey' | 'other'

export class SshError extends Error {
  readonly kind: SshFailure
  readonly stderr: string
  constructor(kind: SshFailure, code: number, stderr: string) {
    super(stderr.trim().split('\n').at(-1) || `exited with ${code}`)
    this.name = 'SshError'
    this.kind = kind
    this.stderr = stderr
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

/** Sorts a failed `ssh` or `scp`; both exit with 255 when ssh itself failed, and otherwise with the remote's code. */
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
 * The options both programs take. The agent is named by `SSH_AUTH_SOCK`, not by path: a Windows pipe path's
 * backslashes would be read as escapes in an `-o` value. No `IdentitiesOnly`, so a key in the person's own files or
 * agent still works.
 *
 * The person's ssh config is still read, for its jump hosts, and an `-o` wins over it, so each option it could turn on
 * against us is turned off here: a forwarded agent would let the machine sign logins to every other machine with the
 * app's key, a shared master skips this run's host key check, a run of ours left as a master holds that agent, and
 * updated host keys break the pinned file. Forwardings in general stay allowed, as a tunnel needs `-L`.
 */
function options({ target }: Connection): string[] {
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

/** Runs `program` to its end, feeding it `input`. */
export function run(
  program: string,
  args: readonly string[],
  options: { env?: Record<string, string | undefined>; input?: string } = {},
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env: options.env ?? pluginEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    // A program that exits before reading all of its input closes the pipe under us; its exit code tells why.
    child.stdin.on('error', () => undefined)
    child.on('error', reject)
    child.on('close', (code, signal) =>
      resolve({
        code: code ?? (signal ? 128 : 1),
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      }),
    )
    child.stdin.end(options.input ?? '')
  })
}

async function runSsh(connection: Connection, program: 'ssh' | 'scp', args: readonly string[], input?: string): Promise<string> {
  const grant = connection.askpass.grant(connection.ask)
  try {
    const ran = await run(program, [...options(connection), ...args], { env: environment(connection, grant.env), input })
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
export function ssh(connection: Connection, command: readonly string[], input?: string): Promise<string> {
  return runSsh(connection, 'ssh', ['-T', '--', connection.target.host, command.map(shellQuote).join(' ')], input)
}

/** Copies local file `from` to `to` on the machine. */
export async function scp(connection: Connection, from: string, to: string): Promise<void> {
  // An IPv6 address needs brackets, or its colons would be read as the one before the path.
  const host = connection.target.host.includes(':') ? `[${connection.target.host}]` : connection.target.host
  await runSsh(connection, 'scp', ['-q', '--', from, `${host}:${to}`])
}
