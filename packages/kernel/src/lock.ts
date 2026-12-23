/**
 * Locks that keep a second process out of a folder: a kernel's data folder, the project it has open, a worker's data
 * folder. A lock is a file holding its holder's pid, the id of the machine it runs on, when that machine started and
 * the machine's name, and a lock left by a process that is gone is taken over: one that died, one from before the
 * machine last started, whose pid may be another's by now, and one naming this very process that it does not hold, as
 * after a container restarts with the same pids. A project may sit in a folder machines share over a network, so a
 * lock on it from another machine, whose processes cannot be looked at from here, is never taken over. A data folder
 * is the machine's own, so a lock on it naming another machine is one from before the container it runs in was made
 * anew, and is judged as this machine's.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, uptime } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { KernelError } from './shared/rpc'

/** Who holds a lock. */
export interface Holder {
  pid: number
  /** The name of the machine it runs on, for people. */
  host: string
  /** Whether that machine is another than this one. */
  elsewhere: boolean
  /** When that machine started, in ms. */
  booted: number
}

/** How far two readings of when this machine started may differ and still be one start: the clock may be set meanwhile. */
const BOOT_SLACK_MS = 60_000
const BOOTED = Math.round(Date.now() - uptime() * 1000)

/**
 * How long a lock not yet whole is waited for before it counts as left half made. Where links do not work it is made
 * empty and written a moment later (see `create`), which takes microseconds on a local disk and may take a network or
 * USB one a little longer.
 */
const WRITING_PAUSE_MS = 20
const WRITING_TRIES = 25

/** What `link` fails with on file systems that have no hard links: FAT and exFAT drives, some network and FUSE mounts. */
const NO_LINKS = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']

const run = promisify(execFile)
const missing = (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
  throw error
}

/**
 * This machine's id, which renaming the machine does not change: the one the system keeps, or its name where it keeps
 * none, as most containers do not.
 */
async function machineId(): Promise<string> {
  if (process.platform === 'darwin') {
    const { stdout } = await run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
    return /"IOPlatformUUID" = "([^"]+)"/.exec(stdout)?.[1] ?? hostname()
  }
  if (process.platform === 'win32') {
    const { stdout } = await run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'])
    return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(stdout)?.[1] ?? hostname()
  }
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    const id = (await readFile(file, 'utf8').catch(missing)).trim()
    if (id) return id
  }
  return hostname()
}

let machine: Promise<string> | undefined
const thisMachine = () => (machine ??= machineId())

/** What a lock this process holds says; it ends in a line break, so a lock cut short is told from a whole one. */
const mine = async () => `${process.pid}\n${await thisMachine()}\n${BOOTED}\n${hostname()}\n`

/** The locks this process holds, the second locks of takeovers under way included. */
const held = new Set<string>()

/** Refused because a process still running holds the lock. */
export class Held extends Error {
  readonly holder: Holder

  constructor(holder: Holder) {
    super(`held by pid ${holder.pid} on ${holder.host}`)
    this.name = 'Held'
    this.holder = holder
  }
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

/**
 * What lock file `lock` says, as written; null when there is none. Its holder is null when it is not a whole lock: one
 * being written, one left half made, or anything else in its place.
 */
async function read(lock: string): Promise<{ text: string; holder: Holder | null } | null> {
  const text = await readFile(lock, 'utf8').catch((error: unknown) => {
    // Its holder let it go meanwhile.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (text === null) return null
  const lines = text.split('\n')
  const [pid, id, booted, host] = lines.map((line) => line.trim())
  const n = Number(pid)
  if (lines.length !== 5 || lines[4] !== '' || !Number.isSafeInteger(n) || n <= 0) return { text, holder: null }
  return { text, holder: { pid: n, host: host || id!, elsewhere: id !== (await thisMachine()), booted: Number(booted) } }
}

/**
 * Whether the process `holder` names is gone. With `shared`, another machine's processes cannot be looked at from
 * here: they hold.
 */
function gone(lock: string, holder: Holder | null, shared: boolean): boolean {
  if (holder === null) return true
  const { pid, elsewhere, booted } = holder
  if (shared && elsewhere) return false
  if (pid === process.pid) return !held.has(lock)
  if (Math.abs(booted - BOOTED) > BOOT_SLACK_MS) return true
  return !alive(pid)
}

/**
 * Makes this process the holder of lock file `lock` until the function returned is called; throws `Held` while
 * another holds it. `shared` is for a folder other machines may use too (see the top of this file), a project's, which
 * has to be there: where it is gone, its disk not mounted say, one made here would stand in its place.
 */
export async function takeLock(lock: string, shared: boolean): Promise<() => Promise<void>> {
  if (!shared) await mkdir(dirname(lock), { recursive: true })
  const text = await mine()
  const finished = `${lock}.${randomUUID()}`
  await writeFile(finished, text, { mode: 0o600 })
  try {
    await hold(lock, finished, text, shared)
  } finally {
    await rm(finished, { force: true })
  }
  return () => release(lock, text)
}

/**
 * Makes file `lock` hold `text`, unless it is there; false when it is. It links `finished`, a file that holds it, to
 * that name, so the file is never seen half written. Where the file system has no links, it creates the file only if it
 * is not there and writes it, so it is whole a moment later.
 */
export async function createWhole(lock: string, finished: string, text: string | Uint8Array): Promise<boolean> {
  try {
    await link(finished, lock)
    return true
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'EEXIST') return false
    if (!NO_LINKS.includes(code ?? '')) throw error
  }
  try {
    await writeFile(lock, text, { flag: 'wx', mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

/**
 * Makes `lock` this process's. A lock whose holder is gone is removed only under a second lock named after its pid,
 * and only while it still says what it said: of several processes taking it over at once, one removes it and makes its
 * own, and the others find that one. The second lock is taken over the same way if its holder went meanwhile.
 */
async function hold(lock: string, finished: string, text: string, shared: boolean): Promise<void> {
  let waited = 0
  for (;;) {
    if (await createWhole(lock, finished, text)) {
      held.add(lock)
      return
    }
    const found = await read(lock)
    if (found === null) continue
    if (found.holder === null && waited++ < WRITING_TRIES) {
      await delay(WRITING_PAUSE_MS)
      continue
    }
    if (found.holder && !gone(lock, found.holder, shared)) throw new Held(found.holder)
    const takeover = `${lock}.takeover-${found.holder?.pid ?? 0}`
    await hold(takeover, finished, text, shared)
    try {
      if ((await read(lock))?.text === found.text) await rm(lock, { force: true })
    } finally {
      await release(takeover, text)
    }
  }
}

/** Removes lock file `lock` if this process holds it, saying `text`, so a lock another process took is left alone. */
async function release(lock: string, text: string): Promise<void> {
  held.delete(lock)
  if ((await read(lock))?.text === text) await rm(lock, { force: true })
}

/**
 * Removes the second locks (see `hold`) left in `dir` by processes that went while taking over lock `name` there. Run
 * by the process holding that lock, which every other is refused at, so none is taking over meanwhile.
 */
export async function sweepTakeovers(dir: string, name: string): Promise<void> {
  for (const file of await readdir(dir)) {
    if (!file.startsWith(`${name}.takeover-`)) continue
    const takeover = join(dir, file)
    const found = await read(takeover)
    if (found && gone(takeover, found.holder, false)) await rm(takeover, { force: true })
  }
}

/** The lock a kernel holds on its data folder and on the project it has open. */
export const LOCK = '.lock'

/** Takes the lock on data folder `dataDir`, refusing while another kernel uses it. */
export async function lockDataFolder(dataDir: string): Promise<() => Promise<void>> {
  const lock = join(dataDir, LOCK)
  return takeLock(lock, false).catch((error: unknown) => {
    if (error instanceof Held)
      throw new Error(`另一个 PiCreation 正在使用这个数据文件夹。确认没有别的 PiCreation 在运行后，删除 ${lock} 再启动`)
    throw error
  })
}

/**
 * Whether a live process holds the lock on data folder `dataDir`, judged as `lockDataFolder` judges it, so a server
 * can wait for a kernel it stopped to let go before starting another on the folder.
 */
export async function dataFolderHeld(dataDir: string): Promise<boolean> {
  const lock = join(dataDir, LOCK)
  const found = await read(lock)
  return found !== null && !gone(lock, found.holder, false)
}

/**
 * Why the project whose lock is `lock` is in use by `holder`, in words for the person. Another machine's lock is never
 * taken over, so they are told which file to remove once that machine is done with it.
 */
const inUse = (holder: Holder, lock: string) =>
  holder.elsewhere ? `「${holder.host}」正在使用这个项目。确认它已经关闭这个项目后，删除 ${lock}` : '另一个 PiCreation 正在使用这个项目'

/** Takes the lock on the project in `dir`, refusing while another kernel has it open. */
export async function lockProject(dir: string): Promise<() => Promise<void>> {
  const lock = join(dir, LOCK)
  return takeLock(lock, true).catch((error: unknown) => {
    if (error instanceof Held) throw new KernelError('refused', inUse(error.holder, lock))
    throw error
  })
}

/**
 * Refuses while another kernel has the project in `dir` open: its session writes the file, and the folder is not to
 * move under it.
 */
export async function refuseInUse(dir: string): Promise<void> {
  const lock = join(dir, LOCK)
  const found = await read(lock)
  if (found?.holder && !gone(lock, found.holder, true)) throw new KernelError('refused', inUse(found.holder, lock))
}
