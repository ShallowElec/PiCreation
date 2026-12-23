/**
 * What tells a running process from an earlier one of the same pid. Systems give a pid out again once its process ended:
 * after a crash another program may have it, and in a container, where pids start small at each start, the next one soon
 * does. So a lock (`lock.ts`) names its holder by a mark besides its pid.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { promisify } from 'node:util'

/** What a lock asks the system about processes; tests give made-up ones. */
export interface Processes {
  /** Whether process `pid` runs. */
  alive(pid: number): boolean
  /** The mark of process `pid`, on Windows of this very process only; empty when the system does not say. */
  mark(pid: number): Promise<string>
  /** Whether process `pid` is the one marked `mark`; null when that cannot be told. */
  is(pid: number, mark: string): Promise<boolean | null>
  /**
   * Whether the process marked `mark` was started since this computer last was, on this computer: true also of one out of
   * sight from here, as in a container; null when that cannot be told.
   */
  sameStart(mark: string): Promise<boolean | null>
}

/** Whether process `pid` runs; one of another user's is still running. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The mark of a process that ended and only waits for its parent to hear of it: no lock says this. */
const ENDED = 'ended'

/** The boot, which containers share with the computer they run on, but for those of LXC and systemd-nspawn. */
const linuxBoot = async () => (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()

/** The boot, which the clock does not change, and the tick after it at which the process started. */
async function linuxMark(pid: number): Promise<string> {
  const [boot, stat] = await Promise.all([linuxBoot(), readFile(`/proc/${pid}/stat`, 'utf8')])
  // From the third field on: the second, the name, stands in brackets and may hold spaces and brackets of its own.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return fields[0] === 'Z' || fields[0] === 'X' ? ENDED : `${boot}-${fields[19]}`
}

/** When the process started, to the second: the system notes it once, so a clock set later does not change it. */
async function macMark(pid: number): Promise<string> {
  const env = { LC_ALL: 'C', TZ: 'UTC' }
  const { stdout } = await promisify(execFile)('/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], { env })
  const [state = '', ...started] = stdout.trim().split(/\s+/)
  return state.startsWith('Z') ? ENDED : started.join(' ')
}

const linuxSameStart = (mark: string) =>
  linuxBoot().then(
    (boot) => mark.startsWith(`${boot}-`),
    () => null,
  )
/** Neither a mark of macOS nor one of Windows names the start of the computer. */
const unknownStart = () => Promise.resolve(null)

/** By the start of processes, which the system tells of any. */
function byStart(read: (pid: number) => Promise<string>, sameStart: Processes['sameStart']): Processes {
  // A process that is gone, or one the system tells nothing of, has no mark, and its lock is judged by the pid alone.
  const mark = (pid: number) => read(pid).catch(() => '')
  return {
    alive,
    mark,
    is: async (pid, marked) => {
      const now = await mark(pid)
      return now === '' ? null : now === marked
    },
    sameStart,
  }
}

/** How long a pipe may take to answer; one that is there but busy belongs to a process that runs. */
const ANSWER_MS = 1000

/**
 * By a named pipe the process listens on under a random name, its mark, which the system removes as the process ends:
 * Windows tells when another process started only through a program that takes half a second to start. `address` is
 * where the pipe of a mark is.
 */
export function byPipe(address = (mark: string) => `\\\\.\\pipe\\picreation-${mark}`): Processes {
  let listening: Promise<string> | undefined
  const listen = () =>
    new Promise<string>((resolve) => {
      const mark = randomUUID()
      const server = createServer((socket) => socket.destroy())
      // Without a pipe the lock is judged by the pid alone.
      server.on('error', () => resolve(''))
      server.listen(address(mark), () => resolve(mark)).unref()
    })
  return {
    alive,
    mark: () => (listening ??= listen()),
    is: (_, mark) => {
      // A lock in a project may come from anywhere, and an address made of its text could lead to another computer.
      if (!/^[0-9a-f-]{36}$/.test(mark)) return Promise.resolve(null)
      const { promise, resolve } = Promise.withResolvers<boolean | null>()
      const socket = connect(address(mark), () => resolve(true))
      socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ENOENT' ? false : null))
      socket.setTimeout(ANSWER_MS, () => resolve(null))
      return promise.finally(() => socket.destroy())
    },
    sameStart: unknownStart,
  }
}

export const system: Processes =
  process.platform === 'win32'
    ? byPipe()
    : process.platform === 'darwin'
      ? byStart(macMark, unknownStart)
      : byStart(linuxMark, linuxSameStart)
