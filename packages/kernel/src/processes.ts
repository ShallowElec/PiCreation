/**
 * The programs the kernel runs for plugins (`context.process`): engines and servers it keeps running, and programs run
 * to their end, such as an install step. The kernel spawns them rather than the plugins' processes, so it sees every
 * one, stops a plugin's with the plugin, and gives them their environment from the Net service. It is no sandbox: what
 * it starts runs with the user's rights.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { getPriority, setPriority } from 'node:os'
import { basename, dirname, isAbsolute } from 'node:path'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import type { ComponentId, LogLevel, ProcessSpec, ProcessState, StartFailure } from '@picreation/plugin-api'
import { oomKills } from './oomKills.ts'
import type { PluginProcess } from './shared/api'
import { because, worded } from './shared/reason.ts'

/**
 * Never passed: the token is the kernel's, and lets whoever holds it act as the user over the kernel's API without a
 * token of their own; NODE_OPTIONS sets up the kernel's own Node, such as a debugger's port, which another process
 * would take as its own. The Python ones come from the user's shell (a conda or ROS setup) and would put other packages
 * before a managed runtime's locked ones, or another Python's library in place of its own.
 */
const WITHHELD = new Set(['PICREATION_TOKEN', 'NODE_OPTIONS', 'PYTHONHOME', 'PYTHONPATH', 'PYTHONSTARTUP', 'VIRTUAL_ENV', 'CONDA_PREFIX'])

type Env = Record<string, string | undefined>

/**
 * The kernel's environment as a plugin's processes and the programs run for it get it: all of it but WITHHELD, as a
 * plugin runs with the app's rights. Windows names are case-insensitive, hence the upper case.
 */
export function pluginEnvironment(): Env {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !WITHHELD.has(name.toUpperCase())))
}

/**
 * `base` with the library folders `dirs` put where the system's loader looks: LD_LIBRARY_PATH, or on Windows PATH,
 * with CUDA_PATH for the first, since CUDA there is found under CUDA_PATH\bin (or bin\x64), not by a DLL's bare name.
 */
export function libraryEnv(dirs: string[], base: Env, platform: NodeJS.Platform = process.platform): Env {
  if (platform !== 'win32') return { ...base, LD_LIBRARY_PATH: [...dirs, base['LD_LIBRARY_PATH']].filter(Boolean).join(':') }
  // A copy of Windows' environment keeps the name's own case, often `Path`; a second `PATH` beside it is ambiguous.
  const path = Object.keys(base).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH'
  const cuda = dirs[0] && (basename(dirs[0]) === 'x64' ? dirname(dirname(dirs[0])) : dirname(dirs[0]))
  return { ...base, [path]: [...dirs, base[path]].filter(Boolean).join(';'), ...(cuda ? { CUDA_PATH: cuda } : {}) }
}

/**
 * How much a line a program writes to stderr matters. Python names a traceback, an exception and its errors, and its
 * logging the level; other programs say `warning:` or name an error in words.
 */
export function stderrLevel(line: string, mode: 'python' | 'plain' = 'plain'): LogLevel {
  if (mode === 'python') {
    if (/\b(\w*Error|Traceback|Exception)\b|^(ERROR|CRITICAL)\b/.test(line)) return 'error'
    if (/warn(ing)?\b/i.test(line)) return 'warn'
    return 'info'
  }
  if (/\bwarn(ing)?\b/i.test(line)) return 'warn'
  if (/\b(error|fatal|failed|cannot|could not)\b/i.test(line)) return 'error'
  return 'info'
}

/** Package managers that install what a lock does not pin unless told to keep to it. */
const INSTALLERS = new Set(['uv', 'pip', 'pip3', 'npm', 'pnpm', 'yarn'])
/** The flags with which each of them installs only what a lock or the hashes pin. */
const LOCKED = new Set(['--frozen', '--frozen-lockfile', '--immutable', '--require-hashes'])

/**
 * Whether `command args` installs or adds packages without keeping to a lock, which would let whatever a package index
 * serves that day run on the machine (as trojaned wheels have).
 */
export function unlockedInstall(command: string, args: readonly string[]): boolean {
  const program = basename(command)
    .toLowerCase()
    .replace(/\.(exe|cmd)$/, '')
  const pythonPip = /^python[\d.]*$/.test(program) && args.some((arg, i) => arg === '-m' && /^pip\d?$/.test(args[i + 1] ?? ''))
  if (!INSTALLERS.has(program) && !pythonPip) return false
  return args.some((arg) => arg === 'install' || arg === 'add') && !args.some((arg) => LOCKED.has(arg.split('=')[0]!))
}

/** A line of a program's output as the kernel passes it on: long enough for any log line or protocol message. */
const MAX_LINE = 1024 * 1024
/** The lines of stderr kept to say why a program failed. */
const TAIL = 8
/** How much of a stderr line the log and failure messages keep: enough for any message, not for a dump. */
const KEPT_LINE = 4096
/** How long a program has to become ready when its spec does not say. */
export const READY_TIMEOUT_MS = 180_000
const READY_POLL_MS = 500
/** How long one readiness request may take; a server still loading may accept and not answer yet. */
const READY_REQUEST_MS = 2_000
const GRACE_MS = 5_000
/** After the terminate signal, a program still running is killed. */
const KILL_AFTER_MS = 10_000
/** How long the end of one that was killed is waited for: it comes at once, or never when the program hangs in a driver. */
const GONE_MS = 5_000
const RESTART = { initialMs: 1_000, maxMs: 60_000, stableMs: 60_000 }

/**
 * A line break as readline takes one: `\r\n`, `\n`, or a `\r` alone, with which progress bars (tqdm, uv) redraw
 * themselves and which would otherwise pile every redraw into one line. A `\r` that ends what has arrived waits for the
 * next chunk, which may start with its `\n`.
 */
const BREAK = /\r\n|\r(?!$)|\n/g

/** Calls `each` with every line `stream` carries, without its line break; see MAX_LINE. */
function readLines(stream: Readable, each: (line: string) => void): void {
  stream.setEncoding('utf8')
  let pending = ''
  // A line that never ends must not grow without bound: once cut, the rest of it is dropped up to its end.
  let dropping = false
  const emit = (line: string) => each(line.slice(0, MAX_LINE))
  stream.on('data', (chunk: string) => {
    pending += chunk
    let start = 0
    for (const found of pending.matchAll(BREAK)) {
      if (dropping) dropping = false
      else emit(pending.slice(start, found.index))
      start = found.index + found[0].length
    }
    pending = pending.slice(start)
    const held = pending.endsWith('\r') ? '\r' : ''
    if (dropping) pending = held
    else if (pending.length - held.length > MAX_LINE) {
      emit(pending)
      // A `\r` held back still ends the line cut, and the empty rest before it is dropped.
      pending = held
      dropping = true
    }
  })
  stream.on('end', () => {
    const rest = pending.replace(/\r$/, '')
    if (rest && !dropping) emit(rest)
  })
}

/** A free port on 127.0.0.1, which the program then takes. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

/** Whether `settled` settles within `ms`; the timer is cleared either way, so it holds nothing open. */
export async function within(settled: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([settled.then(() => true), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Text a line must contain, or one of several, compared as it is: a plugin's RegExp would run on the kernel's thread,
 * where one that backtracks without end (ReDoS) stalls the whole kernel. An empty text would match every line, and the
 * caps keep the check of a line as long as reading it.
 */
const needle = z.string().min(1).max(256)
const needles = z.union([needle, z.array(needle).min(1).max(16)])

function containsAny(wanted: string | string[]): (line: string) => boolean {
  const list = typeof wanted === 'string' ? [wanted] : wanted
  return (line) => list.some((text) => line.includes(text))
}

const baseSpec = {
  name: z.string().trim().min(1).max(100),
  command: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().refine(isAbsolute, 'an absolute folder').optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'an environment variable name'), z.string()).optional(),
  net: z.array(z.string().min(1)).optional(),
  nice: z.int().min(0).max(19).optional(),
  components: z.array(z.string().min(1)).optional(),
  stop: z.strictObject({ line: z.string().optional(), graceMs: z.int().min(0).optional() }).optional(),
  log: z.strictObject({ stderr: z.enum(['python', 'plain']).optional(), skip: z.union([z.literal(true), needles]).optional() }).optional(),
}
const timeoutMs = z.int().positive().optional()

/** A `ProcessSpec` as it arrives from a plugin's process, which is not trusted. */
export const processSpecSchema = z
  .strictObject({
    ...baseSpec,
    port: z.boolean().optional(),
    gpu: z.boolean().optional(),
    ready: z
      .union([
        z.strictObject({ http: z.string().startsWith('/', 'a path on the port, such as /health'), timeoutMs }),
        z.strictObject({ line: needles, timeoutMs }),
      ])
      .optional(),
    restart: z
      .strictObject({ initialMs: z.int().positive().optional(), maxMs: z.int().positive().optional(), stableMs: z.int().min(0).optional() })
      .optional(),
  })
  .refine((spec) => !(spec.ready && 'http' in spec.ready) || spec.port, 'an HTTP readiness route needs port: true')

/** A `RunSpec` as it arrives, without what cannot cross to the kernel (the signal and the line listener). */
export const runSpecSchema = z.strictObject({ ...baseSpec, timeoutMs })

/** What the programs run for a plugin get to know of it. */
export interface ProcessOwner {
  /** The plugin's id, which its programs' log lines go under. */
  id: string
  /** How much its programs give way to others, as `nice` counts it, up to 19; as much as the kernel when not given. */
  nice?: number
  /** What the log is to say for a line of theirs; the line itself when not given. */
  words?(line: string): string
  /**
   * Whether what its programs say is kept in the tail alone, which names what failed: going through a damaged file, a
   * program says thousands of lines.
   */
  quiet?: true
}

export interface ProcessDeps {
  log(source: string, level: LogLevel, message: string): void
  /** The proxy, and the variables of the mirror chosen for each upstream (net/service.ts). */
  net: { env(upstreams: string[]): Promise<Record<string, string>> }
  components: { need(id: ComponentId): Promise<string> }
  /** Where a plugin's supervised programs stand changed, for settings. */
  changed(owner: string): void
  now?(): number
}

type Stream = 'stdout' | 'stderr'

/** How a spawned program ended: `error` when it could not be started at all. */
interface Outcome {
  code: number | null
  signal: NodeJS.Signals | null
  error?: Error
}

/** A program spawned, with what it wrote to stderr last. */
interface Launched {
  child: ChildProcess
  /** Settles once, when it exited or could not be started. */
  ended: Promise<Outcome>
  /** What `oomKills` said as it was started. */
  oomKills: number | undefined
  tail: string[]
  /** Set when the kernel stopped it on request. */
  stopped?: true
  /** Why it went down when the kernel ended it otherwise, which says more than the signal it was ended with. */
  ending?: string
  /** Set once its stdin can no longer be written: it closed it, or exited. */
  stdinError?: Error
}

/**
 * Has `child` give way to others as much as `nice` counts. Before it has threads of its own: on Linux each has a priority,
 * the one of the thread that made it.
 */
export function giveWay(child: ChildProcess, nice: number, warn: (message: string) => void): void {
  try {
    // A kernel that gives way itself may not have its programs give way less.
    if (child.pid !== undefined) setPriority(child.pid, Math.max(nice, getPriority()))
  } catch (error) {
    warn(`runs at the usual priority: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Whether it has not ended yet. */
const running = (l: Launched) => l.child.exitCode === null && l.child.signalCode === null && l.child.pid !== undefined

/** Ends the whole tree on Windows, where a process's own kill takes only that process. */
function terminate(child: ChildProcess, log: (message: string) => void): void {
  if (process.platform !== 'win32') {
    child.kill('SIGTERM')
    return
  }
  spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }).on('error', (error) =>
    log(`taskkill failed: ${error.message}`),
  )
}

/**
 * Asks `l` to stop as `stop` says and resolves once it exited: the stop line, then stdin closed, which a server that
 * exits when its parent is gone also takes as the sign; then the terminate signal, then the kill. One whose end does not
 * come even then is left behind, or the kernel would never close.
 */
async function end(l: Launched, stop: ProcessSpec['stop'], log: (message: string) => void): Promise<void> {
  if (running(l)) {
    if (stop?.line !== undefined && !l.stdinError) l.child.stdin?.write(`${stop.line}\n`)
    l.child.stdin?.end()
    if (stop?.line === undefined || !(await within(l.ended, stop.graceMs ?? GRACE_MS))) {
      terminate(l.child, log)
      if (!(await within(l.ended, KILL_AFTER_MS))) l.child.kill('SIGKILL')
    }
  }
  await within(l.ended, GONE_MS)
}

/**
 * Whether a program that ended with `signal`, which the app did not send, ran out of the computer's memory. On Linux a
 * SIGKILL is `likely` the system taking it back: it counts what it kills, and `before` is that count from when the
 * program was started; where it does not count, it is taken for the system's. Where the count stayed, and on macOS, a
 * SIGKILL is a person's, or a program's that frees memory before the system does, as earlyoom: `possible`.
 */
export function shortOfMemory(signal: unknown, before: number | undefined): 'likely' | 'possible' | undefined {
  if (signal !== 'SIGKILL') return undefined
  if (process.platform !== 'linux') return 'possible'
  const now = oomKills()
  return before === undefined || now === undefined || now > before ? 'likely' : 'possible'
}

/** Why `name` ended by itself, for the user. */
function endedText(name: string, { code, signal }: Outcome, before: number | undefined): string {
  const why = signal ? `信号 ${signal}` : `代码 ${code}`
  // The plugins tell these apart by their words, for sentences of their own.
  switch (shortOfMemory(signal, before)) {
    case 'likely':
      return `${name} 意外退出，可能是内存不足（${why}）`
    case 'possible':
      return `${name} 被系统或其他程序结束，内存不足时也会这样（${why}）`
    case undefined:
      return `${name} 已退出（${why}）`
  }
}

/** `message` with the lines that say why, as a failure carries them. */
const withTail = (message: string, tail: readonly string[]) => new Error(tail.length ? `${message}\n${tail.join('\n')}` : message)

/** Each live program the kernel started, so it can kill them when its own process exits without closing them. */
const live = new Set<ChildProcess>()
let exitHooked = false

/** Kills what is still running as the kernel's process exits; only synchronous calls run then. */
function killLive(): void {
  for (const child of live) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true })
    else child.kill('SIGKILL')
  }
}

/** What the supervisor runs for every program: its environment, its lines and its end. */
class Launcher {
  readonly #deps: ProcessDeps
  readonly #owner: ProcessOwner

  constructor(deps: ProcessDeps, owner: ProcessOwner) {
    this.#deps = deps
    this.#owner = owner
  }

  log(level: LogLevel, message: string): void {
    this.#deps.log(this.#owner.id, level, this.#owner.words?.(message) ?? message)
  }

  /** Base environment, then the Net service's, then the libraries' folders, then the spec's own. */
  async environment(spec: z.infer<typeof runSpecSchema>): Promise<Env> {
    let env: Env = { ...pluginEnvironment(), ...(await this.#deps.net.env(spec.net ?? [])) }
    const components = spec.components ?? []
    if (components.length) env = libraryEnv(await Promise.all(components.map((id) => this.#deps.components.need(id))), env)
    return { ...env, ...spec.env }
  }

  /**
   * Why the system could not do `what`, in words, and the lines below them as `withTail` takes them: its own words,
   * which go to the log too.
   */
  unable(what: string, error: unknown): [message: string, said: string[]] {
    const { message, detail } = worded(because(what, error))
    if (detail === undefined) return [message, []]
    this.log('warn', detail)
    return [message, [detail]]
  }

  launch(spec: z.infer<typeof runSpecSchema>, args: string[], env: Env, line: (stream: Stream, line: string) => void): Launched {
    const { name, command, cwd, log: options } = spec
    if (unlockedInstall(command, args)) this.log('warn', `未锁定的运行时安装：${[command, ...args].join(' ')}`)
    const skip = options?.skip
    const matches = skip === true || skip === undefined ? undefined : containsAny(skip)
    const before = oomKills()
    const child = spawn(command, args, { ...(cwd ? { cwd } : {}), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const ended = new Promise<Outcome>((resolve) => {
      // After the exit, once its output is read to the end, so the tail holds its last words.
      child.once('close', (code, signal) => resolve({ code, signal }))
      child.on('error', (error) => {
        // Without a pid it never started, and no exit follows; with one, it is a failed kill, and the exit still comes.
        if (child.pid === undefined) resolve({ code: null, signal: null, error })
        else this.log('error', `${name}: ${error.message}`)
      })
    })
    const l: Launched = { child, ended, oomKills: before, tail: [] }
    if (child.pid !== undefined) {
      if (!exitHooked) process.on('exit', killLive)
      exitHooked = true
      live.add(child)
      const nice = spec.nice ?? this.#owner.nice
      if (nice !== undefined) giveWay(child, nice, (message) => this.log('warn', `${name}: ${message}`))
    }
    void ended.then(() => live.delete(child))
    // A write to a program that is going away fails (EPIPE) before its exit is seen; the next write says so.
    child.stdin.on('error', (error) => (l.stdinError = error))
    readLines(child.stdout, (text) => line('stdout', text))
    readLines(child.stderr, (text) => {
      line('stderr', text)
      if (skip === true || !text.trim() || matches?.(text)) return
      const kept = text.slice(0, KEPT_LINE)
      l.tail.push(kept)
      if (l.tail.length > TAIL) l.tail.shift()
      if (!this.#owner.quiet) this.log(stderrLevel(kept, options?.stderr), `${name}: ${kept}`)
    })
    return l
  }
}

/** What a program's `ready()` rejects with when it is not up, with which way it failed for the plugin that asked. */
export class StartError extends Error {
  readonly code: StartFailure

  constructor(code: StartFailure, message: string) {
    super(message)
    this.name = 'StartError'
    this.code = code
  }
}

type LineListener = (stream: Stream, line: string) => void

/** One program the kernel keeps running for a plugin: the kernel's side of a plugin's `Supervised`. */
export class SupervisedProcess {
  readonly name: string
  readonly #spec: z.infer<typeof processSpecSchema>
  readonly #launcher: Launcher
  readonly #now: () => number
  readonly #changed: () => void
  readonly #lines = new Set<LineListener>()
  readonly #exits = new Set<(error: Error) => void>()
  readonly #states = new Set<(state: ProcessState, ended?: Error) => void>()
  #state: ProcessState = 'idle'
  #launched: Launched | undefined
  #port: number | undefined
  #starting: Promise<{ port?: number }> | undefined
  /**
   * Lines written while it starts and is not spawned yet, which can take minutes while a library downloads; they go to
   * its stdin once it is, and with a start that fails, its end tells whoever wrote them.
   */
  #held: string[] | undefined
  /** Counts the stops, so a start still finding its port and environment knows it was called off. */
  #stops = 0
  /** Why it last went down, and with what lines; a restart wait refuses `ready()` with it. */
  #failure: { code: StartFailure; message: string; error: Error } | undefined
  /** The end of the restart wait, and the wait it was. */
  #until = 0
  #lastWait: number | undefined
  #upSince: number | undefined
  #waitTimer: NodeJS.Timeout | undefined
  #closed = false
  #closing: Promise<void> | undefined

  constructor(spec: z.infer<typeof processSpecSchema>, launcher: Launcher, changed: () => void, now: () => number) {
    this.name = spec.name
    this.#spec = spec
    this.#launcher = launcher
    this.#changed = changed
    this.#now = now
  }

  /** It uses the GPU, so it is stopped when it does not free its memory for another runtime in time. */
  get gpu(): boolean {
    return this.#spec.gpu === true
  }

  state(): ProcessState {
    return this.#state === 'backoff' && this.#now() >= this.#until ? 'exited' : this.#state
  }

  info(): PluginProcess {
    const pid = this.#launched && running(this.#launched) ? this.#launched.child.pid : undefined
    return {
      name: this.name,
      state: this.state(),
      ...(pid !== undefined ? { pid } : {}),
      ...(pid !== undefined && this.#port !== undefined ? { port: this.#port } : {}),
      ...(this.#failure && pid === undefined ? { lastError: this.#failure.message } : {}),
    }
  }

  ready(): Promise<{ port?: number }> {
    if (this.#closed) return Promise.reject(new Error(`${this.name} 已停用`))
    switch (this.state()) {
      case 'ready':
        return Promise.resolve(this.#port === undefined ? {} : { port: this.#port })
      case 'starting':
        return this.#starting!
      case 'backoff': {
        const seconds = Math.ceil((this.#until - this.#now()) / 1000)
        return Promise.reject(new StartError(this.#failure!.code, `${this.#failure!.error.message}\n${seconds} 秒后可以再启动`))
      }
      case 'idle':
      case 'exited':
        this.#starting = this.#start().finally(() => (this.#starting = undefined))
        return this.#starting
    }
  }

  write(line: string): void {
    if (this.#held) {
      this.#held.push(line)
      return
    }
    const launched = this.#launched
    if (!launched || !running(launched)) throw new Error(`${this.name} 没有在运行`)
    if (launched.stdinError) throw withTail(...this.#launcher.unable(`${this.name} 不再接受输入`, launched.stdinError))
    launched.child.stdin?.write(`${line}\n`)
  }

  onLine(listener: LineListener): () => void {
    this.#lines.add(listener)
    return () => this.#lines.delete(listener)
  }

  onExit(listener: (error: Error) => void): () => void {
    this.#exits.add(listener)
    return () => this.#exits.delete(listener)
  }

  /** Hears every change of state, with why it ended when it just did; for whoever mirrors it, such as a plugin's process. */
  onState(listener: (state: ProcessState, ended?: Error) => void): () => void {
    this.#states.add(listener)
    return () => this.#states.delete(listener)
  }

  async stop(): Promise<void> {
    this.#stops++
    const launched = this.#launched
    if (!launched || !running(launched)) return
    launched.stopped = true
    await end(launched, this.#spec.stop, (message) => this.#launcher.log('error', message))
  }

  /** Stops it for good, as its plugin stopped or let it go; once, however often it is asked. */
  close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#waitTimer)
    return (this.#closing ??= this.stop())
  }

  #set(state: ProcessState, ended?: Error): void {
    this.#state = state
    this.#changed()
    for (const listener of this.#states) listener(state, ended)
    if (ended) for (const listener of this.#exits) listener(ended)
  }

  async #start(): Promise<{ port?: number }> {
    const spec = this.#spec
    const stops = this.#stops
    this.#port = undefined
    this.#set('starting')
    this.#held = []
    let launched: Launched
    try {
      const [port, env] = await Promise.all([spec.port ? freePort() : undefined, this.#launcher.environment(spec)])
      if (stops !== this.#stops) throw this.#stopped()
      this.#port = port
      const args = port === undefined ? spec.args : spec.args.map((arg) => arg.replaceAll('{port}', String(port)))
      launched = this.#launcher.launch(spec, args, env, (stream, line) => {
        for (const listener of this.#lines) listener(stream, line)
      })
    } catch (error) {
      this.#held = undefined
      if (stops !== this.#stops) throw error
      // A free port, the environment or a library could not be had.
      throw this.#failed('never-ran', ...this.#launcher.unable(`${this.name} 无法启动`, error))
    }
    this.#launched = launched
    for (const line of this.#held ?? []) launched.child.stdin?.write(`${line}\n`)
    this.#held = undefined
    const gone = launched.ended.then((outcome) => {
      if (launched.stopped) return this.#stopped()
      if (launched.ending !== undefined) return this.#failed('timed-out', launched.ending, launched.tail)
      if (outcome.error) return this.#failed('never-ran', ...this.#launcher.unable(`${this.name} 无法启动`, outcome.error))
      return this.#failed('exited', endedText(this.name, outcome, launched.oomKills), launched.tail)
    })
    const first = await Promise.race([this.#readiness(launched).then(() => null), gone])
    // Readiness also ends when the program does, or was to as its time was up; then why it ended is the answer.
    if (first || launched.ending !== undefined || !running(launched)) throw first ?? (await gone)
    this.#upSince = this.#now()
    this.#set('ready')
    return this.#port === undefined ? {} : { port: this.#port }
  }

  /** Resolves once it is up as `ready` says, or it ended; it ends it when the time is up. */
  async #readiness(launched: Launched): Promise<void> {
    const { ready } = this.#spec
    if (!ready) return new Promise<void>((resolve) => launched.child.once('spawn', () => resolve()))
    const timeout = ready.timeoutMs ?? READY_TIMEOUT_MS
    const up =
      'line' in ready
        ? new Promise<void>((resolve) => {
            const wanted = containsAny(ready.line)
            const off = this.onLine((stream, line) => {
              if (stream !== 'stdout' || !wanted(line)) return
              off()
              resolve()
            })
            void launched.ended.then(() => {
              off()
              resolve()
            })
          })
        : this.#poll(launched, `http://127.0.0.1:${this.#port}${ready.http}`)
    if (await within(up, timeout)) return
    launched.ending = `${this.name} 在 ${Math.round(timeout / 1000)} 秒内没有就绪`
    await end(launched, {}, (message) => this.#launcher.log('error', message))
  }

  /** Asks `url` every READY_POLL_MS until it answers 2xx, or the program ended. */
  async #poll(launched: Launched, url: string): Promise<void> {
    while (running(launched) && launched.ending === undefined) {
      const ok = await fetch(url, { signal: AbortSignal.timeout(READY_REQUEST_MS) }).then(
        (response) => response.ok,
        // Not listening yet, or not answering yet: it is asked again.
        () => false,
      )
      if (ok) return
      await within(launched.ended, READY_POLL_MS)
    }
  }

  /** It stopped on request: idle, until the next `ready()`. */
  #stopped(): Error {
    const error = new Error(`${this.name} 已停止`)
    this.#upSince = undefined
    this.#set('idle', error)
    return error
  }

  /** It went down by itself, or failed to start; with a restart policy, `ready()` waits out the next wait. */
  #failed(code: StartFailure, message: string, tail: readonly string[]): StartError {
    const now = this.#now()
    const error = withTail(message, tail)
    this.#failure = { code, message, error }
    this.#launcher.log('warn', message)
    const restart = this.#spec.restart && { ...RESTART, ...this.#spec.restart }
    const stable = restart !== undefined && this.#upSince !== undefined && now - this.#upSince >= restart.stableMs
    this.#upSince = undefined
    // Whoever hears of its end is told that alone: the way it failed is for the one who asked it to start.
    const failed = new StartError(code, error.message)
    if (!restart || this.#closed) {
      this.#set('exited', error)
      return failed
    }
    const wait = this.#lastWait === undefined || stable ? restart.initialMs : Math.min(this.#lastWait * 2, restart.maxMs)
    this.#lastWait = wait
    this.#until = now + wait
    clearTimeout(this.#waitTimer)
    // Tells settings and the plugin once it may start again; nothing needs to wait for that.
    this.#waitTimer = setTimeout(() => this.#set('exited'), wait).unref()
    this.#set('backoff', error)
    return failed
  }
}

/** What a plugin can stop of what runs for it. */
interface Entry {
  close(): Promise<void>
  /** A program run to its end: its process id once it started, so its GPU memory is told as its plugin's. */
  pid?: number
}

/** Runs and stops the programs of every plugin. */
export class ProcessSupervisor {
  readonly #deps: ProcessDeps
  readonly #now: () => number
  /** Each plugin's programs, by the handle its process gave them. */
  readonly #owners = new Map<string, Map<string, Entry>>()
  /** A plugin's programs being stopped, which another stop waits for too. */
  readonly #stopping = new Map<string, Promise<void>>()

  constructor(deps: ProcessDeps) {
    this.#deps = deps
    this.#now = deps.now ?? Date.now
  }

  #add(owner: string, handle: string, entry: Entry): void {
    const entries = this.#owners.get(owner) ?? new Map<string, Entry>()
    if (entries.has(handle)) throw new Error(`进程 ${handle} 已经存在`)
    entries.set(handle, entry)
    this.#owners.set(owner, entries)
  }

  /** The program `handle` of `owner`'s; undefined when it has none of that handle, or it ended. */
  get(owner: string, handle: string): SupervisedProcess | undefined {
    const entry = this.#owners.get(owner)?.get(handle)
    return entry instanceof SupervisedProcess ? entry : undefined
  }

  /** A program to keep running for `owner`; nothing starts until its `ready()`. */
  supervise(owner: ProcessOwner, handle: string, spec: z.infer<typeof processSpecSchema>): SupervisedProcess {
    const supervised = new SupervisedProcess(spec, new Launcher(this.#deps, owner), () => this.#deps.changed(owner.id), this.#now)
    this.#add(owner.id, handle, supervised)
    this.#deps.changed(owner.id)
    return supervised
  }

  /**
   * Runs a program for `owner` to its end, `line` hearing what it writes; `stop(owner, handle)` ends it early. Rejects
   * only when it could not be started.
   */
  async run(
    owner: ProcessOwner,
    handle: string,
    spec: z.infer<typeof runSpecSchema>,
    line: (stream: Stream, line: string) => void,
  ): Promise<{ code: number | null; tail: string[] }> {
    const launcher = new Launcher(this.#deps, owner)
    let launched: Launched | undefined
    let ended = false
    const stop = async () => {
      ended = true
      if (launched) await end(launched, spec.stop, (message) => launcher.log('error', message))
    }
    const entry: Entry = { close: stop }
    this.#add(owner.id, handle, entry)
    let timer: NodeJS.Timeout | undefined
    try {
      const env = await launcher.environment(spec)
      if (ended) return { code: null, tail: [] }
      launched = launcher.launch(spec, spec.args, env, line)
      entry.pid = launched.child.pid
      if (spec.timeoutMs !== undefined) timer = setTimeout(() => void stop(), spec.timeoutMs)
      const outcome = await launched.ended
      if (outcome.error) throw withTail(...launcher.unable(`${spec.name} 无法启动`, outcome.error))
      return { code: outcome.code, tail: [...launched.tail] }
    } finally {
      clearTimeout(timer)
      if (this.#owners.get(owner.id)?.get(handle) === entry) this.#owners.get(owner.id)!.delete(handle)
    }
  }

  /** Stops `owner`'s program `handle`, kept running or run to its end; one it does not have is done already. */
  async stop(owner: string, handle: string): Promise<void> {
    const entry = this.#owners.get(owner)?.get(handle)
    if (entry instanceof SupervisedProcess) await entry.stop()
    else await entry?.close()
  }

  /** Stops `owner`'s supervised program `handle` for good and forgets it, so settings list it no more. */
  async dispose(owner: string, handle: string): Promise<void> {
    const program = this.get(owner, handle)
    if (!program) return
    // Forgotten only once it exited, so a plugin stopping meanwhile still waits for it.
    await program.close()
    if (this.#owners.get(owner)?.delete(handle)) this.#deps.changed(owner)
  }

  /** `owner`'s supervised programs, for settings. */
  list(owner: string): PluginProcess[] {
    return [...(this.#owners.get(owner)?.values() ?? [])].flatMap((e) => (e instanceof SupervisedProcess ? [e.info()] : []))
  }

  /** The plugin each program that runs belongs to, by its process id, to tell whose the GPU's memory is. */
  pids(): Map<number, string> {
    return new Map(
      [...this.#owners].flatMap(([owner, entries]) =>
        [...entries.values()].flatMap((e) => {
          const pid = e instanceof SupervisedProcess ? e.info().pid : e.pid
          return pid === undefined ? [] : [[pid, owner] as const]
        }),
      ),
    )
  }

  /** Stops `owner`'s supervised programs that use the GPU (`gpu`); each starts again at its next `ready()`. */
  async stopGpu(owner: string): Promise<void> {
    const entries = [...(this.#owners.get(owner)?.values() ?? [])]
    await Promise.all(entries.flatMap((e) => (e instanceof SupervisedProcess && e.gpu ? [e.stop()] : [])))
  }

  /** Stops every program of `owner`'s, as its process stopped or crashed; resolves once all have exited or were left behind. */
  stopOwner(owner: string): Promise<void> {
    const entries = this.#owners.get(owner)
    this.#owners.delete(owner)
    const before = this.#stopping.get(owner)
    if (!entries?.size) return before ?? Promise.resolve()
    this.#deps.changed(owner)
    const all = Promise.all([before, ...[...entries.values()].map((e) => e.close())]).then(() => undefined)
    this.#stopping.set(owner, all)
    void all.then(() => this.#stopping.get(owner) === all && this.#stopping.delete(owner))
    return all
  }

  /** Stops every program of every plugin. */
  async close(): Promise<void> {
    await Promise.all([...this.#owners.keys()].map((owner) => this.stopOwner(owner)))
    await Promise.all(this.#stopping.values())
  }
}
