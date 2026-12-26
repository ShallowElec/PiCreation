/**
 * Programs the kernel runs for a plugin, such as a Python engine or a local server: `context.process`. The kernel
 * spawns them, not the plugin's process, so it sees and stops every one: they stop when their plugin stops or crashes,
 * and when the app quits.
 */
import type { CancelSignal } from './backend'
import type { ComponentId } from './services'

/** What to start, and how the kernel knows it is up, restarts it and stops it. */
export interface ProcessSpec {
  /** Names it in the log and in settings, such as `ComfyUI`. */
  name: string
  command: string
  /** `{port}` in any of them is replaced by the port the kernel found free (see `port`). */
  args: string[]
  /** An absolute folder; the kernel's own when left out. */
  cwd?: string
  /**
   * Set on top of what it gets anyway: the kernel's environment, but for its token, and the variables of `net` and
   * `components`.
   */
  env?: Record<string, string>
  /**
   * Upstreams it downloads from, by the ids the mirror rules give them (such as `pypi`, `pytorch` or `huggingface`): it
   * gets the proxy and, for each, the variables of the mirror the Net service chose. An unknown id adds nothing.
   */
  net?: string[]
  /** How much it gives way to other programs, as `nice` counts it, up to 19; as much as the kernel when left out. */
  nice?: number
  /** Shared libraries it loads, each needed first and its folder put where the system's loader looks. */
  components?: ComponentId[]
  /** Finds a free port on 127.0.0.1 for it, which replaces `{port}` in `args`. */
  port?: boolean
  /**
   * It holds GPU memory: when another runtime needs the GPU and the plugin does not free its memory within 30 s
   * (`context.gpu.onReclaim`), the kernel stops it, and the next `ready()` starts it again.
   */
  gpu?: boolean
  /**
   * How the kernel knows it is up: an HTTP route on its port (a path such as `/system_stats`, which needs `port`),
   * asked every 500 ms until it answers 2xx, or a line on its stdout that contains `line`, or one of several, as plain
   * text, not a pattern. Without it, it is up once it started. Either way it is given `timeoutMs` (180 s when left out),
   * then stopped as failed.
   */
  ready?: { http: string; timeoutMs?: number } | { line: string | string[]; timeoutMs?: number }
  /**
   * With this, `ready()` after it exited or failed to start is refused for a wait that starts at `initialMs` (1 s),
   * doubles after each failure up to `maxMs` (60 s), and starts over once it stayed up `stableMs` (60 s); without it,
   * `ready()` starts it again at once.
   */
  restart?: { initialMs?: number; maxMs?: number; stableMs?: number }
  /**
   * How it is asked to stop: `line` is written to its stdin (such as a JSON shutdown request), then stdin is closed, and
   * it gets `graceMs` (5 s) to exit before it is terminated, and 10 s more before it is killed. Without a line it is
   * terminated at once. On Windows terminating kills its whole process tree.
   */
  stop?: { line?: string; graceMs?: number }
  /**
   * Its stderr goes to the app's log under the plugin, each line's level told from its words: `python` knows tracebacks
   * and Python's errors, `plain` (the default) warnings and errors in words. Lines that contain `skip`, or one of several,
   * as plain text, not a pattern (such as `it/s]` for progress bars), are left out of the log and of failure messages.
   * Set `skip` to `true` to leave out all stderr, including from `run()`'s tail. `onLine` still hears every line.
   */
  log?: { stderr?: 'python' | 'plain'; skip?: true | string | string[] }
}

/** Where a supervised program stands. */
export type ProcessState =
  /** Not started yet, or stopped by `stop()`. */
  | 'idle'
  | 'starting'
  | 'ready'
  /** It exited or failed to start, and `ready()` is refused until its restart wait is over. */
  | 'backoff'
  /** It exited or failed to start; `ready()` starts it again. */
  | 'exited'

/** Why a program is not up, as `code` on the error of its `ready()`. */
export type StartFailure =
  /** It never ran: its shared libraries, its environment or a free port could not be had, or the system did not run it. */
  | 'never-ran'
  /** It ran, and was stopped as it was not up in the time its `ready` gives it. */
  | 'timed-out'
  /** It ran, and ended by itself. */
  | 'exited'

/** One program the kernel supervises for the plugin; it starts at the first `ready()`. */
export interface Supervised {
  readonly name: string
  state(): ProcessState
  /**
   * Starts it if it is not running and resolves once it is up, with its port; rejects when it fails to start, with its
   * last lines of stderr, and, during a restart wait, with why it went down: which way, its `code` says (`StartFailure`).
   * One stopped on request has none.
   */
  ready(): Promise<{ port?: number }>
  /** Writes `line` and a line break to its stdin; a line written while it starts goes in once it has been spawned. */
  write(line: string): void
  /** Hears each line it writes, without its line break, cut at 1,048,576 characters; returns how to stop. */
  onLine(listener: (stream: 'stdout' | 'stderr', line: string) => void): () => void
  /**
   * Hears every end of it, whether it crashed, failed to start or was stopped, with why; returns how to stop. The first
   * line of why is the app's, and says 可能是内存不足 where Linux killed it because the computer's memory ran
   * out; the lines below it are the program's last ones.
   */
  onExit(listener: (error: Error) => void): () => void
  /** Asks it to stop as `stop` says, and resolves once it has exited. */
  stop(): Promise<void>
  /**
   * Stops it as `stop()` does and lets it go: settings list it no more, and `ready()` is refused. For a program a new
   * `supervise()` replaces, such as a server started again with other arguments; otherwise it is kept until the plugin stops.
   */
  dispose(): Promise<void>
  /** Speaks the JSON-lines protocol of moss-server and the diffusers server with it; the same client every call. */
  jsonLines(): JsonLineClient
}

/** A line the program sent that is not an answer: an event, with the id of the request it is about, or none. */
export type JsonEvent = { event: string; id?: number } & Record<string, unknown>

/**
 * Requests `{"id", "method", "params"}` on stdin, one per line; on stdout `{"id", "result"}` or `{"id", "error": {code,
 * message, data?}}` answers them, and `{"event", "id"?}` lines are events. Lines on stdout that are not JSON are ignored.
 */
export interface JsonLineClient {
  /**
   * Sends a request and resolves with its result. It rejects with the error's message, and its `code` and `data` (when
   * an object) on the error, or when the program ends first, and at once when it is neither starting nor ready. Until
   * it is answered, `events` hears the events that carry its id.
   */
  request<T>(method: string, params?: object, events?: (event: JsonEvent) => void): Promise<T> & { id: number }
  /**
   * Hears the events no unanswered request's `events` takes: those without an id, those of a request without `events`,
   * and those after their request's answer.
   */
  onEvent(listener: (event: JsonEvent) => void): () => void
}

/** A program run to its end, such as an install step. */
export type RunSpec = Omit<ProcessSpec, 'port' | 'ready' | 'restart'> & {
  /** Stops it as `stop` says; the run then rejects with the signal's reason. */
  signal?: CancelSignal
  /** Stops it as `stop` says after this long; the run then resolves with how it ended. */
  timeoutMs?: number
  onLine?(stream: 'stdout' | 'stderr', line: string): void
}

export interface ProcessService {
  /** A program to keep running; nothing starts until its `ready()`. */
  supervise(spec: ProcessSpec): Supervised
  /** Runs a program to its end; `code` is null when it was ended by a signal, and `tail` its last lines of stderr. */
  run(spec: RunSpec): Promise<{ code: number | null; tail: string[] }>
}
