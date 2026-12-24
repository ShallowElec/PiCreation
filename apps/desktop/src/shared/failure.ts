/**
 * How a failure is told where a text is all that can be: in a native dialog, and by the shell to the page, since Electron
 * hands on nothing of an error but its message. What the system said is a paragraph of its own below the sentence, which
 * the page puts behind 「详情」 and a page older than this shows as it is.
 */
import { inWords, UNKNOWN, worded, type Worded } from '@picreation/kernel/shared/reason'
import { KernelError } from '@picreation/kernel/shared/rpc'

const BELOW = '\n\n'

export function inFull(error: unknown): string {
  const { message, detail } = worded(error)
  return detail === undefined ? message : message + BELOW + detail
}

/** A failed call's message, and what the system said where the two are apart: the kernel sends them so, the shell in one text. */
function told(error: unknown): Worded {
  if (error instanceof KernelError) return { message: error.message, ...(error.detail !== undefined && { detail: error.detail }) }
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
  const at = text.indexOf(BELOW)
  return at < 0 ? { message: text } : { message: text.slice(0, at), detail: text.slice(at + BELOW.length) }
}

/**
 * Why a page's call to the kernel or the shell failed, in words for the user: the kernel's and the plugins' as they are,
 * and in their place a system error in words or, for an error with no Chinese in it, such as the browser's 「Failed to
 * fetch」, that it did not go through, or `otherwise`, which can say what did not. Its `detail`, which 「详情」 opens
 * beside them (`Said`), is what the system said, as the kernel passed it on, or an error's own words left out of them.
 */
export function wordsOf(error: unknown, otherwise = UNKNOWN): Worded {
  const { message: said, detail } = told(error)
  const message = inWords(said) ?? otherwise
  const left = detail ?? (message === said ? undefined : said)
  return { message, ...(left !== undefined && { detail: left }) }
}

/** The same after `what` failed: 「导入失败：连接超时」, or 「导入失败，请重试」 where there are no words for why. */
export function failureOf(what: string, error: unknown): Worded {
  const { message, ...said } = wordsOf(error, '')
  return { ...said, message: message ? `${what}：${message}` : `${what}，请重试` }
}
