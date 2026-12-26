/** What the page asks of the built-in agent. */
import { api } from '../bridge'
import type { Store } from '../store'
import { allSaved, failed } from './commands'

/**
 * The agent reads the project as the kernel has it. Only words sent from the field can clear the shared draft;
 * a proposal, retry or repair may happen to say the same thing.
 */
export async function askAgent(store: Store, text: string, fromField = false): Promise<boolean> {
  if (store.state.agentSending) return false
  // A remounted line shares the pending request, but someone else signing in does not.
  const { current } = store.operation()
  const request = Symbol()
  store.set({ agentSending: request })
  try {
    if (!(await allSaved('发送')) || !current() || store.state.agentSending !== request) return false
    const before = new Set(Object.keys(store.state.doc.nodes))
    const { turn } = await api.agentPrompt(text)
    if (!current() || store.state.agentSending !== request) return false
    store.set({
      agentPrompts: [{ turn, text, before }, ...store.state.agentPrompts],
      ...(fromField && store.state.agentDraft.trim() === text && { agentDraft: '' }),
    })
    return true
  } catch (error) {
    if (current() && store.state.agentSending === request) failed(error)
    return false
  } finally {
    if (store.state.agentSending === request) store.set({ agentSending: null })
  }
}
