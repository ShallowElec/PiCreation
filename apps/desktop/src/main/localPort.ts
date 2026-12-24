/**
 * The loopback port the user chose for the kernel, kept by the shell in `local-port.json` because it is needed before
 * the kernel starts, when there is no kernel yet to read a preference from.
 */
import { once } from 'node:events'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { setTimeout as after } from 'node:timers/promises'
import { LOCAL_PORT } from '../shared/shell'

const valid = (port: unknown): port is number => Number.isInteger(port) && (port as number) >= 1024 && (port as number) <= 65535

/** The port kept in `file`, or `LOCAL_PORT` while none is. */
export async function readLocalPort(file: string): Promise<number> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (text === null) return LOCAL_PORT
  const { port } = JSON.parse(text) as { port?: unknown }
  if (!valid(port)) throw new Error(`${file} 中的端口无效，删除这个文件可以改回默认端口 ${LOCAL_PORT}`)
  return port
}

/** Keeps `port` in `file`, written whole or not at all, so a crash cannot leave a file the next launch refuses. */
export async function saveLocalPort(file: string, port: unknown): Promise<number> {
  if (!valid(port)) throw new Error('端口需为 1024 到 65535 之间的整数')
  await writeFile(`${file}.tmp`, JSON.stringify({ port }))
  await rename(`${file}.tmp`, file)
  return port
}

/** How long the kernel waits for its port when another program took it while it restarted, and how often it looks. */
const FREE_MS = 5000
const LOOK_MS = 250

/**
 * Waits until loopback port `port` is free, for FREE_MS at most or until the app is `quitting`. A page at another port
 * is another origin's, which finds none of what was typed and not yet saved at this one.
 */
export async function portFree(port: number, quitting: () => boolean): Promise<void> {
  for (let waited = 0; waited < FREE_MS && !quitting(); waited += LOOK_MS) {
    const server = createServer().listen(port, '127.0.0.1')
    const free = await once(server, 'listening').then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        // Windows refuses a port it keeps for another program so.
        if (error.code === 'EADDRINUSE' || error.code === 'EACCES') return false
        throw error
      },
    )
    if (free) {
      server.close()
      await once(server, 'close')
      return
    }
    await after(LOOK_MS)
  }
}
