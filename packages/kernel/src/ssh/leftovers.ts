/**
 * The ssh processes that forward for a kernel (`forward`), each in a file of `<data>/ssh/forwards` named by its pid and
 * holding its mark: one runs on when its kernel is killed, logged in on the machine for good. Whoever has the data folder
 * next ends those it finds. On Windows the system ends every child with the process that started it, as none is detached.
 */
import type { ChildProcess } from 'node:child_process'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { system } from '../processMark'

type Log = (message: string) => void

/** Keeps `child` in `dir` until it exits. */
export function keep(dir: string, child: ChildProcess, log: Log): void {
  const { pid } = child
  if (process.platform === 'win32' || pid === undefined) return
  const file = join(dir, String(pid))
  const kept = (async () => {
    const mark = await system.mark(pid)
    await mkdir(dir, { recursive: true })
    await writeFile(file, mark)
  })()
  const failed = (error: unknown) => log(`could not keep which ssh processes run: ${String(error)}`)
  kept.catch(failed)
  child.once('exit', () => {
    kept.then(() => rm(file, { force: true })).catch(failed)
  })
}

/** Ends the processes kept in `dir`, all of a kernel that is gone; one whose pid is another's by now is left alone. */
export async function endLeftovers(dir: string, log: Log): Promise<void> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const name of names) {
    const file = join(dir, name)
    const pid = Number(name)
    if (await system.is(pid, await readFile(file, 'utf8'))) {
      log(`ending the ssh process ${pid} a kernel before this one left`)
      process.kill(pid)
    }
    await rm(file)
  }
}
