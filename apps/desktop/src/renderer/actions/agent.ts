/** What the page asks of the built-in agent. */
import { api } from '../bridge'
import type { Store } from '../store'
import { allSaved, failed } from './commands'

/** Sends `text` to the agent once everything typed is saved, as it reads the project as the kernel has it; resolves with whether it took it. */
export async function askAgent(store: Store, text: string): Promise<boolean> {
  try {
    if (!(await allSaved('发送'))) return false
    const before = new Set(Object.keys(store.state.doc.nodes))
    const { turn } = await api.agentPrompt(text)
    store.set({ agentPrompts: [{ turn, text, before }, ...store.state.agentPrompts] })
    return true
  } catch (error) {
    failed(error)
    return false
  }
}
