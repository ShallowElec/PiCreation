/** Calls by which pages say what they look at; what the kernel asks them to show reaches them on the `view` channel. */
import { call, type CallTable } from '../rpc'
import { clientViewSchema } from '../view'

export const viewCalls = {
  /**
   * Keeps what the calling page looks at, until its next report or until its event stream closes. It needs `edit`, as
   * the `view` channel does: what a page reports steers what an agent changes, and the tab id it gives is no credential.
   */
  reportView: call('edit', clientViewSchema).returns({ plumbing: 'A page says what it looks at' }),
} satisfies CallTable
