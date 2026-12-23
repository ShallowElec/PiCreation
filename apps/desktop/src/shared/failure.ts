/**
 * How a failure is told where a text is all that can be: in a native dialog, and by the shell to the page, since Electron
 * hands on nothing of an error but its message. What the system said is a paragraph of its own below the sentence, which
 * the page puts behind 「详情」 and a page older than this shows as it is.
 */
import { worded, type Worded } from '@picreation/kernel/shared/reason'

const BELOW = '\n\n'

export function inFull(error: unknown): string {
  const { message, detail } = worded(error)
  return detail === undefined ? message : message + BELOW + detail
}

/** The sentence and what the system said, as `inFull` put them together. */
export function takenApart(text: string): Worded {
  const at = text.indexOf(BELOW)
  return at < 0 ? { message: text } : { message: text.slice(0, at), detail: text.slice(at + BELOW.length) }
}
