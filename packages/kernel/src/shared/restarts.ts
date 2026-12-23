/**
 * How often a kernel that ended by itself is started again, by the shell or a server's gateway: `MOST` times in
 * `WITHIN_MS`, as one that keeps ending would go on so for good. A start that fails counts as an end.
 */
const MOST = 3
const WITHIN_MS = 10 * 60_000

export class Restarts {
  #at: number[] = []

  /** Whether what ended at `now`, in ms, is to be started again, which this counts. */
  again(now: number): boolean {
    this.#at = this.#at.filter((at) => now - at < WITHIN_MS)
    if (this.#at.length >= MOST) return false
    this.#at.push(now)
    return true
  }
}
