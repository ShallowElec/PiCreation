/**
 * Locks that keep a second process out of a folder: a kernel's data folder, the project it has open, a worker's data
 * folder. A lock is a file holding its holder's pid, the id of the machine it runs on, when that machine started, the
 * holder's mark (`processMark.ts`) and the machine's name, and a lock left by a process that is gone is taken over: one
 * that died, one whose pid another process has by now, and one naming this very process that it does not hold, as after
 * a container restarts with the same pids. Where the marks cannot tell, as in a lock from before they were written, a
 * running process of that pid holds unless the machine started since.
 *
 * The processes of another machine cannot be looked at from here. A project may sit in a folder machines share over a
 * network, so a lock on it from another machine is never taken over. A network may share the home a person's data folder
 * is in as well, and a server's root with its projects, so there a lock from another machine holds until someone says
 * otherwise, unless it names a container, which has no id but its name. What a worker keeps is the machine's own, and so
 * is the data of a server's kernels once the server holds its root: a lock there naming another machine is one from
 * before the container it runs in was made anew, or its disk moved, and is judged as this machine's.
 *
 * A container and the computer it runs on, or two containers one of which was given an id, see nothing of each other's
 * processes, though both can have the folder. Their marks tell that they run since the same start of one computer, so
 * such a lock may hold wherever it is. Only between two without ids, the one made anew cannot be told from the other,
 * and the lock is taken over.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, uptime } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { system, type Processes } from './processMark'
import { KernelError } from './shared/rpc'

/** Who holds a lock. */
export interface Holder {
  pid: number
  /** The id of the machine it runs on: its name where it has none of its own, as a container mostly has not. */
  id: string
  /** The name of that machine, for people. */
  host: string
  /** Whether that machine is another than this one. */
  elsewhere: boolean
  /** When that machine started, in ms. */
  booted: number
  /** What tells it from another process of its pid; empty when unknown. */
  mark: string
}

/** Whether the process a lock names is gone, holds it for certain, or may hold it. */
type Judged = 'gone' | 'holds' | 'may hold'

/** Whose folder a lock is in, which says what a lock from another machine means there (see the top of this file). */
type Folder = 'machine' | 'home' | 'shared'

interface LockOptions {
  /**
   * A pid the person says is no PiCreation's: its lock is taken over unless it holds for certain, and so is any other it
   * left, as a kernel that crashed leaves one on the project it had open too.
   */
  over?: number | undefined
  processes?: Processes | undefined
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

/**
 * What a lock this process holds says; it ends in a line break, so a lock cut short is told from a whole one. The mark
 * shares a line with when the machine started, as a version from before the marks takes a lock with a line more for one
 * left half made, and would take it over.
 */
const mine = async (processes: Processes) =>
  `${process.pid}\n${await thisMachine()}\n${`${BOOTED} ${await processes.mark(process.pid)}`.trimEnd()}\n${hostname()}\n`

/** Follow links and junctions. On a volume without file ids, compare the real paths with the platform's case rules. */
export async function sameDirectory(one: string, other: string): Promise<boolean> {
  if (one === other) return true
  try {
    const [a, b] = await Promise.all([stat(one, { bigint: true }), stat(other, { bigint: true })])
    if (a.ino && b.ino) return a.dev === b.dev && a.ino === b.ino
    const [left, right] = await Promise.all([realpath(one), realpath(other)])
    return relative(left, right) === ''
  } catch (error) {
    // A project whose folder disappeared or whose link broke must still be possible to leave.
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

/** The locks this process holds, the second locks of takeovers under way included. */
const held = new Set<string>()

/** The process the person said is no PiCreation's (`LockOptions.over`), for as long as this one runs. */
let discounted: Holder | undefined

/** Refused because a process holds the lock, for certain or, without `sure`, for all that can be told from here. */
export class Held extends Error {
  readonly holder: Holder
  readonly sure: boolean

  constructor(holder: Holder, sure: boolean, message = `held by pid ${holder.pid} on ${holder.host}`) {
    super(message)
    this.name = 'Held'
    this.holder = holder
    this.sure = sure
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
  const [pid, id, start, host] = lines.map((line) => line.trim())
  const [booted, ...mark] = start?.split(' ') ?? []
  const n = Number(pid)
  if (lines.length !== 5 || lines[4] !== '' || !Number.isSafeInteger(n) || n <= 0) return { text, holder: null }
  const elsewhere = id !== (await thisMachine())
  return { text, holder: { pid: n, id: id!, host: host || id!, elsewhere, booted: Number(booted), mark: mark.join(' ') } }
}

/** What has become of the process `holder` names, which holds `lock` in a folder of kind `folder`. */
async function judge(lock: string, holder: Holder | null, folder: Folder, processes = system): Promise<Judged> {
  if (holder === null) return 'gone'
  const judged = await judgeBySystem(lock, holder, folder, processes)
  const said = (['pid', 'id', 'booted', 'mark'] as const).every((key) => holder[key] === discounted?.[key])
  return said && judged === 'may hold' ? 'gone' : judged
}

/** `judge` by what the system says alone. */
async function judgeBySystem(lock: string, holder: Holder, folder: Folder, processes: Processes): Promise<Judged> {
  const { pid, id, host, elsewhere, booted, mark } = holder
  const sameStart = mark ? await processes.sameStart(mark) : null
  if (elsewhere) {
    const named = id !== host
    if (folder === 'shared' || (folder === 'home' && named)) return 'may hold'
    if (sameStart && (named || (await thisMachine()) !== hostname())) return 'may hold'
  }
  if (sameStart === false) return 'gone'
  if (pid === process.pid) {
    if (held.has(lock)) return 'holds'
    for (const own of held) {
      if (basename(own) === basename(lock) && (await sameDirectory(dirname(own), dirname(lock)))) return 'holds'
    }
    return 'gone'
  }
  // Asked first, so that a process that ends meanwhile is found gone.
  const same = mark ? await processes.is(pid, mark) : null
  if (!processes.alive(pid)) return 'gone'
  if (same !== null) return same ? 'holds' : 'gone'
  // The clock may have been set since, so it counts only where there is no mark.
  return !mark && Math.abs(booted - BOOTED) > BOOT_SLACK_MS ? 'gone' : 'may hold'
}

/**
 * Makes this process the holder of lock file `lock` until the function returned is called; throws `Held` while
 * another holds it. Makes the folder it is in when that is not there.
 */
export async function takeLock(lock: string, folder: Folder = 'machine', options: LockOptions = {}): Promise<() => Promise<void>> {
  await mkdir(dirname(lock), { recursive: true })
  return take(lock, folder, options)
}

/** Short, infrequent writes to the same files can come from several kernels of the same person. */
export async function lockOnceFree(lock: string): Promise<() => Promise<void>> {
  for (const deadline = Date.now() + 5000; ; await delay(20)) {
    try {
      return await takeLock(lock)
    } catch (error) {
      if (!(error instanceof Held) || Date.now() > deadline) throw error
    }
  }
}

/** `takeLock` in a folder that has to be there. */
async function take(lock: string, folder: Folder, options: LockOptions = {}): Promise<() => Promise<void>> {
  const text = await mine(options.processes ?? system)
  const finished = `${lock}.${randomUUID()}`
  await writeFile(finished, text, { mode: 0o600 })
  try {
    await hold(lock, finished, text, folder, options)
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
 * own, and the others find that one. The second lock is taken over the same way if its holder went meanwhile. One of
 * another machine counts as gone: it is held for a moment only, and two left behind, each asked about in turn, would
 * keep everyone out for good.
 */
async function hold(lock: string, finished: string, text: string, folder: Folder, { over, processes }: LockOptions): Promise<void> {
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
    const { holder } = found
    const judged = await judge(lock, holder, folder, processes)
    if (holder && judged === 'may hold' && holder.pid === over) discounted = holder
    else if (holder && judged !== 'gone') throw new Held(holder, judged === 'holds')
    const takeover = `${lock}.takeover-${holder?.pid ?? 0}`
    await hold(takeover, finished, text, 'machine', { processes })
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
    if (found && (await judge(takeover, found.holder, 'machine')) === 'gone') await rm(takeover, { force: true })
  }
}

/** The lock a kernel holds on its data folder and on the project it has open. */
export const LOCK = '.lock'

/**
 * Takes the lock on data folder `dataDir`, refusing with `Held` while another kernel uses it. `folder` is `home` for a
 * person's own and `machine` for one a server keeps.
 */
export async function lockDataFolder(
  dataDir: string,
  folder: 'machine' | 'home' = 'home',
  options: LockOptions = {},
): Promise<() => Promise<void>> {
  return takeLock(join(dataDir, LOCK), folder, options).catch((error: unknown) => {
    if (!(error instanceof Held)) throw error
    const { holder, sure } = error
    const who = holder.elsewhere ? `「${holder.host}」` : '另一个 PiCreation '
    throw new Held(holder, sure, `${who}${sure ? '正在' : '可能正在'}使用这个数据文件夹`)
  })
}

/**
 * What keeps the lock on data folder `dataDir`, one a server keeps in its root, as `lockDataFolder` would throw it; null
 * when nothing does. So a server can wait for a kernel it stopped to let go before starting another on the folder.
 */
export async function dataFolderHeld(dataDir: string): Promise<Held | null> {
  return heldBy(join(dataDir, LOCK), 'machine')
}

async function heldBy(lock: string, folder: Folder): Promise<Held | null> {
  const holder = (await read(lock))?.holder
  if (!holder) return null
  const judged = await judge(lock, holder, folder)
  return judged === 'gone' ? null : new Held(holder, judged === 'holds')
}

/** Whose folder a project is in: `home` for one a server keeps, else `shared`. */
export type ProjectFolder = Exclude<Folder, 'machine'>

/**
 * Another kernel has the project open, or may have. Where that cannot be told the person is, and which lock to remove
 * then: in the message, or for a project a server keeps in `remedy`, as its members read the message too.
 */
export class ProjectInUse extends KernelError {
  readonly remedy: string | undefined

  constructor({ holder, sure }: Held, lock: string, folder: ProjectFolder) {
    const who = holder.elsewhere ? `「${holder.host}」` : '另一个 PiCreation '
    const message = `${who}${sure ? '正在' : '可能正在'}使用这个项目`
    const over = holder.elsewhere ? '它已经关闭这个项目' : '没有别的 PiCreation 在使用它'
    const remedy = sure ? undefined : `确认${over}后，删除 ${lock}`
    super('refused', remedy && folder === 'shared' ? `${message}。${remedy}` : message)
    this.remedy = folder === 'shared' ? undefined : remedy
  }
}

/**
 * Takes the lock on the project in `dir`, refusing while another kernel has it open. The folder has to be there: where
 * it is gone, its disk not mounted say, one made here would stand in its place.
 */
export async function lockProject(dir: string, folder: ProjectFolder = 'shared'): Promise<() => Promise<void>> {
  return (await lockedProject(dir, folder)).unlock
}

/** Resolve a link once, so opening, saving and releasing the lock cannot follow it to different projects. */
export async function lockedProject(chosen: string, folder: ProjectFolder) {
  const dir = await realpath(chosen)
  const unlock = await take(join(dir, LOCK), folder).catch((error: unknown) => {
    if (error instanceof Held) throw new ProjectInUse(error, join(chosen, LOCK), folder)
    throw error
  })
  return { dir, chosen, unlock }
}

/**
 * Refuses while another kernel has the project in `dir` open: its session writes the file, and the folder is not to
 * move under it.
 */
export async function refuseInUse(dir: string, folder: ProjectFolder = 'shared'): Promise<void> {
  const lock = join(dir, LOCK)
  const held = await heldBy(lock, folder)
  if (held) throw new ProjectInUse(held, lock, folder)
}
