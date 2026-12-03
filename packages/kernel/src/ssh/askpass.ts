/**
 * How ssh asks the person for a password or a passphrase without a terminal: `SSH_ASKPASS` names a helper the kernel
 * writes to its private folder, which hands ssh's prompt (on Windows only the question, see `writeHelper`) to the kernel
 * over a socket there and prints the answer back.
 * Each ssh run gets a token of its own, so the helper of a run that ended, or a program that found the socket, is
 * answered with nothing. The answer is passed through, never logged.
 */
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { shellQuote } from './command'
import { serveAt, type PrivateFolder } from './folder'

/**
 * Asks the person `prompt`; null when they decline. The prompt is null on Windows, where ssh's own cannot reach the
 * kernel safely (see `writeHelper`), so the caller asks for the machine's password or passphrase in its own words.
 */
export type Ask = (prompt: string | null) => Promise<string | null>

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

const TOKEN = 'PICREATION_ASKPASS_TOKEN'
/** A prompt is a line from ssh; anything longer is not one. */
const MAX_REQUEST = 64 * 1024

/** The helper itself, run by the kernel's own Node: it exits with 1, which ssh takes for a cancel, when there is no answer. */
const helperScript = (endpoint: string) => `import { connect } from 'node:net'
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
socket.write(JSON.stringify({ token: process.env.${TOKEN}, prompt: process.argv[2] ?? null }) + '\\n')
`

/** `%` doubled, as cmd.exe expands it even inside quotes. */
const batchLiteral = (text: string) => text.replaceAll('%', '%%')

/**
 * The file ssh can execute: a shell script, or on Windows a batch file, that runs the helper with this Node. The batch
 * file does not pass ssh's prompt on: the server chooses a keyboard-interactive prompt, ssh quotes it in a way cmd.exe
 * does not read, and a `"` in it would end cmd's quoting and let the rest run as commands on this computer.
 */
async function writeHelper(dir: string, endpoint: string): Promise<string> {
  const script = join(dir, 'askpass.mjs')
  await writeFile(script, helperScript(endpoint), { mode: 0o600 })
  if (process.platform === 'win32') {
    const helper = join(dir, 'askpass.cmd')
    await writeFile(helper, `@setlocal DisableDelayedExpansion\r\n@"${batchLiteral(process.execPath)}" "${batchLiteral(script)}"\r\n`)
    return helper
  }
  const helper = join(dir, 'askpass')
  await writeFile(helper, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o700 })
  return helper
}

const requestSchema = z.object({ token: z.string(), prompt: z.string().nullable() })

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
export async function startAskpass(folder: PrivateFolder): Promise<Askpass> {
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
  return {
    helper: await writeHelper(folder.dir, endpoint),
    grant(ask) {
      const token = randomBytes(32).toString('hex')
      asks.set(token, ask)
      return { env: { [TOKEN]: token }, revoke: () => void asks.delete(token) }
    },
    close: () => server.close(),
  }
}
