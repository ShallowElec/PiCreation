import { equal } from '@picreation/core'
import { applyProduction } from '@picreation/kernel/shared/applyProduction'
import type { MediaEntry } from '@picreation/kernel/shared/filmCreation'
import { chooseCut, cutChanges } from '@picreation/kernel/shared/cutChanges'
import type { CutGroup } from '@picreation/kernel/shared/cutDesk'
import { activeCut, activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import {
  productionAtomic,
  productionNeedsRun,
  type ProductionOp,
  type ProductionPlan,
  type ProductionResult,
} from '@picreation/kernel/shared/production'
import type { FilmRange } from '@picreation/kernel/shared/productionFields'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { RepairLoopOp } from '@picreation/kernel/shared/repairLoop'
import { goOn, newTakes, replacesNote, samePlot, resultOnNewTakes, updatedNote } from '@picreation/kernel/shared/takes'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { failed } from '../actions'
import { api, randomId } from '../bridge'
import { remember } from '../chrome/ExportCard'
import { holds, type State } from '../store'
import { modelBlock, type creationTarget } from './creationJob'
import type { Scoped } from './JobScope'
import { cutNow, cutWorkedOn, finishJob, finishModel, lostResult, type FinishView } from './finishJob'

export interface StudioTab extends FinishView {
  media: MediaEntry[]
  busy: boolean
  blocked?: string
  propose(operation: ProductionOp, folder?: string): void
  onSeek(frame: number): void
  onRange(range: FilmRange): void
  onZoom(range: FilmRange): void
  onBox?(): void
  onHandoff(): void
  onInspect(id: string): void
  ask(text: string): void
  present(result: ProductionResult): void
  /**
   * Start only after obtaining consent. The panel owns cancellation and the revision on both sides of the call, but for
   * work that saved what it made and says so. `free` is what is shown while work runs that costs nothing.
   */
  /** `saving` says that what `work` made is on its way into the project, which stopping it would no longer keep out. */
  task(work: (signal: AbortSignal, saving: () => void) => Promise<ProductionResult | Done>, free?: string, range?: FilmRange): void
}

type Target = ReturnType<typeof creationTarget>
type Model = NonNullable<ReturnType<typeof finishModel>>
export interface Preview {
  type: 'preview'
  target: Target
  result: ProductionResult
  next: OpenFilm | undefined
  /** What it was asked for. */
  of?: Scoped
  review?: { full: Cut; groups: CutGroup[]; keep: ReadonlySet<string> }
  atomic?: string
  /** The shots whose picture came since it looked at them. */
  updated?: string
  /** Where it puts a file in the place of a picture that came since, for the person to know before they agree. */
  replaces?: string
  /** Why it does not hold for the pictures there are by now. */
  refused?: string
}
export type ProductionStep =
  | Preview
  | { type: 'repair'; target: Target; operation: RepairLoopOp; plan: ProductionPlan }
  | { type: 'ask'; target: Target; text: string; model: Model }
export type StudioRequest =
  | ProductionStep
  | { type: 'produce'; target: Target; operation: ProductionOp; folder?: string }
  | { type: 'present'; target: Target; result: ProductionResult }
  | { type: 'task'; target: Target; work: Parameters<StudioTab['task']>[0]; free?: string; range?: FilmRange }
export interface ProductionJob {
  request: StudioRequest
  id: string
  controller: AbortController
  saving?: boolean
}

const stale = '剪辑或项目已变更，请返回后重新确认'
/** `block` for what was paid for: why, then where it is. How to start over, which follows the reason, would be paid for again. */
const keptPaid = (block: string) => `${block.split('，')[0]}，${goOn(true, '')}`

export function productionAccess(state: State, readOnly: boolean) {
  if (!state.online) return '未连接，请恢复连接后重试'
  if (readOnly || !holds(state, 'edit')) return '当前版本只读'
  if (!holds(state, 'own')) return '本地处理需要项目所有者或成员权限'
  return ''
}

/**
 * The playhead, the selection and the range may move: a job keeps those it was started with. A picture that finishes is taken
 * into what it made (`previewNow`). An edit of any episode invalidates it.
 */
export function productionBlock(target: Target, now: FinishView) {
  const { view, documentId, principal, connection, backend } = target
  const { store } = now
  const { state } = store
  const denied = productionAccess(state, now.readOnly)
  if (denied) return denied
  if (
    store !== view.store ||
    store.cuts !== connection ||
    state.workspace !== 'edit' ||
    state.documentId !== documentId ||
    state.principal.id !== principal ||
    !samePlot(view.editor.film, now.editor.film) ||
    now.episode.id !== view.episode.id ||
    !newTakes(view.cut, now.cut)
  )
    return stale
  if (!equal(state.backend, backend)) return '模型或运行位置已变更，请重新确认'
  return ''
}

export function stepBlock(step: ProductionStep, now: FinishView) {
  const block = productionBlock(step.target, now)
  if (block && step.type === 'preview' && step.result.basedOn !== undefined) return keptPaid(block)
  if (block) return block
  if (step.type === 'preview') return previewNow(step, now).refused ?? ''
  const { state } = now.store
  if (step.type === 'repair') {
    if (!step.plan.approval || !step.plan.steps.length) return '没有可执行的修复步骤，请调整范围。'
    if (filmUnderWay(state.filmJob)) return '请等待当前影片任务完成'
  } else {
    if (!equal(step.model, finishModel(state))) return '模型或费用设置已变更，请重新确认'
    const unavailable = modelBlock(state)
    if (unavailable) return unavailable
  }
  return holds(state, 'run') ? '' : '当前账号没有生成权限'
}

type Done = Worded & { type: 'done'; versions?: string[]; error?: boolean }

function previewFilm({ view, doc, backend }: Target, result: ProductionResult) {
  const { editor, episode, cut } = view
  const applied = applyProduction(editor.film, episode, cut, result, doc, backend, randomId, Date.now())
  const next = { ...applied, activeEpisode: editor.film.activeEpisode }
  if (activeEpisode(next).activeCut !== cut.id) throw new Error(stale)
  return equal(editor.film, next) ? undefined : next
}

type Here = Pick<FinishView, 'store' | 'editor' | 'episode' | 'cut'>
const laid = new WeakMap<Preview, { cut: Cut; film: OpenFilm; preview: Preview }>()

/** `preview` on the pictures `now` plays, which may have come while it waited: what is shown and applied is never of older ones. */
export function previewNow(preview: Preview, { store, editor, episode, cut }: Here): Preview {
  const { target, of, review, result: made } = preview
  const { view, backend: offering } = target
  const takes = newTakes(view.cut, cut)
  const { film } = editor
  const { doc } = store.state
  // The versions it changes in other episodes have pictures of their own, which this one's do not tell of.
  const others = !!made.otherCuts?.length && doc !== target.doc
  if (!takes || (!takes.size && !others && equal(film, view.editor.film))) return preview
  const known = laid.get(preview)
  if (known?.cut === cut && known.film === film) return known.preview
  const updated = updatedNote(view.cut, cut, episode, of)
  const now: Target = { ...target, doc, view: { ...view, editor, episode, cut } }
  let next: Preview = { ...preview, target: now, ...(updated && { updated }) }
  try {
    const basis = ({ doc, view: { editor, episode, cut } }: Target) => ({ doc, film: editor.film, episode, cut, offering })
    const full = { ...made, ...(review && { cut: review.full }) }
    const result = resultOnNewTakes(basis(target), basis(now), full, of)
    next = { ...next, result, next: previewFilm(now, result) }
    if (review && result.cut) {
      const left = new Set(review.groups.flatMap(({ id }) => (review.keep.has(id) ? [] : id)))
      const groups = cutChanges(cut, result.cut)
      next.review = { full: result.cut, groups, keep: new Set(groups.flatMap(({ id }) => (left.has(id) ? [] : id))) }
      if (left.size) next = chooseProduction(next, next.review.keep)
    }
    const replaces = next.result.cut && replacesNote(view.cut, cut, next.result.cut, episode)
    if (replaces) next.replaces = replaces
  } catch (error) {
    next.refused = wordsOf(error, stale).message
  }
  laid.set(preview, { cut, film, preview: next })
  return next
}

export function chooseProduction(preview: Preview, keep: ReadonlySet<string>): Preview {
  const { review, target, atomic } = preview
  if (!review || atomic) throw new Error(atomic || '此方案不能拆分')
  const cut = chooseCut(target.view.cut, review.full, [...keep])
  const result = { ...preview.result, cut }
  return { ...preview, result, next: previewFilm(target, result), review: { ...review, keep } }
}

/** Plan, execution, audition and commit are separate. Applying a preview never sends the operation a second time. */
export async function productionJob(
  job: ProductionJob,
  current: () => FinishView | undefined,
  saving: () => void,
): Promise<ProductionStep | Done> {
  const {
    request,
    id,
    controller: { signal },
  } = job
  const { target } = request
  const { view, documentId } = target
  const { store, editor, episode, cut } = view
  /** What is said once the cut is no more the one it was started with. */
  let gone = stale
  let paid = false
  const check = () => {
    signal.throwIfAborted()
    const now = current()
    if (!now) throw new Error(paid ? gone : stale)
    const block = productionBlock(target, now)
    if (block) throw new Error(block === stale ? gone : paid ? keptPaid(block) : block)
    if (!editor.isCurrent(editor.film) || !cutNow(view, now)) throw new Error(gone)
    return now
  }
  if (request.type === 'ask') {
    const problem = stepBlock(request, check())
    if (problem) throw new Error(problem)
    await finishJob({ action: { type: 'generate', text: request.text, model: request.model } }, view, check)
    return { type: 'done', message: '已发送给小派，请在对话中确认生成方案和预算。' }
  }
  const shown = current()
  const told = request.type === 'preview' && shown && previewNow(request, shown).replaces
  if (!(await editor.flush())) throw new Error('改动尚未保存，请先保存后重试')
  const now = check()
  if (request.type === 'preview') {
    const { next, result, review, refused, replaces } = previewNow(request, { ...now, cut: cutNow(view, now) ?? cut })
    if (refused) throw new Error(refused)
    // A picture that came while other edits were being saved: nobody agreed to have it replaced.
    if (replaces && replaces !== told) return request
    if (!next) throw new Error('没有可应用的改动')
    const accepted = await editor.change((film) => {
      if (!equal(film, now.editor.film)) throw new Error(stale)
      return next
    })
    if (!accepted) throw new Error('未能应用，请检查编辑权限和剪辑状态')
    if (!(await editor.flush())) throw new Error('修改尚未保存，请检查保存状态后重试')
    if (!editor.isCurrent(next)) throw new Error('剪辑已变更，请核对当前版本')
    const versions = result.versions?.map(({ id }) => id)
    return {
      type: 'done',
      message: versions?.length
        ? `已新建 ${versions.length} 个可编辑版本，仍在原版。`
        : review && review.keep.size < review.groups.length
          ? `已应用 ${review.keep.size} 组，跳过 ${review.groups.length - review.keep.size} 组，可撤销。`
          : '已保存修改，可撤销。',
      ...(versions && { versions }),
    }
  }
  let result: ProductionResult
  if (request.type === 'task') {
    const recipient = finishModel(store.state)
    const made = await request.work(signal, saving)
    if ('type' in made) return made
    result = made
    if (!equal(recipient, finishModel(store.state))) throw new Error('模型或费用设置已变更，请重新确认')
  } else if (request.type === 'present') result = request.result
  else {
    const { operation } = request
    if (productionNeedsRun(operation) && !holds(store.state, 'run')) throw new Error('当前账号没有生成权限')
    const input = { documentId, rev: store.state.rev, episodeId: episode.id, cut: activeCut(episode), operation }
    if (request.type === 'produce' && operation.type === 'repairLoop') {
      const plan = await api.productionPlan(input)
      check()
      return { type: 'repair', target, operation, plan }
    }
    if (request.type === 'repair') {
      const problem = stepBlock(request, now)
      if (problem) throw new Error(problem)
    }
    if (filmUnderWay(store.state.filmJob)) throw new Error('请等待当前影片任务完成')
    const cancel = () => void api.cancelFilm(id).catch(failed)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      result = await api.produceFilm(
        {
          ...input,
          ...(request.type === 'repair' && { approval: request.plan.approval }),
          ...(request.type === 'produce' && request.folder && { folder: request.folder }),
        },
        id,
      )
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  paid = result.basedOn !== undefined
  gone = paid ? keptPaid(stale) : lostResult
  // What a repair generated is a card by now, as is a picture that came before it was worked on. The answer may be ahead of both.
  const { workedOn } = result
  const rev = workedOn?.rev ?? result.basedOn
  if (rev !== undefined) await store.received(documentId, rev)
  const basis = cutWorkedOn(view, cutNow(view, check()) ?? cut, workedOn)
  if (!basis) throw new Error(gone)
  const made: Target = { ...target, view: { ...view, cut: basis } }
  if (request.type === 'produce' && request.folder && result.delivery?.path) remember(store, request.folder)
  const next = previewFilm(made, result)
  const preview: Preview = { type: 'preview', target: made, result, next }
  if (request.type === 'produce' || request.type === 'repair') preview.of = request.operation
  else if (request.type === 'task' && request.range) preview.of = { range: request.range }
  if (next) {
    const reason = productionAtomic(result, 'operation' in request ? request.operation : undefined)
    if (reason) preview.atomic = reason
    if (result.cut) {
      const groups = cutChanges(basis, result.cut)
      if (groups.length) preview.review = { full: result.cut, groups, keep: new Set(groups.map(({ id }) => id)) }
    }
  }
  return preview
}
