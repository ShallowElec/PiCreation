/**
 * How the process of a kernel or worker ends once it was told to stop. Whoever told it waits for its exit, the desktop
 * app with its window hidden by then, so nothing that never ends may hold it.
 */

/** How often a stop that goes on says in the log what it waits for. */
const SAY_EVERY_S = 10
/** When the process ends without it: before a server's gateway, after a minute, kills it with nothing said. */
const MOST_S = 40
/** How long the process stays for the log to be written, whose file may be on the drive that does not answer. */
const LOG_MS = 1_000

/**
 * Ends the process with `code`. Node's own exit waits for its threads: for a name looked up on a network that does not
 * answer, 10 s or 20 s; for a file on a drive that is gone, for good; and before 26.15.1 at times for good for a compile
 * that waits for the main thread itself (nodejs/node#64274). A parent wants the exit, not its code, so there the process
 * kills itself, after the listeners that kill the programs still running.
 */
export function exitNow(code: number): never {
  if (process.send) process.once('exit', () => process.kill(process.pid, 'SIGKILL'))
  process.exit(code)
}

/**
 * Has the process go on when whoever read what it prints is gone, as a server's gateway is that was killed: it still has
 * its last save to make and its locks to let go. Node's console passes over the first line that cannot be written, and
 * the next one ends the process.
 */
export function outliveReaders(): void {
  for (const output of [process.stdout, process.stderr]) output.on('error', () => undefined)
}

/**
 * Runs `stop`, which tells `next` each part before it waits for it, then ends the process: with 0, or with 1 when it
 * failed or took `MOST_S`, `log` having said which part it was. `logged` resolves once what was said is in the log's file.
 */
export async function stopAndExit(
  stop: (next: (part: string) => void) => Promise<void>,
  log: (message: string) => void,
  logged: () => Promise<void>,
  exit: (code: number) => void = exitNow,
): Promise<void> {
  let part = ''
  let seconds = 0
  const saying = setInterval(() => {
    seconds += SAY_EVERY_S
    log(`still stopping after ${seconds} s, waiting for ${part}`)
    if (seconds >= MOST_S) void end(1)
  }, SAY_EVERY_S * 1000)
  async function end(code: number) {
    clearInterval(saying)
    await Promise.race([logged(), new Promise((resolve) => setTimeout(resolve, LOG_MS))])
    exit(code)
  }
  try {
    await stop((name) => (part = name))
  } catch (error) {
    log(`could not stop ${part}: ${String(error)}`)
    return end(1)
  }
  await end(0)
}
