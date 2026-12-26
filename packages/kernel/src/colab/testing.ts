/**
 * For the tests of Google Colab's tasks: a stand-in for the official CLI, which reaches nothing and answers in the words
 * of 0.8.1, taken from its sources, and an image to send.
 */
import { readFile, writeFile } from 'node:fs/promises'
import type { ColabGpu } from '../shared/calls/colab'
import type { ColabCommand, ColabCommandResult } from './cli'
import { colabSd15Recipe } from './recipe'

/** The start of a PNG that says it is `width` by `height`, which is all the adapter reads of one. */
export const png = (width = 512, height = 512) => {
  const image = new Uint8Array(24)
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(image.buffer).setUint32(16, width)
  new DataView(image.buffer).setUint32(20, height)
  return image
}

/** How the CLI ends when nothing in it caught `error`: its calls in a box, whose code is full of `auth`, and then the error. */
const traceback = (error: string) => `╭───────────────────── Traceback (most recent call last) ──────────────────────╮
│ /usr/lib/python3.13/site-packages/google/auth/transport/requests.py:543 in   │
│ request                                                                      │
│                                                                              │
│   542 │   │   with TimeoutGuard(remaining_time) as guard:                    │
│ ❱ 543 │   │   │   self.credentials.before_request(auth_request, method, url, │
╰──────────────────────────────────────────────────────────────────────────────╯
${error}
`
/** How it ends when Colab answers a request with the HTTP error `reason`. */
const answered = (reason: string) =>
  traceback(`ColabRequestError: Failed to issue request GET \nhttps://colab.research.google.com/tun/m/assignments: ${reason}`)

/** What the CLI writes to stderr as it fails, and the notice and the warning that can stand beside anything it writes. */
export const SAID = {
  signIn: `
To authorize colab-cli, visit this URL in any browser:

  https://accounts.google.com/o/oauth2/auth?response_type=code&token_usage=remote

After approving, Google will display an authorization code.
${traceback('EOFError: EOF when reading a line')}`,
  unauthorized: answered("\nUnauthorized (Run 'colab test-public-api' or 'colab whoami' to check auth access)"),
  forbidden: answered('Forbidden \n(Tunnel API access denied; pass --public-api to use the Public API)'),
  unavailable: answered('Service \nUnavailable'),
  revoked:
    "[colab] whoami: failed to refresh credentials: ('invalid_grant: Token has been expired or revoked.', {'error': 'invalid_grant', 'error_description': 'Token has been expired or revoked.'})\n",
  /** Its log's words, on stderr only with `--logtostderr`, before it asks for a sign-in anew. */
  unrenewed:
    "2026-12-22 09:12:45,678 - colab_cli.auth - WARNING - Failed to refresh token: HTTPSConnectionPool(host='oauth2.googleapis.com', port=443): Max retries exceeded with url: /token (Caused by NameResolutionError(\"HTTPSConnection(host='oauth2.googleapis.com', port=443): Failed to resolve 'oauth2.googleapis.com' ([Errno -2] Name or service not known)\"))\n",
  unknown: '[colab] whoami: tokeninfo request failed: <urlopen error [Errno -2] Name or service not known>\n',
  offline: traceback(
    "ConnectionError: HTTPSConnectionPool(host='colab.research.google.com', \nport=443): Max retries exceeded with url: /tun/m/assignments?authuser=0",
  ),
  reset: traceback("ConnectionError: ('Connection aborted.', ConnectionResetError(104, 'Connection \nreset by peer'))"),
  tooMany:
    '[colab] Allocation refused (precondition failed). This can mean too many active sessions, or a temporary usage or capacity limit for the requested runtime. Run `colab stop` to free up a session, wait and retry, or try a different accelerator.\n',
  noQuota:
    "[colab] Backend rejected accelerator 'T4'. You may not have quota or entitlement for this accelerator on your account. Try a different one (e.g. --gpu T4) or omit --gpu/--tpu for a CPU runtime.\n",
  firstTime:
    '[colab] Backend returned HTTP 503 while allocating T4. If this is a newly entitled or first-time Colab account, open https://colab.research.google.com/ once in a browser to accept the Colab Terms of Service. Otherwise, capacity for this runtime may be temporarily unavailable; wait and retry, try another accelerator, or check `colab sessions`.\n',
  timedOut:
    '[colab] Allocation request for T4 timed out. Run `colab sessions` to check if an assignment succeeded on the server, or set COLAB_CLI_REQUEST_TIMEOUT to allow a longer wait.\n',
  diskFull: traceback('OSError: [Errno 28] No space left on device'),
  newer: '\n[colab] A new version of Colab CLI is available: 0.8.2 (current: 0.8.1)\n\n',
  locked: "Warning: Keyring 'login' is locked; waiting on unlock prompt for 30s (use --auth=adc if keyring can't be unlocked).\n",
}

export const ok = (stdout = ''): ColabCommandResult => ({ code: 0, stdout, stderr: '' })
export const failed = (stderr: string): ColabCommandResult => ({ code: 1, stdout: '', stderr })
/** As the CLI ends once it is killed. */
const KILLED: ColabCommandResult = { code: 128, stdout: '', stderr: '' }

/** Writes a file as the CLI does, which fails without room for it. */
const wrote = (path: string, content: string | Uint8Array) =>
  writeFile(path, content).then(
    () => true,
    () => false,
  )

const ACTIONS = ['version', 'whoami', 'new', 'upload', 'exec', 'download', 'stop', 'sessions', 'status', 'usage'] as const
type Action = (typeof ACTIONS)[number]

/** A runtime Colab runs for `account`. */
interface Runtime {
  endpoint: string
  account: string
  variant: 'GPU' | 'DEFAULT'
  /** Only the default store knows this name. A private store knows only sessions it created. */
  name?: string
  gpu?: ColabGpu
  busy?: boolean
}

/** The CLI and the Colab behind it, doing as a test tells them. */
export class Commands implements ColabCommand {
  readonly calls: string[][] = []
  readonly scripts: string[] = []
  readonly configs: string[] = []
  /** Who is signed in. */
  account = 'someone@example.com'
  /** There is no network, and the sign-in ran out, which happens within the hour. */
  offline = false
  /** What Colab runs and bills, whoever asked for it. */
  readonly running: Runtime[] = []
  /** Stands in for an action, which `go` has done. */
  readonly on: Partial<Record<Action, (go: () => Promise<ColabCommandResult>) => ColabCommandResult | Promise<ColabCommandResult>>> = {}
  /** What an action writes beside its own words: notices to stdout, and warnings to stderr. */
  readonly besides = { stdout: '', stderr: '' }
  /** How many minutes an action takes: past its limit it is killed. */
  readonly takes: Partial<Record<Action, number>> = {}
  /** The names the CLI gave its sessions, by the `--config` it keeps them in, each with its runtime's endpoint. */
  readonly #stores = new Map<string, Map<string, string>>()
  /** The base image of the last task, which comes back as its picture. */
  #image: Uint8Array = png()

  /** The actions run, in order. */
  get actions(): Action[] {
    return this.calls.map(actionOf)
  }

  async run(
    _: string,
    args: readonly string[],
    { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<ColabCommandResult> {
    this.calls.push([...args])
    const action = actionOf(args)
    if (signal?.aborted || (this.takes[action] ?? 0) * 60_000 > timeoutMs) return KILLED
    const killed = Promise.withResolvers<ColabCommandResult>()
    const abort = () => killed.resolve(KILLED)
    signal?.addEventListener('abort', abort, { once: true })
    const go = () => this.#answer(action, args)
    const { code, stdout, stderr } = await Promise.race([killed.promise, this.on[action]?.(go) ?? go()]).finally(() =>
      signal?.removeEventListener('abort', abort),
    )
    // `version` reads no sign-in, and neither it nor `whoami` tells of a newer CLI.
    return {
      code,
      stdout: (action === 'version' || action === 'whoami' ? '' : this.besides.stdout) + stdout,
      stderr: (action === 'version' ? '' : this.besides.stderr) + stderr,
    }
  }

  async #answer(action: Action, args: readonly string[]): Promise<ColabCommandResult> {
    const option = (name: string) => args[args.indexOf(name) + 1]!
    const session = option('--session')
    const config = args.includes('--config') ? option('--config') : ''
    const names = this.#stores.get(config) ?? new Map<string, string>()
    this.#stores.set(config, names)
    const nameOf = ({ name, endpoint }: Runtime) => (config ? [...names].find(([, taken]) => taken === endpoint)?.[0] : name)
    if (this.offline && action !== 'version') return failed((args.includes('--logtostderr') ? SAID.unrenewed : '') + SAID.signIn)
    if (['upload', 'exec', 'download'].includes(action) && !this.running.some((runtime) => nameOf(runtime) === session))
      return failed(`[colab] Session '${session}' not found.\n`)
    switch (action) {
      case 'version':
        return ok('Version: 0.8.1\n')
      case 'whoami':
        return ok(`Auth provider: oauth2\nEmail:         ${this.account}\nAudience:      someone.apps.googleusercontent.com\n`)
      case 'new': {
        const gpu = option('--gpu') as ColabGpu
        const endpoint = `gpu-${gpu.toLowerCase()}-s-${this.running.length + 1}`
        this.running.push({ endpoint, account: this.account, variant: 'GPU', gpu })
        this.configs.push(config)
        if (!(await wrote(config, 'session token'))) return failed(SAID.diskFull)
        names.set(session, endpoint)
        return ok(`[colab] Creating session '${session}'...\n[colab] Session READY.\n`)
      }
      case 'stop': {
        const endpoint = names.get(session)
        if (endpoint === undefined) return failed(`[colab] Session '${session}' not found.\n`)
        const at = this.running.findIndex((runtime) => runtime.account === this.account && runtime.endpoint === endpoint)
        if (at < 0) return failed(answered('Not Found'))
        this.running.splice(at, 1)
        names.delete(session)
        return ok(`[colab] Stopping session '${session}'...\n[colab] Session terminated.\n`)
      }
      case 'usage':
        return ok('Current balance: 102.50 compute units\nUsage rate: 1.25/hr\nActive assignments: 1\n')
      case 'status':
      case 'sessions': {
        const own = this.running.filter(({ account }) => account === this.account)
        // As the CLI does whoever is signed in: a session whose runtime the account does not have goes from its store.
        for (const [name, endpoint] of names) if (!own.some((runtime) => runtime.endpoint === endpoint)) names.delete(name)
        const status = action === 'status'
        const lines = own.map((runtime) => {
          const name = nameOf(runtime)
          if (status && !name) return ''
          const { endpoint, variant, gpu = 'T4', busy } = runtime
          const state = status ? ` | Status: ${busy ? 'BUSY (exec(other.py))' : 'IDLE'}` : ''
          return `[${name ?? '?'}] ${endpoint} | Hardware: ${variant === 'GPU' ? gpu : 'CPU'} | Shape: Standard | Variant: ${variant}${state}\n`
        })
        return ok(lines.join('') || (status ? '[colab] No active sessions.\n' : '[colab] No active sessions found on server.\n'))
      }
      case 'upload':
        if (args.at(-1)!.endsWith(`/${colabSd15Recipe.input}`)) this.#image = await readFile(args.at(-2)!)
        return ok()
      case 'exec':
        this.scripts.push(await readFile(option('--file'), 'utf8'))
        return ok()
      case 'download':
        return (await wrote(args.at(-1)!, this.#image)) ? ok() : failed(SAID.diskFull)
    }
  }
}

const actionOf = (args: readonly string[]): Action => args.find((word): word is Action => ACTIONS.some((action) => word === action))!
