/** A call's failure as it leaves the kernel, for a page or for another of the app's processes. */
import { existsSync } from 'node:fs'
import { Unreachable } from './machines/client'
import { isFull, worded } from './shared/reason'
import { KernelError } from './shared/rpc'
import { withoutPaths } from './withoutPaths'

/** What a path in a sentence stays within: the text between quotes and line ends, short of an apostrophe. */
const PART = /(?:[^"'\n]|(?<=\w)'(?=\w))+/g
/** What starts a path wherever it stands: a `/` after neither a name nor a `.`, a share, a home, a drive or a file's address. */
const START = /\\|~\/|file:\/|(?<!:)\/\/|(?<![A-Za-z0-9])[A-Za-z]:\/|(?<![\p{L}\p{M}\p{N}\p{So}_.~/\]-])\/(?!\s)/u
/** A `/` right after a name in another script than ASCII, which may as well go on with that name, and the folder it would start with. */
const AFTER_NAME = /(?<=[\p{L}\p{M}\p{N}\p{So}])(?<![A-Za-z0-9])\/(?=([^/]+\/)?)/gu
/** Stands for such a `/` while the paths are cut. It is no character of any script. */
const HELD = '\uE000'

/**
 * A server's words for a person without its folders, as `withoutPaths` cuts them. In these, unlike an engine's, a `/`
 * right after a name in Chinese stands between names, as in 「正面/侧面/背面」, or in a path from the person's own folder,
 * as in `./projects/灯塔/assets/a.png`: it starts a path only where a folder at the server's root is named after it, as
 * in `无法读取/srv/…`. After the first path in a part of the text any `/` may be that path's.
 */
export function withoutServerPaths(text: string): string {
  const held = text.replace(PART, (part) => {
    const start = part.search(START)
    let cut = start < 0 ? part.length : start
    for (const { index, 1: folder } of part.slice(0, cut).matchAll(AFTER_NAME))
      if (folder && existsSync(`/${folder}`)) {
        cut = index
        break
      }
    return part.slice(0, cut).replace(AFTER_NAME, HELD) + part.slice(cut)
  })
  return withoutPaths(held, []).replaceAll(HELD, '/')
}

/**
 * `error` as its caller is told: a sentence for the person, and what the system said as its `detail`. On a server, with
 * `server`, that names no path, as its folders are none of theirs, and the sentence does so only to its `owner`. `error`
 * itself stays the cause, for the log.
 */
export function told(error: unknown, server = false, owner = false): KernelError {
  const known = error instanceof KernelError
  const code = known ? error.code : error instanceof Unreachable || isFull(error) ? 'unavailable' : 'internal'
  const { message, detail } = worded(error, server)
  return new KernelError(code, server && !owner ? withoutServerPaths(message) : message, {
    cause: error,
    detail: detail && server ? withoutServerPaths(detail) : detail,
  })
}
