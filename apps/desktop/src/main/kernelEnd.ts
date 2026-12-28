/** How a kernel the app started is ended. The app waits for its exit, hidden by then or on another page, so that has a bound. */
import type { ChildProcess } from 'node:child_process'
import type { ShellMessage } from '@picreation/kernel'

/** A kernel that runs ends itself within 40 s, its last save and its plugins' programs before it (`stopping.ts`). */
const RUNNING_MS = 45_000
/** One that is starting has nothing to save. */
const STARTING_MS = 10_000

/** Tells kernel `child` to stop, and kills it when it has not in time; resolves once it exited. `runs` once it listened. */
export async function endKernel(child: ChildProcess, runs: boolean, log: (message: string) => void): Promise<void> {
  // A failed spawn never emits exit; one already heard to exit will not emit it again.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  // One that already lost its channel is on its way out by itself.
  if (child.connected) child.send({ type: 'shutdown' } satisfies ShellMessage)
  const most = runs ? RUNNING_MS : STARTING_MS
  const late = setTimeout(() => {
    log(`killing the kernel, which had not exited ${most / 1000} s after it was told to stop`)
    child.kill('SIGKILL')
  }, most)
  await exited
  clearTimeout(late)
}
