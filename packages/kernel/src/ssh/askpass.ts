/**
 * How ssh asks the person for a password or a passphrase without a terminal: `SSH_ASKPASS` names a helper the kernel
 * writes to its private folder, which hands ssh's prompt to the kernel over a socket there and prints the answer back.
 * Each ssh run gets a token of its own, so the helper of a run that ended, or a program that found the socket, is
 * answered with nothing. The answer is passed through, never logged.
 */
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
 * hands every argument to the helper as it is, and reads no Node options from the environment either.
 */
type HelperKind = 'script' | 'executable'

const TOKEN = 'PICREATION_ASKPASS_TOKEN'
/** A prompt is a line from ssh; anything longer is not one. */
const MAX_REQUEST = 64 * 1024

/**
 * The helper itself, in CommonJS as an executable's must be: it exits with 1, which ssh takes for a cancel, when there
 * is no answer. ssh's prompt is its first argument in either kind.
 */
const helperScript = (endpoint: string) => `const { connect } = require('node:net')
const socket = connect(${JSON.stringify(endpoint)})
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

async function writeHelper(dir: string, endpoint: string, kind: HelperKind): Promise<string> {
  const script = join(dir, 'askpass.cjs')
  await writeFile(script, helperScript(endpoint), { mode: 0o600 })
  if (kind === 'executable') {
    const helper = join(dir, process.platform === 'win32' ? 'askpass.exe' : 'askpass')
    const config = join(dir, 'askpass.json')
    const sea = { main: script, output: helper, disableExperimentalSEAWarning: true, execArgvExtension: 'none' }
    await writeFile(config, JSON.stringify(sea), { mode: 0o600 })
    const built = await run(process.execPath, ['--build-sea', config])
    if (built.code !== 0) throw new Error(`could not build the askpass helper: ${built.stderr.trim()}`)
    return helper
  }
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

/** Starts the socket the helper asks on, in `folder`, and writes the helper there. */
export async function startAskpass(
  folder: PrivateFolder,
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
      helper: await writeHelper(folder.dir, endpoint, kind),
      grant(ask) {
        const token = randomBytes(32).toString('hex')
        asks.set(token, ask)
        return { env: { [TOKEN]: token }, revoke: () => void asks.delete(token) }
      },
      close: () => server.close(),
    }
  } catch (error) {
    // Without a helper nothing can reach the socket, so it is not left listening.
    await server.close()
    throw error
  }
}
