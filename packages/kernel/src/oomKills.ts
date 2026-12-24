import { readFileSync } from 'node:fs'

/**
 * How many programs Linux has killed since it started because the memory ran out, of any user and in any container;
 * undefined where the system does not count them.
 */
export function oomKills(): number | undefined {
  let counts: string
  try {
    counts = readFileSync('/proc/vmstat', 'utf8')
  } catch {
    // Not Linux, or a container that hides it: nothing is known, which is what this then says.
    return undefined
  }
  const count = /^oom_kill (\d+)$/m.exec(counts)?.[1]
  return count === undefined ? undefined : Number(count)
}
