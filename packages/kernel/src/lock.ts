/**
 * Locks that keep a second process out of a folder: a kernel's data folder, the project it has open, a worker's data
 * folder. A lock is a file holding its holder's pid, the machine it runs on and when that machine started, so a
 * folder shared over a network tells apart two machines' processes, and a lock left by a process that is gone is
 * taken over: one that died, one from before the machine last started, whose pid may be another's by now, and one
 * naming this very process that it does not hold, as after a container restarts with the same pids.
 */
import { randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, uptime } from 'node:os'
import { dirname, join } from 'node:path'
import { KernelError } from './shared/rpc'

/** Who holds a lock. */
export interface Holder {
  pid: number
  /** The machine it runs on. */
  host: string
  /** When that machine started, in ms; unknown in a lock written before it was kept. */
  booted?: number
}

/** How far two readings of when this machine started may differ and still be one start: the clock may be set meanwhile. */
const BOOT_SLACK_MS = 60_000

const BOOTED = Math.round(Date.now() - uptime() * 1000)
/** What a lock this process holds says. */
const MINE = `${process.pid}\n${hostname()}\n${BOOTED}`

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
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** What lock file `lock` says, as written; null when there is none. A lock of a worker from before held only its pid. */
async function read(lock: string): Promise<{ text: string; holder: Holder } | null> {
  const text = await readFile(lock, 'utf8').catch((error: unknown) => {
    // Its holder let it go meanwhile.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (text === null) return null
  const [pid, host, booted] = text.split('\n')
  return { text, holder: { pid: Number(pid), host: host || hostname(), ...(booted ? { booted: Number(booted) } : {}) } }
}

/** Whether the process `holder` names is gone. Another machine's processes cannot be looked at from here: they hold. */
function gone(lock: string, { pid, host, booted }: Holder): boolean {
  if (host !== hostname()) return false
  if (pid === process.pid) return !held.has(lock)
  if (booted !== undefined && Math.abs(booted - BOOTED) > BOOT_SLACK_MS) return true
  return !alive(pid)
}

/**
 * Makes this process the holder of lock file `lock` until the function returned is called; throws `Held` while
 * another holds it. The lock is written before it appears, by linking a finished file to its name, so it is never read
 * half written.
 */
export async function takeLock(lock: string): Promise<() => Promise<void>> {
  await mkdir(dirname(lock), { recursive: true })
  const mine = `${lock}.${randomUUID()}`
  await writeFile(mine, MINE, { mode: 0o600 })
  try {
    await hold(lock, mine)
  } finally {
    await rm(mine, { force: true })
  }
  return () => release(lock)
}

/**
 * Links `mine` to the name `lock`. A lock whose holder is gone is removed only under a second lock named after its pid,
 * and only while it still says what it said: of several processes taking it over at once, one removes it and links its
 * own, and the others find that one's. The second lock is taken over the same way if its holder went meanwhile.
 */
async function hold(lock: string, mine: string): Promise<void> {
  for (;;) {
    try {
      await link(mine, lock)
      held.add(lock)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const found = await read(lock)
    if (found === null) continue
    if (!gone(lock, found.holder)) throw new Held(found.holder)
    const takeover = `${lock}.takeover-${found.holder.pid}`
    await hold(takeover, mine)
    try {
      if ((await read(lock))?.text === found.text) await rm(lock, { force: true })
    } finally {
      await release(takeover)
    }
  }
}

/** Removes lock file `lock` if this process holds it, so a lock another process took is left alone. */
async function release(lock: string): Promise<void> {
  held.delete(lock)
  if ((await read(lock))?.text === MINE) await rm(lock, { force: true })
}

/** Who holds lock file `lock`; null when nobody does, or whoever did is gone. */
export async function holderOf(lock: string): Promise<Holder | null> {
  const found = await read(lock)
  return found && !gone(lock, found.holder) ? found.holder : null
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
    if (found && gone(takeover, found.holder)) await rm(takeover, { force: true })
  }
}

/** The lock a kernel holds on its data folder and on the project it has open. */
export const LOCK = '.lock'

/** Takes the lock on data folder `dataDir`, refusing while another kernel uses it. */
export async function lockDataFolder(dataDir: string): Promise<() => Promise<void>> {
  return takeLock(join(dataDir, LOCK)).catch((error: unknown) => {
    if (error instanceof Held) throw new Error('另一个 PiCreation 正在使用这个数据文件夹')
    throw error
  })
}

/** Why the project in `dir` is in use by `holder`, in words for the person: by its machine's name when that is another. */
export const projectInUse = (holder: Holder) =>
  holder.host === hostname() ? '另一个 PiCreation 正在使用这个项目' : `「${holder.host}」正在使用这个项目`

/** Takes the lock on the project in `dir`, refusing while another kernel has it open. */
export async function lockProject(dir: string): Promise<() => Promise<void>> {
  return takeLock(join(dir, LOCK)).catch((error: unknown) => {
    if (error instanceof Held) throw new KernelError('refused', projectInUse(error.holder))
    throw error
  })
}
