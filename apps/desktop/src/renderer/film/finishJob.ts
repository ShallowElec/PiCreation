import { equal } from '@picreation/core'
import { changedLock, lockText } from '@picreation/kernel/shared/editCut'
import { activeCut, activeEpisode, replaceEpisode, type Episode, type Review } from '@picreation/kernel/shared/film'
import { addFindings } from '@picreation/kernel/shared/filmReview'
import { protectedChange, type Box, type FinishOp, type FinishResult } from '@picreation/kernel/shared/finish'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import type { ReviewSubmission } from '@picreation/kernel/shared/reviewArchive'
import { newTakes, onNewTakes, samePlot, updatedNote, type WorkedOn } from '@picreation/kernel/shared/takes'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { allSaved } from '../actions'
import { pageTurn } from '../agent/follow'
import { api, randomId } from '../bridge'
import { reportBeforePrompt } from '../canvas/viewReport'
import { providerInUse } from '../chrome/settings/Agent'
import { holds, type State, type Store } from '../store'
import type { FilmEditor } from './project'

export interface FinishView {
  store: Store
  editor: FilmEditor
  episode: Episode
  cut: Cut
  selectedIds: string[]
  frame: number
  range?: { start: number; end: number }
  box?: Box
  readOnly: boolean
}

/** Just what the person consents to, not logins, running turns or receipts. */
export function finishModel({ preferences: { agent: prefs }, agent }: Pick<State, 'preferences' | 'agent'>) {
  if (!agent) return
  const provider = providerInUse(agent.providers, prefs)
  const model = prefs.provider && prefs.model ? prefs.model : provider?.latest
  if (!provider?.loggedIn || provider.refused || provider.login || !model) return
  return { provider: provider.id, name: provider.name, model, billing: provider.billing, cap: prefs.turnCap }
}

type Model = NonNullable<ReturnType<typeof finishModel>>
export type FinishAction =
  | FinishOp
  | { type: 'vision'; range: NonNullable<FinishView['range']>; model: Model }
  | { type: 'generate'; text: string; model: Model }
  | { type: 'review'; review: Review; status: 'ignore' | 'open' | 'approved' }

export interface FinishJob {
  action: FinishAction
  stop?: () => Promise<void>
}

export const staleFinish = '剪辑已变更，请重新确认'
/** What was asked for came back, to a cut or a project that is not what it was made from. */
export const lostResult = '剪辑或项目已改动，结果未应用'

/** The cut a job works on as it plays by now; null once more of it changed than the pictures its shots show. */
export function cutNow({ store, cut }: Pick<FinishView, 'store' | 'cut'>, { episode }: Pick<FinishView, 'episode'>): Cut | null {
  const { doc, backend } = store.state
  const now = followCut(doc, episode, activeCut(episode), backend)
  return newTakes(cut, now) && now
}

/**
 * The cut of `view` as the kernel worked on it, of which its answer is: a picture may have come between the click and that.
 * Null where that differs in more. An answer brings clips of its own; those the page has keep what is stored of them.
 */
export function cutWorkedOn(view: FinishView, now: Cut, on: WorkedOn | undefined): Cut | null {
  if (!on) return view.cut
  if (!newTakes(view.cut, on.cut)) return null
  const known = [...view.cut.clips, ...now.clips]
  return { ...on.cut, clips: on.cut.clips.map((clip) => known.find((had) => equal(had, clip)) ?? clip) }
}

/** Only a changed cut can advance findings, and only the local steps in the confirmed plan. */
function applied(episode: Episode, cut: Cut, action: FinishOp, result: FinishResult) {
  const next = result.cut
  if (next.id !== cut.id) throw new Error(staleFinish)
  if (equal(next, cut)) return episode
  const locked = changedLock(cut, next)
  if (locked) throw new Error(lockText(locked))
  const protectedName = protectedChange(cut, next)
  if (protectedName) throw new Error(`「${protectedName}」已受保护`)
  // RPC clones the clips. storedCut needs the original identity of unchanged joined shots to preserve what they follow.
  const clips = next.clips.map((clip, i) => (equal(clip, cut.clips[i]) ? cut.clips[i]! : clip))
  const stored = storedCut({ ...next, clips })
  if (equal(stored, activeCut(episode))) return episode
  const repaired = new Set(result.repaired)
  const local = new Set(action.type === 'repair' ? action.ids : [])
  const reviews = episode.reviews.map((review): Review =>
    review.cutId === cut.id &&
    review.status === 'open' &&
    review.finding &&
    !review.finding.ignored &&
    local.has(review.id) &&
    repaired.has(review.id)
      ? { ...review, status: 'changed' }
      : review,
  )
  return { ...episode, cuts: episode.cuts.map((item) => (item.id === cut.id ? stored : item)), reviews }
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
  await sendRequest(store, text, task, check, () => api.agentPrompt(text, undefined, task === 'audit' || store.state.agentReview))
}

export async function sendReview(store: Store, submission: ReviewSubmission, check: () => void) {
  const result = await sendRequest(store, submission.text, 'audit', check, () => api.agentReviewSend(submission))
  return result.history
}

/** The active stored cut is the RPC target. The played cut, selection and reviews are evidence for applying its answer. */
export async function finishJob(
  job: FinishJob,
  view: FinishView,
  current: () => FinishView | undefined,
): Promise<{ notices: string[]; next?: Episode }> {
  const { action } = job
  const { editor, store, episode, cut } = view
  const { documentId, principal } = store.state
  const remote = action.type === 'vision' || action.type === 'generate'
  let answered = false
  // The selection, the range and the playhead may move meanwhile: `action` holds those it was started with.
  const check = () => {
    const now = current()
    const state = store.state
    const latest = now && cutNow(view, now)
    if (
      !now ||
      now.readOnly ||
      !state.online ||
      !holds(state, 'edit') ||
      state.principal.id !== principal.id ||
      state.documentId !== documentId ||
      (!remote && action.type !== 'review' && !holds(state, 'own')) ||
      !editor.isCurrent(editor.film) ||
      !samePlot(editor.film, now.editor.film) ||
      now.episode.id !== episode.id ||
      !newTakes(cut, now.cut) ||
      !latest ||
      (remote && !equal(finishModel(state), action.model))
    )
      throw new Error(answered ? lostResult : staleFinish)
    return { latest, now: now.episode }
  }
  if (!(await editor.flush())) throw new Error('改动尚未保存，请先保存后重试')
  if (action.type === 'generate') {
    check()
    await sendPlan(store, action.text, 'generate', check)
    return { notices: ['已交给小派制定生成计划；生成项仍待修复。'] }
  }
  /** `check` once `on`, what the kernel worked on, is here. */
  const answer = async (on: WorkedOn | undefined) => {
    answered = true
    if (on) await store.received(documentId, on.rev)
    const { latest, now } = check()
    const basis = cutWorkedOn(view, latest, on)
    if (!basis) throw new Error(lostResult)
    return { latest, now, basis }
  }
  // What a finished picture may have changed in the episode since: only which card shows a shot.
  let base = check().now
  let next: Episode
  let notices: string[]
  if (action.type === 'review') {
    const { review, status } = action
    const change = status === 'ignore' ? { finding: { ...review.finding!, ignored: !review.finding!.ignored } } : { status }
    next = { ...base, reviews: base.reviews.map((item) => (item.id === review.id ? { ...item, ...change } : item)) }
    notices = [
      status === 'approved'
        ? '复核通过'
        : status === 'ignore' && !review.finding?.ignored
          ? '已忽略，可在「已忽略」中恢复。'
          : '已恢复到待修复。',
    ]
  } else {
    const target = { documentId, rev: store.state.rev, episodeId: episode.id, cut: activeCut(episode) }
    const id = randomId()
    job.stop = async () => {
      await (action.type === 'vision' ? api.agentContinuityAbort(id) : api.cancelFilm(id))
    }
    if (action.type === 'vision' || action.type === 'audit') {
      const result =
        action.type === 'vision'
          ? await api.agentContinuity({ ...target, id, provider: action.model.provider, model: action.model.model, range: action.range })
          : await api.finishFilm({ ...target, operation: action }, id)
      const { latest, now, basis } = await answer(result.workedOn)
      const note = updatedNote(basis, latest, now, action)
      base = now
      next = addFindings(base, basis, result.findings, randomId, Date.now())
      const count = next.reviews.length - base.reviews.length
      notices = [...(note && [`${note}，请核对`]), ...result.notices, count ? `新增 ${count} 个问题` : '没有新增问题']
    } else {
      const result = await api.finishFilm({ ...target, operation: action }, id)
      const { latest, now, basis } = await answer(result.workedOn)
      const note = updatedNote(basis, latest, now, action)
      base = now
      next = applied(base, latest, action, { ...result, cut: onNewTakes(basis, latest, result.cut, now, action) })
      const changed = next.reviews.filter((item, i) => item !== now.reviews[i]).length
      notices = [
        ...(note && [`${note}，请核对`]),
        ...result.notices,
        next === now ? '未更改剪辑' : changed ? `${changed} 项已修改，待复核` : '已更新剪辑，可撤销',
      ]
    }
    delete job.stop
  }
  if (!equal(next, base)) {
    const accepted = await editor.change((film) => {
      if (!equal(activeEpisode(film), base)) throw new Error(staleFinish)
      return replaceEpisode(film, next)
    })
    if (!accepted) throw new Error('未能应用，请检查编辑权限和剪辑状态')
  }
  return { notices, next }
}
