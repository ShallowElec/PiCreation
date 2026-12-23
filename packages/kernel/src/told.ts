/** A call's failure as it leaves the kernel, for a page or for another of the app's processes. */
import { Unreachable } from './machines/client'
import { isFull, worded } from './shared/reason'
import { KernelError } from './shared/rpc'
import { withoutPaths } from './withoutPaths'

/**
 * `error` as its caller is told: a sentence for the person, and what the system said as its `detail`. On a server, with
 * `server`, that names no path, as its folders are none of theirs, and the sentence does so only to its `owner`. `error`
 * itself stays the cause, for the log.
 */
export function told(error: unknown, server = false, owner = false): KernelError {
  const known = error instanceof KernelError
  const code = known ? error.code : error instanceof Unreachable || isFull(error) ? 'unavailable' : 'internal'
  const { message, detail } = worded(error, server)
  return new KernelError(code, server && !owner ? withoutPaths(message, []) : message, {
    cause: error,
    detail: detail && server ? withoutPaths(detail, []) : detail,
  })
}
