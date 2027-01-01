/** What the page asks of the built-in agent. */
import { pageTurn } from '../agent/follow'
import { locatedPrompt, scopeStillHere, type Restore, type Scope } from '../agent/promptScope'
import { liveDesk } from '../agent/useCutDesk'
import { api } from '../bridge'
import { reportBeforePrompt } from '../canvas/viewReport'
import { holds, type Store } from '../store'
import { toast } from '../toast'
import { allSaved, failed, tell } from './commands'

/** Says that the words joined a turn of another window, which changes the cut without asking first. */
export function tellUnreviewed({ unreviewed }: { unreviewed?: true }): void {
  if (unreviewed) tell({ message: '已加入另一个窗口正在进行的任务，这次不会先审后改' })
}

/**
 * The agent reads the project as the kernel has it. Only words sent from the field can clear the shared draft;
 * a proposal, retry or repair may happen to say the same thing.
 */
export async function askAgent(
  store: Store,
  text: string,
  field?: { location: Scope | undefined; restore: Restore | undefined },
): Promise<boolean> {
  const running = pageTurn(store.state)
  if (store.state.agentSending || !store.state.online || !holds(store.state, 'edit') || running?.stopping) return false
  const { current } = store.operation()
  const connection = store.cuts
  const request = Symbol()
  const pending = () => current() && store.cuts === connection && store.state.agentSending === request
  const { location, restore } = field ?? {}
  // Taking over while saving or awaiting the reply cancels the camera, not the submission.
  const followPrompt = {}
  store.set({ agentSending: request, ...(!restore && { followPrompt, agentEdit: null }) })
  try {
    if (!(await allSaved('发送')) || !pending()) return false
    if (!restore) await reportBeforePrompt(store)
    if (!pending()) return false
    const active = pageTurn(store.state)
    if (active?.turn !== running?.turn || active?.stopping) {
      tell({ message: '小派状态已变更，请重新确认' })
      return false
    }
    if (restore) {
      const { desk, visit, group, scope, target } = restore
      const { documentId, turn, version } = desk
      const { rev } = store.state
      if (desk !== liveDesk(store) || rev < visit.rev || !scopeStillHere(store, scope)) {
        tell({ message: '剪辑或选区已变更，请确认要恢复的镜头' })
        return false
      }
      await store.noteSending(
        api.agentCutDecide({
          documentId,
          turn,
          version,
          visit: visit.id,
          rev,
          action: 'restore',
          groups: [group.id],
          ...(active && { instruction: text }),
        }),
      )
      if (!pending()) return false
      if (store.state.agentDraft.trim() === text) store.set({ agentDraft: '' })
      tell({ message: `已恢复${target}，其他改动保留` })
      return true
    }
    const prompt = location ? locatedPrompt(store, location, text) : text
    if (!prompt || prompt.length > 4000) {
      tell({ message: prompt ? `内容过长，请缩短 ${prompt.length - 4000} 个字符后发送` : '剪辑或选区已变更，请确认位置后重新发送' })
      return false
    }
    const begun = await (active
      ? api.agentPrompt(prompt, active.turn)
      : // A turn of another window that hears it goes on as it began, which only the kernel can tell.
        store.state.agentReview
        ? api.agentPrompt(prompt, undefined, true)
        : api.agentPrompt(prompt))
    if (!pending()) return false
    const { turn } = begun
    tellUnreviewed(begun)
    store.set({
      agentPrompts: [{ turn, text }, ...store.state.agentPrompts],
      ...(store.state.followPrompt === followPrompt ? { followPrompt: { turn } } : { agentManual: turn, agentSeek: null }),
      ...(field && store.state.agentDraft.trim() === text && { agentDraft: '' }),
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

/**
 * Starts the conversation with 小派 over: the kernel deletes what was said. A turn would be cut off, so it takes the same
 * slot as sending and looks again before it does.
 */
export async function clearTalk(store: Store): Promise<void> {
  const { current, here } = store.operation()
  const { principal } = store.state
  if (!store.state.online || store.state.agentSending || store.state.agent?.running.length) return
  const request = Symbol()
  const pending = () => current() && store.state.principal === principal && store.state.agentSending === request
  store.set({ agentSending: request })
  try {
    await store.takeAgent()
    if (!pending() || !here() || !store.state.online) return
    if (store.state.agent?.running.length !== 0) return void toast('请先停止小派或等当前任务完成')
    await api.agentNew()
    if (!pending()) return
    store.set({
      agentPrompts: [],
      followPrompt: null,
      agentEdit: null,
      agentManual: null,
      agentSeek: null,
      agentVisit: null,
      agentDesk: null,
      talkLost: null,
    })
    toast('已清空和小派的对话')
    await store.takeAgent()
  } catch (error) {
    if (pending()) failed(error)
  } finally {
    if (store.state.agentSending === request) store.set({ agentSending: null })
  }
}
