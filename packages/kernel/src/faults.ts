/**
 * What becomes of a fault that no code of ours answered. A rejection nobody handled is nearly always one task that failed,
 * so it is told and the process goes on, where Node would end it. After an exception nobody caught nobody knows how things
 * stand: it is told, what is being saved gets a moment, and the process ends.
 */
import type { ChildProcess } from 'node:child_process'
import { inspect } from 'node:util'
import { exitNow } from './stopping.ts'

/** Hears the kernel's reports, telling `unreported` how it ended if it never said how its start went. */
export function hearKernel<Report extends { type: string }>(
  child: ChildProcess,
  receive: (report: Report) => void,
  unreported: (status: string) => void,
): void {
  // Exit can overtake a last message. Its failure is still useful; a port of a kernel already gone is not.
  let status: string | undefined
  let disconnected = false
  let reported = false
  child.on('message', (report: Report) => {
    if (report.type === 'ready' && status !== undefined) return
    if (report.type === 'ready' || report.type === 'failed') reported = true
    receive(report)
  })
  child.once('exit', (code, signal) => {
    status = String(code ?? signal)
    if (disconnected && !reported) unreported(status)
  })
  child.once('disconnect', () => {
    disconnected = true
    if (status !== undefined && !reported) unreported(status)
  })
}

const MINUTE_MS = 60_000
/** How long the process stays after an exception nobody caught, for what it is saving. */
const LAST_MS = 5_000

/** What a line about a rejection begins with, which the E2E tests look for: nothing else ends or fails for one. */
export const UNHANDLED = 'a task failed and nothing handled it'

/**
 * Keeps what comes again and again from filling the log: `tell` hears of `key` at once, with 0, and then once a minute how
 * often it came again, until a minute goes by without it.
 */
export function onceAMinute(): (key: string, tell: (more: number) => void) => void {
  const again = new Map<string, number>()
  const wait = (key: string, tell: (more: number) => void) => {
    again.set(key, 0)
    setTimeout(() => {
      const more = again.get(key) ?? 0
      again.delete(key)
      if (more === 0) return
      wait(key, tell)
      tell(more)
    }, MINUTE_MS).unref()
  }
  return (key, tell) => {
    const more = again.get(key)
    if (more !== undefined) {
      again.set(key, more + 1)
      return
    }
    wait(key, tell)
    tell(0)
  }
}

/** Where `error` comes from: the first line of its stack that is not Node's own, as the message may name another file each time. */
const placeOf = (error: unknown): string =>
  (error instanceof Error && error.stack?.split('\n').find((line) => /^\s+at /.test(line) && !line.includes('node:'))) || String(error)

/** Where the faults of a process go. Each is read as one comes, so a process can name a better log once it has one. */
export interface FaultSink {
  log(message: string): void
  /** Settles once what the process was saving is on the disk. */
  last?(): Promise<unknown>
}

/** Catches the faults of this process for `sink`. For the file a process is started with only: a test must fail for them. */
export function catchFaults(sink: FaultSink, exit: (code: number) => void = exitNow): void {
  const once = onceAMinute()
  process.on('unhandledRejection', (error) =>
    once(placeOf(error), (more) =>
      sink.log(`${UNHANDLED}${more ? ` (${more} more times in the last minute)` : ''}: ${inspect(error, { depth: 0 })}`),
    ),
  )
  let ending = false
  process.on('uncaughtException', (error) => {
    sink.log(`ending, as nothing caught this: ${inspect(error, { depth: 0 })}`)
    if (ending) return
    ending = true
    const late = new Promise((resolve) => setTimeout(resolve, LAST_MS))
    // Not called right here, where an error it throws would end the process before anything is saved.
    const last = Promise.resolve()
      .then(() => sink.last?.())
      .catch((failed: unknown) => sink.log(`could not make the last save: ${String(failed)}`))
    void Promise.race([last, late]).then(() => exit(1))
  })
}
