/** A call's failure as it leaves the kernel, for a page or for another of the app's processes. */
import { Unreachable } from './machines/client'
import { inWords, isFull, messageOf, UNKNOWN } from './shared/reason'
import { KernelError } from './shared/rpc'
import { withoutPaths } from './withoutPaths'

/**
 * `error` as its caller is told: a sentence for the person, and what the system said as its `detail`. On a server, with
 * `server`, that names no path, as its folders are none of theirs. `error` itself stays the cause, for the log.
 */
export function told(error: unknown, server = false): KernelError {
  const known = error instanceof KernelError
  const code = known ? error.code : error instanceof Unreachable || isFull(error) ? 'unavailable' : 'internal'
  // One in English is the kernel's for programs, which read it.
  const message = inWords(error, server) ?? (known ? error.message : UNKNOWN)
  const said = known ? (error.detail ?? (error.cause === undefined ? undefined : messageOf(error.cause))) : messageOf(error)
  const detail = said === undefined || message.includes(said) ? undefined : said
  return new KernelError(code, message, { cause: error, detail: detail && server ? withoutPaths(detail, []) : detail })
}
