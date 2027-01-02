import { equal } from '@picreation/core'
import { applyCreation } from '@picreation/kernel/shared/applyCreation'
import { assistStory } from '@picreation/kernel/shared/assistStory'
import type { Assistance, AssistTask, CreateOp, Creation, MediaEntry } from '@picreation/kernel/shared/filmCreation'
import { activeCut, activeEpisode, replaceEpisode, type Episode } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import { newTakes, onNewTakes, samePlot, updatedNote } from '@picreation/kernel/shared/takes'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { pageTurn } from '../agent/follow'
import { api, randomId } from '../bridge'
import { holds, type State } from '../store'
import { cutNow, cutWorkedOn, finishJob, finishModel, lostResult, type FinishView } from './finishJob'

export interface CreateView extends FinishView {
  onSeek(frame: number): void
  onInspect?(id: string): void
  onImportCaptions?(): void
}

export interface CreateTab extends CreateView {
  media: MediaEntry[]
  busy: boolean
  /** The reason the model is unavailable. Local proposals need only an editable, idle view. */
  blocked?: string
  propose(operation: CreateOp): void
  assist(task: AssistTask, accept: (result: Assistance) => void): void
  ask(text: string, scope?: string): void
}

export function creationTarget(view: CreateView) {
  const { doc, documentId, rev, principal, backend } = view.store.state
  return { view, doc, documentId, rev, principal: principal.id, account: principal.account, backend, connection: view.store.cuts }
}

type Target = ReturnType<typeof creationTarget>
type Model = NonNullable<ReturnType<typeof finishModel>>
export type ModelRequest =
  | { type: 'ask'; text: string; scope?: string }
  | { type: 'assist'; task: AssistTask; accept(result: Assistance): void; scope: string; items: string[] }
export type Consent = ModelRequest & { target: Target; model: Model }
export interface Proposal {
  type: 'preview'
  target: Target
  operation: CreateOp
  result: Creation
  /** A checked, local edit. Never written while previewing or recomputed by another RPC on apply. */
  next?: Episode
  /** The shots whose picture came since it looked at them. */
  updated?: string
  /** Why it does not hold for the pictures there are by now. */
  refused?: string
}
export interface CreationJob {
  request: Proposal | Consent | { type: 'compose'; target: Target; operation: CreateOp }
  stop?: () => Promise<void>
}

export function modelBlock(state: State) {
  if (!holds(state, 'edit')) return '当前账号没有编辑权限'
  if (!state.agent) return '正在读取小派账户…'
  if (!finishModel(state)) return '请先在「设置 › 小派」中登录并选择模型。'
  if (state.agentSending || pageTurn(state)) return '请等待小派完成当前任务'
  return ''
}

const stale = '剪辑或项目已变更，请返回后重新确认'

/** Gives `proposal` the edit that applies it, where it changes anything. */
function withEdit(proposal: Proposal): void {
  const { episode, cut } = proposal.target.view
  const { cut: made } = proposal.result
  const next = made && applyCreation(episode, cut, made)
  if (next && !equal(next, episode)) proposal.next = next
}

const laid = new WeakMap<Proposal, { cut: Cut; episode: Episode; proposal: Proposal }>()

/** `proposal` on the pictures `now` plays, which may have come while it waited: what is shown and applied is never of older ones. */
export function proposalNow(proposal: Proposal, { episode, cut }: Pick<CreateView, 'episode' | 'cut'>): Proposal {
  const { target, operation, result } = proposal
  const { view } = target
  const takes = newTakes(view.cut, cut)
  if (!takes || (!takes.size && equal(episode, view.episode))) return proposal
  const known = laid.get(proposal)
  if (known?.cut === cut && known.episode === episode) return known.proposal
  const updated = updatedNote(view.cut, cut, episode, operation)
  const { next: _, ...rest } = proposal
  const next: Proposal = { ...rest, target: { ...target, view: { ...view, episode, cut } }, ...(updated && { updated }) }
  try {
    if (result.cut) {
      next.result = { ...result, cut: onNewTakes(view.cut, cut, result.cut, episode, operation) }
      withEdit(next)
    }
  } catch (error) {
    next.refused = wordsOf(error, stale).message
  }
  laid.set(proposal, { cut, episode, proposal: next })
  return next
}

/** A new take can change which timed descriptions are eligible even though no picture goes to the model. */
export function sameStoryInput(then: Cut, now: Cut, episode: Episode, task: Extract<AssistTask, { type: 'story' }>) {
  if (then === now) return true
  const takes = newTakes(then, now)
  if (!takes) return false
  if (!takes.size) return true
  try {
    return equal(assistStory(then, episode, task), assistStory(now, episode, task))
  } catch (error) {
    if (!(error instanceof Error) || error.constructor !== Error) throw error
    return false
  }
}

/** Seeking or selecting must not invalidate a request, which names what it is for. Changing the source or recipient must. */
export function creationBlock(request: CreationJob['request'], now: CreateView) {
  const { view, documentId, principal, connection, backend } = request.target
  const { state } = now.store
  if (!state.online) return '未连接，请恢复连接后重试'
  if (now.readOnly || !holds(state, 'edit')) return '当前版本只读'
  if (
    state.documentId !== documentId ||
    state.principal.id !== principal ||
    state.principal.account !== request.target.account ||
    now.store.cuts !== connection ||
    !samePlot(view.editor.film, now.editor.film) ||
    now.episode.id !== view.episode.id ||
    (request.type === 'assist' && request.task.type === 'story'
      ? !sameStoryInput(view.cut, now.cut, now.episode, request.task)
      : !newTakes(view.cut, now.cut))
  )
    return stale
  if (!('model' in request)) return holds(state, 'own') ? '' : '本地处理需要项目所有者或成员权限'
  if (!equal(backend, state.backend) || !equal(request.model, finishModel(state))) return '模型、运行位置或费用设置已变更，请重新确认'
  if (request.type === 'ask' && !holds(state, 'run')) return '当前账号没有生成权限'
  return ''
}

type Notice = { type: 'done'; message: string; version?: string }

export async function creationJob(job: CreationJob, current: () => CreateView | undefined): Promise<Proposal | Notice> {
  const { request } = job
  const { view, documentId } = request.target
  const { editor, store, cut, episode } = view
  let answered = false
  const check = () => {
    const now = current()
    if (!now) throw new Error(stale)
    const block = creationBlock(request, now)
    if (block) throw new Error(answered && block === stale ? lostResult : block)
    if (!editor.isCurrent(editor.film) || !cutNow(view, now)) throw new Error(answered ? lostResult : stale)
    return now
  }
  if (request.type === 'ask') {
    const { text, model } = request
    // The regular conversation owns the turn, approval and cancellation. Never send or replace its draft.
    await finishJob({ action: { type: 'generate', text, model } }, view, check)
    return { type: 'done', message: '已交给小派制定配音计划，请在对话中确认方案和预算。' }
  }
  if (!(await editor.flush())) throw new Error('改动尚未保存，请先保存后重试')
  const { episode: here } = check()
  if (request.type === 'preview') {
    const { next, result, refused } = proposalNow(request, { episode: here, cut: cutNow(view, { episode: here }) ?? cut })
    if (refused) throw new Error(refused)
    if (!next || !result.cut) throw new Error('没有可应用的改动')
    const accepted = await editor.change((film) => {
      if (!equal(activeEpisode(film), here)) throw new Error(stale)
      return replaceEpisode(film, next)
    })
    if (!accepted) throw new Error('未能应用，请检查编辑权限和剪辑状态')
    if (!(await editor.flush())) throw new Error('修改尚未保存，请检查保存状态后重试')
    if (!editor.isCurrent(replaceEpisode(editor.film, next))) throw new Error('剪辑已变更，请核对当前版本')
    if (result.cut.id !== cut.id) return { type: 'done', message: `已新建「${result.cut.name}」，原版未改动。`, version: result.cut.id }
    return { type: 'done', message: '已应用到当前剪辑，可撤销。' }
  }
  const target = { documentId, episodeId: episode.id, cut: activeCut(episode), rev: store.state.rev }
  const id = randomId()
  if (request.type === 'assist') {
    const blocked = modelBlock(store.state)
    if (blocked) throw new Error(blocked)
    const { provider, model } = request.model
    job.stop = async () => {
      await api.agentFilmAssistAbort(id)
    }
    const answer = await api.agentFilmAssist({ ...target, id, provider, model, task: request.task })
    answered = true
    check()
    // Translation and story ranking read text; visual search reads fixed media refs, not the pictures the cut follows.
    request.accept(answer)
    return { type: 'done', message: '已收到小派的建议，尚未修改剪辑。' }
  }
  if (filmUnderWay(store.state.filmJob)) throw new Error('请等待当前影片任务完成')
  const { operation } = request
  job.stop = async () => {
    await api.cancelFilm(id)
  }
  const result = await api.composeFilm({ ...target, operation }, id)
  answered = true
  if (result.workedOn) await store.received(documentId, result.workedOn.rev)
  const basis = cutWorkedOn(view, cutNow(view, check()) ?? cut, result.workedOn)
  if (!basis) throw new Error(lostResult)
  const proposal: Proposal = { type: 'preview', target: { ...request.target, view: { ...view, cut: basis } }, operation, result }
  if (result.cut) {
    if ((operation.type === 'trailer') !== (result.cut.id !== cut.id)) throw new Error('创作结果与目标版本不符，请重新预览')
    withEdit(proposal)
  }
  return proposal
}
