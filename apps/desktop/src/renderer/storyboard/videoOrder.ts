/** A single clip of the saved shot, at the terms of the confirmation on its page. */
import { equal, type ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import {
  castAmong,
  inputEdges,
  inputIssue,
  pictureTargets,
  placeOf,
  promptSource,
  readImage,
  runRecipe,
  type Offering,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import type { JobCheck, ShownPrice } from '@picreation/kernel/shared/places'
import { cardSettings, shotAt, type ShotSetting } from '@picreation/kernel/shared/shotPlaces'
import { cardsOf, shotShows, type Version } from '@picreation/kernel/shared/shots'
import { withAvoided, withSettings } from '@picreation/kernel/shared/shotWords'
import * as act from '../actions'
import { sameDraftRecipe } from '../actions/image'
import { api } from '../bridge'
import { busy, stopOf } from '../canvas/cardControls/run'
import { besides, draftSize, nodeRect } from '../canvas/geometry'
import type { SaidCost, SaidCosts } from '../canvas/prices'
import { cardsSaved } from '../film/project'
import { holds, personOf, type State, type Store } from '../store'
import { toast } from '../toast'
import { makingOf } from './shotMakes'

/** Like checkNew, include just the pictures that the settings actually add to the frame. */
function videoSockets(info: Offering, model: string, settings: readonly ShotSetting[], asset: string): Role[] {
  const sockets: Role[] = ['first']
  if (settings.length) {
    const cast = castAmong(settings, [{ role: 'first', asset }], { model, output: 'video' }, info)
    for (const { adds } of cast) for (let i = 0; i < adds.length; i++) sockets.push('reference')
  }
  return sockets
}

/** Prefer the person's model when the first frame and the shot's settings can fill its inputs. */
export function firstFrameModel(
  info: BackendInfo,
  preferred: string,
  doc: ProjectDocument,
  from: string,
  asset: string,
): string | undefined {
  let first: string | undefined
  const settings = cardSettings(doc.nodes, doc.nodes[from]?.params)
  for (const { input, model } of pictureTargets(info, 'video')) {
    if (input.role !== 'first') continue
    const here = { models: [model], backends: info.backends }
    if (inputIssue(here, model.id, 'video', videoSockets(here, model.id, settings, asset))) continue
    if (model.id === preferred) return model.id
    first ??= model.id
  }
  // A model waiting for its key or engine still has a way to set it up.
  return first ?? info.models.find((m) => m.capabilities.includes('image-to-video'))?.id
}

/** Only the unfinished clip chosen for this shot, never a different version or a more elaborate card set up on the canvas. */
export function videoCard(doc: ProjectDocument, shot: string, from: string) {
  const id = shotAt(doc.nodes, shot)?.card
  if (!id) return
  const p = readImage(doc.nodes[id])
  const recipe = p?.recipe
  if (!p || p.shotId !== shot || p.results.length || p.steps.length || recipe?.output !== 'video' || recipe.count !== 1) return
  if (recipe.prompt || promptSource(doc, id)) return
  const lines = inputEdges(doc, id)
  if (lines.length !== 1 || lines[0]?.role !== 'first' || lines[0].edge.from.node !== from) return
  const of = { shotId: shot, ...(p.cast && { cast: p.cast }), ...(p.castOut && { castOut: p.castOut }) }
  return { id, recipe, of }
}

type Card = ReturnType<typeof videoCard>

/** A clip edited on the canvas may no longer inherit the first frame's settings. Check the card that will actually run. */
function requestOf(doc: ProjectDocument, draft: act.Draft, card: Card) {
  const { recipe } = draft
  if (card && sameDraftRecipe(card.recipe, recipe)) {
    const settings = act.newSettings(doc, card.of, card.recipe)
    return { of: card.of, settings, sent: runRecipe(doc, card.id, card.recipe, settings), reuse: card.id }
  }
  const of = act.draftOf(doc, draft)
  const settings = act.newSettings(doc, of, recipe)
  const prompt = withSettings(act.draftPrompt(doc, draft), settings)
  return { of, settings, sent: { ...recipe, prompt, negative: withAvoided(recipe.negative, settings) }, reuse: undefined }
}

export function videoPlan(doc: ProjectDocument, frame: Version, recipe: Recipe, card: Card, info: BackendInfo) {
  const from = frame.card
  const draft: act.Draft = { at: doc.nodes[from]!.position, inputs: [{ from, role: 'first' }], moves: from, recipe }
  const first = { node: from, asset: frame.source.asset }
  const request = requestOf(doc, draft, card)
  const sockets = videoSockets(info, recipe.model, request.settings, first.asset)
  return { draft, first, ...request, sockets }
}

type Plan = ReturnType<typeof videoPlan>

export async function checkVideo(store: Store, { first, of, sent, reuse }: Plan): Promise<JobCheck> {
  const { current } = store.operation()
  await cardsSaved(store, reuse ? [first.node, reuse] : [first.node], true)
  const s = store.state
  if (!current() || !s.online || !holds(s, 'run') || !holds(s, 'edit')) return { ok: false, reason: '无法核对视频价格' }
  const shown = of.shotId && shotShows(s.doc, of.shotId)
  if (!shown || shown.card !== first.node || shown.source.asset !== first.asset) return { ok: false, reason: '镜头画面已更改' }
  return api.checkNew(sent, [{ role: 'first', node: first.node }], of)
}

/** A different version can be selected before a run reply arrives. Don't mistake that for permission to order another. */
export function videoWait(state: State, shot: string): string | undefined {
  if (!state.ordered.length && !state.openRequests.length) return
  return cardsOf(state.doc.nodes, shot).find(
    ({ id, p }) =>
      p.recipe?.output === 'video' &&
      !p.results.length &&
      (state.ordered.includes(id) ||
        state.openRequests.some(
          (r) =>
            r.node === id && r.kind === 'generate' && (r.reconnects || ['unknown', 'lost', 'cancelling', 'stopped'].includes(r.status)),
        )),
  )?.id
}

/** A lost run reply need not interrupt the stream. Look for this order without reloading the document or sending again. */
export function refreshVideo(store: Store, shot: string, id: string) {
  return act.once(store, makingOf(shot), undefined, async () => {
    const { here, documentId } = store.operation()
    const { cuts } = store
    const { runs, openRequests } = store.state
    const session = await api.session()
    const s = store.state
    if (!here() || !s.online || store.cuts !== cuts || !s.ordered.includes(id)) return
    if (session.documentId !== documentId || personOf(session) !== personOf(s)) return void toast('项目或账号已更改，请重新打开分镜')
    const card = readImage(session.document.nodes[id])
    if (!card || card.results.length || session.rev !== s.rev || session.lostTasks?.mayBill) return void toast('请等分镜同步后再核对任务')
    if (session.asks.some(({ origin }) => origin.kind === 'budget' || origin.node === id)) return void toast('视频任务仍在等待确认')
    const run = session.runs.find((r) => r.node === id)
    // Never replace more recent news from the stream. A new run or an unresolved order takes precedence over a retry.
    if (busy(s.runs.get(id))) return
    if (!equal(s.runs.get(id), runs.get(id)) || (openRequests !== s.openRequests && session.openRequests?.some((r) => r.node === id)))
      return void toast('任务状态已更新，请再次核对')
    store.pushed({
      ...(run && { runs: new Map(s.runs).set(id, run) }),
      ...(openRequests === s.openRequests && session.openRequests && { openRequests: session.openRequests }),
    })
    if (busy(run)) return
    store.set({ ordered: s.ordered.filter((node) => node !== id) })
    if (!videoWait(store.state, shot) && !run) toast('没有待处理的视频任务，请重新确认后生成')
  })
}

// Both answers to the idempotent creation command may be lost. Reuse the original command, including its position and id.
const unanswered = new WeakMap<Store, Map<string, act.Draft>>()

async function createVideo(store: Store, plan: Plan): Promise<string | null> {
  const { doc, documentId } = store.state
  const { first, draft } = plan
  const asks = unanswered.get(store) ?? new Map<string, act.Draft>()
  unanswered.set(store, asks)
  const key = JSON.stringify([documentId, first, draft.recipe, plan.of])
  let next = asks.get(key)
  if (!next) {
    const source = doc.nodes[first.node]!
    const size = draftSize(draft.recipe)
    const spot = besides(nodeRect(source, readImage(source)!), size, act.allRects(store))
    next = { ...draft, at: { x: spot.x + size.w / 2, y: spot.y + size.h / 2 } }
  }
  const attempt = next
  const id = await act.createPicture(store, attempt, {
    whole: true,
    seen: { documentId, baseRev: store.state.rev },
    asks: (ask) => {
      if (ask) asks.set(key, { ...attempt, ask })
      else asks.delete(key)
    },
  })
  if (id) asks.delete(key)
  return id
}

/** Check again before creating the card; `act.run` and the kernel carry the price actually seen, not a later quote. */
export async function orderVideo(
  store: Store,
  shot: string,
  plan: Plan,
  said: SaidCost,
  {
    on,
    key,
    save,
    active,
    refresh,
  }: { on: string; key: string; save(): Promise<boolean>; active(): boolean; refresh(answer: JobCheck): void },
): Promise<void> {
  const { here } = store.operation()
  const { first, draft } = plan
  const { recipe } = draft
  const { cuts } = store
  if (!said.price) return
  const video = { shot, first, on, key }
  const price: ShownPrice = { ...said.price, video }
  const before = videoCard(store.state.doc, shot, first.node)
  const previous = before && store.state.runs.get(before.id)
  const refuse = (why: string) => {
    toast(`${why}，未生成视频`)
    return false
  }
  const confirmed = (card?: string): boolean => {
    const s = store.state
    if (!here() || s.workspace !== 'board') return false
    if (!active()) return refuse('视频确认已关闭')
    if (cuts !== store.cuts || !s.online) return refuse('连接中断')
    if (!holds(s, 'edit') || !holds(s, 'run')) return refuse('没有生成权限')
    if (placeOf(s.backend, recipe.model) !== on) return refuse('运行位置已更改')
    const shown = shotShows(s.doc, shot)
    if (shown?.card !== first.node || shown.source.asset !== first.asset) return refuse('镜头画面已更改')
    const pending = videoCard(s.doc, shot, first.node)
    if (pending?.id !== (card ?? before?.id)) return refuse('镜头版本已更改')
    if (videoWait(s, shot)) return refuse('请先核对视频任务')
    if (pending) {
      const run = s.runs.get(pending.id)
      if (busy(run) || !equal(run, pending.id === before?.id ? previous : undefined)) return refuse('请先核对视频任务')
    }
    const request = requestOf(s.doc, draft, pending)
    if (!equal(request.of, plan.of) || !equal(request.settings, plan.settings) || !sameDraftRecipe(request.sent, plan.sent))
      return refuse('镜头内容已更改')
    if (request.reuse !== (card ?? plan.reuse) || (card && stopOf(store, card))) return refuse('视频参数已更改，请重新确认')
    return true
  }
  await act.once(store, makingOf(shot), undefined, async () => {
    if (!confirmed()) return
    if (!(await save())) return void refuse('分镜未保存')
    if (!confirmed()) return
    const answer = await checkVideo(store, plan)
    if (!confirmed()) return
    if (answer.ok && answer.videoKey !== key) {
      refresh(answer)
      return void refuse('视频输入已更改，请重新确认')
    }
    const was = price.hourly?.rate ?? price.cost
    const now = answer.rate ?? answer.cost
    if (!answer.ok || !!answer.rate !== !!price.hourly || now?.currency !== was?.currency || (now?.amount ?? 0) > (was?.amount ?? 0)) {
      refresh(answer)
      return void refuse(answer.ok ? '价格已变，请重新确认' : (answer.reason ?? '无法完成生成前检查'))
    }
    const card = plan.reuse ?? (await createVideo(store, plan))
    if (!card || !here()) return
    if (!store.state.doc.nodes[card]) await store.caughtUp()
    if (!confirmed(card)) return
    const prices: SaidCosts = { [card]: { ...said, price } }
    await act.run(store, [card], prices, { confirmed: () => confirmed(card) })
  })
}
