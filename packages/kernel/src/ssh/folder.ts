/**
 * The private folder the kernel's ssh helpers live in while it runs, the agent's and the askpass helper's sockets and
 * the helper itself, and the servers on those sockets. Only this user may enter the folder (mkdtemp makes it 0700),
 * which is what keeps other users off the sockets.
 */
import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A Unix socket path must fit in 108 bytes on Linux and 104 on macOS; this leaves room for the name. */
const MAX_FOLDER_PATH = 80
/** The file in a folder naming the process it is for, so a folder of a kernel that still runs is never swept. */
const OWNER = 'pid'
/** How old a folder must be before it is swept: one made a moment ago may not have its owner's pid written yet. */
const STALE_MS = 24 * 60 * 60 * 1000

/** Whether process `pid` runs; one of another user's that cannot be signalled still runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Removes this user's folders in `base` left by kernels that ended without removing them, as a crash or a kill does:
 * on Windows `tmpdir()` is never cleared, and a Unix `/tmp` only at a reboot. Another user's folder is not ours to look
 * into, and one whose owner still runs, however old, is in use.
 */
async function sweep(base: string, now = Date.now()): Promise<void> {
  const uid = process.getuid?.()
  for (const name of await readdir(base).catch(() => [])) {
    if (!name.startsWith('pc-')) continue
    const dir = join(base, name)
    const info = await stat(dir).catch(() => null)
    if (!info?.isDirectory() || (uid !== undefined && info.uid !== uid) || now - info.mtimeMs < STALE_MS) continue
    const owner = Number(await readFile(join(dir, OWNER), 'utf8').catch(() => ''))
    if (Number.isInteger(owner) && owner > 0 && alive(owner)) continue
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export interface PrivateFolder {
  dir: string
  /** Where a server named `name` listens: a socket in the folder, or on Windows a named pipe of a random name. */
  endpoint(name: string): string
  remove(): Promise<void>
}

/**
 * Makes the folder in `$XDG_RUNTIME_DIR` (the user's own, cleared at logout) or `/tmp`, whichever gives a path short
 * enough for a socket: the data folder or macOS' `tmpdir()` are often too deep. Windows has no such limit, and its
 * pipes live outside the file system. Folders there that kernels left a day or more ago are removed first.
 */
export async function privateFolder(env: NodeJS.ProcessEnv = process.env): Promise<PrivateFolder> {
  const windows = process.platform === 'win32'
  const base =
    (windows ? tmpdir() : [env.XDG_RUNTIME_DIR, '/tmp'].find((dir) => dir && dir.length + '/pc-XXXXXX'.length <= MAX_FOLDER_PATH)) ?? '/tmp'
  await sweep(base)
  const dir = await mkdtemp(join(base, 'pc-'))
  await writeFile(join(dir, OWNER), String(process.pid), { mode: 0o600 })
  return {
    dir,
    // A pipe's name is open to all, so the random part is what keeps another program from taking it first.
    endpoint: (name) => (windows ? `\\\\.\\pipe\\picreation-${name}-${randomBytes(8).toString('hex')}` : join(dir, name)),
    remove: () => rm(dir, { recursive: true, force: true }),
  }
}

/** Serves each connection to `endpoint` with `handle`. */
export async function serveAt(endpoint: string, handle: (socket: Socket) => void): Promise<{ close(): Promise<void> }> {
  const open = new Set<Socket>()
  const server = createServer((socket) => {
    open.add(socket.once('close', () => open.delete(socket)))
    // A client that goes away mid-request leaves nothing to answer.
    socket.on('error', () => socket.destroy())
    handle(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      server.off('error', reject)
      resolve()
    })
  })
  return {
    // Closing the server removes its socket file; a connection still open would keep it waiting.
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        for (const socket of open) socket.destroy()
      }),
  }
}
