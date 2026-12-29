import { allSaved } from '../actions'
import { pageTurn } from '../agent/follow'
import { cutReviewAvailable, reviewUnavailable } from '../agent/useCutDesk'
import { api } from '../bridge'
import { reportBeforePrompt } from '../canvas/viewReport'
import { providerInUse } from '../chrome/settings/Agent'
import { holds, type State, type Store } from '../store'

/** Just what the person consents to, not logins, running turns or receipts. */
export function finishModel({ preferences: { agent: prefs }, agent }: Pick<State, 'preferences' | 'agent'>) {
  if (!agent) return
  const provider = providerInUse(agent.providers, prefs)
  const model = prefs.provider && prefs.model ? prefs.model : provider?.latest
  if (!provider?.loggedIn || provider.refused || provider.login || !model) return
  return { provider: provider.id, name: provider.name, model, billing: provider.billing, cap: prefs.turnCap }
}

/** Never steer a running turn or replace the person's draft. The regular conversation owns approval, spending and cancellation. */
async function sendRequest<T extends { turn: string }>(
  store: Store,
  text: string,
  task: 'generate' | 'audit',
  check: () => void,
  start: () => Promise<T>,
) {
  if (store.state.agentSending || pageTurn(store.state)) throw new Error('请等小派完成当前任务')
  const request = Symbol()
  store.set({ agentSending: request })
  try {
    if (!(await allSaved('发送'))) throw new Error('请先保存改动，再发送请求')
    await reportBeforePrompt(store)
    check()
    const state = store.state
    if (
      state.agentSending !== request ||
      pageTurn(state) ||
      !state.online ||
      !holds(state, 'edit') ||
      !holds(state, task === 'audit' ? 'own' : 'run')
    )
      throw new Error('小派状态已变更，请重新确认')
    const result = await start()
    const now = store.state
    if (
      now.agentSending === request &&
      !now.closed &&
      !now.signedOut &&
      holds(now, 'edit') &&
      now.documentId === state.documentId &&
      now.principal.id === state.principal.id &&
      now.principal.account === state.principal.account
    )
      store.set({ agentPrompts: [{ turn: result.turn, text }, ...now.agentPrompts], openAgent: true })
    return result
  } finally {
    if (store.state.agentSending === request) store.set({ agentSending: null })
  }
}

export async function sendPlan(store: Store, text: string, task: 'generate' | 'audit', check: () => void) {
  // An explicit review choice also prevents the kernel from treating this as a steer if a turn just started.
  await sendRequest(store, text, task, check, () => {
    const review = task === 'audit' || store.state.agentReview
    if (review && !cutReviewAvailable) throw new Error(reviewUnavailable)
    return api.agentPrompt(text, undefined, review)
  })
}
