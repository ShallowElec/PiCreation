/**
 * How ssh asks the person for a password or a passphrase without a terminal: `SSH_ASKPASS` names a helper the kernel
 * writes to its private folder, which hands ssh's prompt to the kernel over a socket there and prints the answer back.
 * Each ssh run gets a token of its own, so the helper of a run that ended, or a program that found the socket, is
 * answered with nothing. The answer is passed through, never logged.
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { run, shellQuote } from './command'
import { serveAt, type PrivateFolder } from './folder'

/** Asks the person `prompt`; null when they decline. */
export type Ask = (prompt: string) => Promise<string | null>

interface Grant {
  /** What the ssh run's environment adds, its token among it. */
  env: Record<string, string>
  revoke(): void
}

export interface Askpass {
  /** The helper ssh runs, as `SSH_ASKPASS`. */
  helper: string
  /** Lets one ssh run ask through `ask`, until `revoke`. */
  grant(ask: Ask): Grant
  close(): Promise<void>
}

/**
 * What ssh runs: a shell script that starts the helper with this Node, or this Node built into one executable with the
 * helper (`node --build-sea`), the default on Windows. There a batch file will not do: ssh starts it through cmd.exe,
 * which parses the whole command line, the server's keyboard-interactive prompt in it, and a `"` in the prompt ends
 * cmd's quoting and lets the rest run as commands on this computer. Nor will a copy of node.exe, which takes a prompt
 * that starts with `-` for one of its own options, such as `--require` of a file on a share. The built executable
 * hands every argument to the helper as it is, and reads no Node options from the environment either. Building it copies
 * all of Node, so it is built once per Node version into a folder the caller keeps and found there at later starts;
 * nothing of one start is in it, as the socket it asks on comes in each ssh run's environment.
 */
type HelperKind = 'script' | 'executable'

const TOKEN = 'PICREATION_ASKPASS_TOKEN'
const ENDPOINT = 'PICREATION_ASKPASS_ENDPOINT'
/** A prompt is a line from ssh; anything longer is not one. */
const MAX_REQUEST = 64 * 1024

/**
 * The helper itself, in CommonJS as an executable's must be: it exits with 1, which ssh takes for a cancel, when there
 * is no answer. ssh's prompt is its first argument in either kind.
 */
const HELPER = `const { connect } = require('node:net')
const socket = connect(process.env.${ENDPOINT} ?? '')
let reply = ''
socket.setEncoding('utf8')
socket.on('data', (chunk) => (reply += chunk))
socket.on('end', () => {
  const answer = reply ? JSON.parse(reply).answer : null
  if (typeof answer !== 'string') process.exit(1)
  process.stdout.write(answer + '\\n')
})
socket.on('error', () => process.exit(1))
socket.write(JSON.stringify({ token: process.env.${TOKEN}, prompt: process.argv[2] ?? '' }) + '\\n')
`

/**
 * Builds the helper into `executable`, whole or not at all: a half-written one found at a later start would not run.
 * It is built beside where it goes, as a rename does not cross from the private folder's disk to the data folder's.
 */
async function buildExecutable(dir: string, executable: string): Promise<void> {
  const script = join(dir, 'askpass.cjs')
  const built = `${executable}.${randomBytes(4).toString('hex')}.part`
  const config = join(dir, 'askpass.json')
  await writeFile(script, HELPER, { mode: 0o600 })
  const sea = { main: script, output: built, disableExperimentalSEAWarning: true, execArgvExtension: 'none' }
  await writeFile(config, JSON.stringify(sea), { mode: 0o600 })
  await mkdir(dirname(executable), { recursive: true })
  const ran = await run(process.execPath, ['--build-sea', config])
  if (ran.code !== 0) throw new Error(`could not build the askpass helper: ${ran.stderr.trim()}`)
  await rename(built, executable)
}

async function writeHelper(dir: string, kind: HelperKind, cache: string): Promise<string> {
  if (kind === 'executable') {
    const executable = join(cache, `askpass-${process.versions.node}${process.platform === 'win32' ? '.exe' : ''}`)
    if (!existsSync(executable)) await buildExecutable(dir, executable)
    return executable
  }
  const script = join(dir, 'askpass.cjs')
  await writeFile(script, HELPER, { mode: 0o600 })
  const helper = join(dir, 'askpass')
  await writeFile(helper, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o700 })
  return helper
}

const requestSchema = z.object({ token: z.string(), prompt: z.string() })

/** The helper's request; null for anything else, which gets no answer. */
function parse(line: string): z.infer<typeof requestSchema> | null {
  let json: unknown
  try {
    json = JSON.parse(line)
  } catch {
    return null
  }
  return requestSchema.safeParse(json).data ?? null
}

/**
 * Starts the socket the helper asks on, in `folder`, and writes the helper there, or for an executable finds or builds
 * it in `cache`, a folder of the kernel's data.
 */
export async function startAskpass(
  folder: PrivateFolder,
  cache: string,
  kind: HelperKind = process.platform === 'win32' ? 'executable' : 'script',
): Promise<Askpass> {
  const asks = new Map<string, Ask>()
  const endpoint = folder.endpoint('ask')
  const server = await serveAt(endpoint, (socket) => {
    let request = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      request += chunk
      if (request.length > MAX_REQUEST) return void socket.destroy()
      if (!request.includes('\n')) return
      socket.removeAllListeners('data')
      const asked = parse(request.slice(0, request.indexOf('\n')))
      const ask = asked && asks.get(asked.token)
      // A failed question is a declined one to ssh, which then fails the login, and that failure is what its caller sees.
      const answered = ask ? ask(asked.prompt).catch(() => null) : Promise.resolve(null)
      void answered.then((answer) => socket.end(JSON.stringify({ answer })))
    })
  })
  try {
    return {
      helper: await writeHelper(folder.dir, kind, cache),
      grant(ask) {
        const token = randomBytes(32).toString('hex')
        asks.set(token, ask)
        return { env: { [TOKEN]: token, [ENDPOINT]: endpoint }, revoke: () => void asks.delete(token) }
      },
      close: () => server.close(),
    }
  } catch (error) {
    // Without a helper nothing can reach the socket, so it is not left listening.
    await server.close()
    throw error
  }
}
