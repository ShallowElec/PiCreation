/** What the page asks of the built-in agent. */
import { api } from '../bridge'
import { holds, type Store } from '../store'
import { allSaved, failed } from './commands'

/**
 * The agent reads the project as the kernel has it. Only words sent from the field can clear the shared draft;
 * a proposal, retry or repair may happen to say the same thing.
 */
export async function askAgent(store: Store, text: string, fromField = false): Promise<boolean> {
  if (store.state.agentSending || !holds(store.state, 'edit')) return false
  const { current } = store.operation()
  const request = Symbol()
  const pending = () => current() && store.state.agentSending === request
  // Taking over while saving or awaiting the reply cancels the camera, not the submission.
  const followPrompt = {}
  store.set({ agentSending: request, followPrompt, agentEdit: null })
  try {
    if (!(await allSaved('发送')) || !pending()) return false
    const { turn } = await api.agentPrompt(text)
    if (!pending()) return false
    store.set({
      agentPrompts: [{ turn, text }, ...store.state.agentPrompts],
      ...(store.state.followPrompt === followPrompt && { followPrompt: { turn } }),
      ...(fromField && store.state.agentDraft.trim() === text && { agentDraft: '' }),
    })
    return true
  } catch (error) {
    if (pending()) failed(error)
    return false
  } finally {
    if (store.state.agentSending === request)
      store.set({ agentSending: null, ...(store.state.followPrompt === followPrompt && { followPrompt: null }) })
  }
}
