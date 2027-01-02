/** One approved picture at a time. Production never generates onto a shot's live card. */
import { createHash, randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { equal, type ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { accountOf, originOf, requireScope } from '../auth'
import { designKey, type Job } from '../backend'
import type { KernelParts } from '../parts'
import { drawingOf } from '../pictureJobs'
import { ASSETS } from '../project'
import { resolveAsset } from '../routes/film'
import type { Session } from '../session'
import type { BackendInfo, BackendModel, BackendSummary } from '../shared/api'
import { privateText } from '../shared/creationMedia'
import { withoutLegacyDesign } from '../shared/creationMigration'
import { creativePlan } from '../shared/creativePlan'
import { activeCut, type Episode } from '../shared/film'
import {
  cardRects,
  cardTitle,
  castAmong,
  fitChange,
  IMAGE,
  initialSampling,
  inputIssue,
  inputName,
  isSettingNode,
  modelInputs,
  money,
  OUT,
  placeOf,
  readImage,
  readsDepth,
  recipeSchema,
  roleName,
  runnableModels,
  settingNode,
  shownAsset,
  shownResult,
  sumCosts,
  type ImageParams,
  type Input,
  type Recipe,
} from '../shared/image'
import { NODE_SIZE, placeAround } from '../shared/layout'
import { mediaOf } from '../shared/media'
import { PICTURE_ID, VISUAL_ID } from '../shared/mediaId'
import { currentValues } from '../shared/modelFields'
import { sentWords } from '../shared/promptLanguage'
import { KernelError, type CallContext } from '../shared/rpc'
import { newVideoSeconds } from '../shared/shotLength'
import { settingsNamed, shotAt } from '../shared/shotPlaces'
import { shapedRecipe } from '../shared/shotRecipe'
import { cardsOf, shotShows } from '../shared/shots'
import { shotWords, withAvoided } from '../shared/shotWords'
import { newPictureRecipe } from '../shared/standing'
import type { StoryShot } from '../shared/story'
import type { Cut, FilmSource } from '../shared/timeline'
import type { ToolContext } from '../tools/registry'

export interface GenerationCheckpoint {
  node: string
  run: string
  fingerprint: string
  cost: Cost[]
  /** Only a prepared take is known not to have been sent. Mark it queued before entering the spend gate. */
  phase: 'prepared' | 'queued'
}

type Checkpoint = (state: GenerationCheckpoint) => Promise<void>
type Quote = Pick<GenerationCheckpoint, 'fingerprint' | 'cost'> & {
  description: string
  /** Full text for the approving person only, never for an agent's result or a status journal. */
  disclosure: string
}
type Draft = { job: Job; name: string }
type Plan = Draft & { quote: Quote; bound: NonNullable<Job['bound']> }
type Take = { source: FilmSource; spent: Cost[]; node: string }
const changed = () => new KernelError('conflict', '制作计划、生成位置或素材已变，请重新确认')
const uncertain = () => new KernelError('refused', '原生成任务未确认，不能重复提交。请先在任务列表或平台核对结果')
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const nameOf = (value: string) => (privateText.test(value) ? '未命名' : value.replace(/\s+/gu, ' ').trim().slice(0, 128) || '未命名')

function access(parts: KernelParts, session: Session, ctx: CallContext, tool?: ToolContext): string {
  for (const scope of ['own', 'edit', 'run'] as const) requireScope(ctx.principal, scope)
  if (ctx.principal?.kind === 'agent' || (parts.accountNeeded && !ctx.principal?.account))
    throw new KernelError('forbidden', '请在「AI 工具」或内置小派中确认计划')
  const account = accountOf(ctx.principal)
  if (parts.current() !== session || (tool && (tool.session !== session || tool.account !== account || !tool.turn))) throw changed()
  return account
}

function choices(info: BackendInfo, selected?: string) {
  return runnableModels(info).flatMap((model) => {
    const at = info.backends.find((b) => b.id === model.backend)
    if (
      !at ||
      at.machineOffline ||
      at.billed ||
      model.prices?.some((p) => p.per === 'hour') ||
      (model.takes && !model.takes.includes('prompt'))
    )
      return []
    return (['video', 'image'] as const).flatMap((output) => {
      if (!model.capabilities.includes(output === 'video' ? 'text-to-video' : 'text-to-image')) return []
      const id = hash([at.id, model.id, output])
      if ((selected && id !== selected) || placeOf(info, model.id) !== at.id) return []
      return [{ id, name: `${nameOf(at.name)} · ${nameOf(model.name)} · ${output === 'video' ? '视频' : '图片'}`, output, model }]
    })
  })
}

export function batchGenerators(parts: KernelParts, session: Session, ctx: CallContext): { id: string; name: string }[] {
  if (ctx.principal && !ctx.principal.scopes.includes('run')) return []
  return choices(parts.backends.info(access(parts, session, ctx))).map(({ id, name }) => ({ id, name }))
}

/** The kernel resolved the card's words (including connected text), inputs and pinned setting revisions. */
function variant(session: Session, account: string, node: string): Draft {
  const job = session.job(node, account)
  const card = readImage(session.bus.document.nodes[node])
  if (typeof job === 'string' || !card?.recipe || job.recipe.output === 'audio')
    throw new KernelError('unavailable', '这张卡片没有可用的画面生成参数，请检查输入和模型')
  return {
    name: nameOf(cardTitle(session.bus.document, card)),
    job: {
      node,
      recipe: { ...job.recipe, count: 1, seed: null },
      inputs: job.inputs,
      ...(job.drawing && { drawing: job.drawing }),
      ...(job.cast?.length && { cast: job.cast }),
    },
  }
}

function repairDraft(session: Session, account: string, cut: Cut, id: string): Draft {
  const clip = cut.clips.find((c) => c.id === id) ?? cut.overlays?.find((c) => c.id === id)
  if (!clip || cut.locked.includes('picture') || clip.protected || clip.template || clip.excluded)
    throw new KernelError('refused', '片段已锁定、受保护、已排除或不在此剪辑中')
  const { nodes } = session.bus.document
  const shot = 'shotId' in clip ? clip.shotId : undefined
  const node = clip.source?.nodeId ?? (shot && (shotAt(nodes, shot)?.card ?? cardsOf(nodes, shot).find((c) => c.p.recipe)?.id))
  const card = node && readImage(nodes[node])
  if (
    !node ||
    !card ||
    (clip.source
      ? !(shownResult(card)?.asset === clip.source.asset || card.results.some((r) => r.asset === clip.source?.asset))
      : card.shotId !== shot)
  )
    throw new KernelError('unavailable', '此片段未关联可重新生成的画布卡片')
  return variant(session, account, node)
}

function boardDraft(parts: KernelParts, session: Session, account: string, episode: Episode, shot: StoryShot, generator?: string): Draft {
  const doc = session.bus.document
  const place = shotAt(doc.nodes, shot.id)
  if (place && place.episode.id !== episode.id) throw changed()
  if (shotShows(doc, shot.id)) throw new KernelError('conflict', '此分镜已有画面，不会覆盖')
  const cards = cardsOf(doc.nodes, shot.id).filter((c) => c.p.recipe)
  const original = cards.find((c) => c.id === place?.card) ?? cards[0]
  if (original) return variant(session, account, original.id)
  const info = parts.backends.info(account)
  const chosen = generator && choices(info, generator)[0]
  if (!chosen) throw new KernelError('unavailable', '此分镜没有生成参数，请选择可用的文生图或文生视频模型')
  return newShotDraft(doc, episode, shot, info, parts.settings(account), chosen)
}

/** Both production paths fit a single shot to the active cut, including its pinned settings and reference sockets. */
export function newShotDraft(
  doc: ProjectDocument,
  episode: Episode,
  shot: StoryShot,
  info: BackendInfo,
  defaults: Parameters<typeof newPictureRecipe>[0],
  { model, output }: { model: BackendModel; output: 'image' | 'video' },
  seconds = newVideoSeconds(doc, shot, info),
): Draft & { omitted: boolean } {
  const settings = settingsNamed(doc.nodes, episode.shots.find((s) => s.id === shot.id)?.references ?? [])
  const prompt = shotWords(shot.action.trim() ? shot : { ...shot, action: shot.source }, settings, output)
  if (!prompt.trim()) throw new KernelError('invalid', '分镜缺少可用于生成的画面描述')
  const cut = activeCut(episode)
  const lengths = model.limits?.durations?.toSorted((a, b) => a - b)
  const duration = lengths?.find((n) => n >= seconds) ?? lengths?.at(-1) ?? Math.min(60, Math.max(1, Math.ceil(seconds)))
  const start = newPictureRecipe(defaults, info, prompt)
  const fitted = fitChange(
    start,
    {
      model: model.id,
      output,
      count: 1,
      ...(output === 'video' && { duration, fps: Math.min(cut.fps, 60) }),
    },
    info,
  )
  const shaped = shapedRecipe(initialSampling(fitted, info), cut, info)
  const recipe = { ...shaped, negative: withAvoided(shaped.negative, settings) }
  if (recipe.model !== model.id || recipe.output !== output) throw changed()
  const { images } = modelInputs(info, model.id, output)
  const last = images.some((s) => s.role === 'last' && s.min)
  const required = images.filter((s) => (s.min && s.role !== 'reference') || (last && s.role === 'first'))
  const inputs: Input[] = [...new Set(shot.imageIds)].map((node, i) => {
    const asset = shownAsset(doc, node)
    if (!asset) throw new KernelError('invalid', '分镜连接的参考图缺失')
    const role =
      required[i]?.role ??
      (images.some((s) => s.role === 'reference') ? 'reference' : output === 'video' ? (i === 0 ? 'first' : 'last') : 'init')
    return { role, node, asset }
  })
  const cast = castAmong(settings, inputs, recipe, info)
  for (const member of cast) for (const asset of member.adds) inputs.push({ node: settingNode(member.entityId), role: 'reference', asset })
  const name = `${nameOf(episode.name)} · 镜头 ${nameOf(shot.number || String(episode.story.shots.findIndex((s) => s.id === shot.id) + 1))}`
  return {
    name,
    omitted: cast.some((member) => member.lacks),
    job: {
      node: '',
      recipe,
      inputs,
      ...drawingOf(doc, recipe, inputs),
      ...(cast.length && { cast: cast.map(({ entityId, revisionId, pictures }) => ({ entityId, revisionId, pictures: [...pictures] })) }),
    },
  }
}

/** Compare the actual request, not the canvas position or the project's local copy of a workflow file. */
function receipt(job: Pick<Job, 'recipe' | 'inputs' | 'cast'>, on: string, plugin: string, cost: Cost[]): string {
  const { source: _, ...recipe } = recipeSchema.parse(job.recipe)
  return hash([
    on,
    plugin,
    recipe,
    job.inputs.map((i) => [i.node, i.role, i.asset]),
    job.cast?.map((c) => [c.entityId, c.revisionId, c.pictures]) ?? [],
    cost.map((c) => [c.currency, c.amount]),
  ])
}

type Bound = Plan['bound']
const route = ({ id: on, plugin, cloud, machine }: BackendSummary): Bound => ({
  on,
  plugin,
  cloud: !!cloud,
  ...(machine !== undefined && { machine }),
})
// A finished result has its engine's provenance but does not need that engine online. Only submission also checks its location.
const fingerprint = (job: Job, at: Bound, cost: Cost[]) =>
  `${receipt(job, at.on, at.plugin, cost)}:${hash([at.machine, at.cloud, at.design, job.drawing])}`

export function unresolved(session: Session, account: string, node: string, recipe: Recipe, prior?: GenerationCheckpoint) {
  const related = (id: string) => {
    if (prior?.node === id) return false
    if (id === node) return true
    const card = readImage(session.bus.document.nodes[id])
    return node ? card?.from === node : card?.recipe?.model === recipe.model && card.recipe.prompt === recipe.prompt
  }
  return (
    session
      .openRequests(account)
      .some(
        (r) =>
          r.node &&
          ['unknown', 'lost', 'cancelling', 'stopped'].includes(r.status) &&
          (related(r.node) || (r.kind === 'generate' && r.homeless)),
      ) ||
    session.runs.states().some((r) => (r.state !== 'failed' || r.interrupted || r.request) && related(r.node)) ||
    (node && session.othersJobs([node], 'generate', account).length)
  )
}

async function plan(parts: KernelParts, session: Session, account: string, read: () => Draft, prior?: GenerationCheckpoint): Promise<Plan> {
  const draft = read()
  const { job, name } = draft
  const { node, recipe, inputs } = job
  const doc = session.bus.document
  if (unresolved(session, account, node, recipe, prior)) throw uncertain()
  const info = parts.backends.info(account)
  const on = placeOf(info, recipe.model)
  const model = runnableModels(info).find((m) => m.backend === on && m.id === recipe.model)
  const backend = info.backends.find((b) => b.id === on)
  if (!on || !model || !backend || backend.machineOffline) throw new KernelError('unavailable', '所用的模型或运行位置不可用')
  if (backend.billed || model.prices?.some((p) => p.per === 'hour'))
    throw new KernelError('refused', '按时计费无法保证制作额度，请选择固定价格的模型')
  if (readsDepth(recipe) && inputs.some((i) => i.role === 'control'))
    throw new KernelError('refused', '请先将构图照片转换为深度图，再确认生成')
  const issue =
    inputIssue(
      info,
      recipe.model,
      recipe.output,
      inputs.map((i) => i.role),
    ) || parts.backends.blocked(recipe, account)
  if (issue) throw new KernelError('unavailable', issue)
  const resolve = resolveAsset(session)
  if ((inputs.length || recipe.source) && !(await lstat(join(session.project.dir, ASSETS))).isDirectory())
    throw new KernelError('refused', '生成输入不在项目文件夹中')
  for (const { asset } of inputs)
    if (!PICTURE_ID.test(asset) || !(await resolve(asset))) throw new KernelError('not-found', '参考图不在项目中')
  if (recipe.source && (recipe.source.model !== recipe.model || !(await resolve(recipe.source.asset))))
    throw new KernelError('not-found', '缺少此模型的项目来源文件')
  const design = creativePlan(info, recipe, inputs, on)
  if (design.problem) throw new KernelError('unavailable', design.problem)
  const fields = withoutLegacyDesign(currentValues(recipe))
  const negative = sentWords(recipe, recipe.negative)
  if ([design.prompt, negative, JSON.stringify(fields ?? {}), JSON.stringify(design.creation ?? {})].some((s) => privateText.test(s)))
    throw new KernelError('refused', '生成描述或参数中含私密信息、网址或路径，请先移除')
  const at = route(backend)
  const check = await parts.backends.check({ ...job, account, bound: at }, (asset) => session.project.assetPath(asset))
  // What a picture elsewhere on the canvas has become meanwhile does not matter, only what this one is made from.
  if (parts.current() !== session || (session.bus.document !== doc && !equal(read(), draft))) throw changed()
  if (!check.ok) throw new KernelError('unavailable', check.reason ?? '当前参数无法生成，请检查模型和输入')
  const priced = backend.cloud || !!model.prices?.length
  if (
    check.rate ||
    (!check.cost && priced) ||
    (check.cost &&
      (!check.cost.currency || !Number.isFinite(check.cost.amount) || check.cost.amount < 0 || (!priced && check.cost.amount > 0)))
  )
    throw new KernelError('refused', '无法确定本次生成的固定价格，未提交')
  const cost = check.cost?.amount ? [check.cost] : []
  const bound = { ...at, ...(recipe.creation && { design: designKey(design) }), ...(check.cost && { cost: check.cost }) }
  const references = inputs.map((i) => `${roleName[i.role]}「${nameOf(inputName(doc, i.node))}」`)
  const output = recipe.output === 'video' ? `1 段视频 · ${recipe.duration} 秒` : '1 张图片'
  const description = [
    `${nameOf(backend.name)} · ${nameOf(model.name)}`,
    output,
    `${recipe.width}×${recipe.height}`,
    `提交提示词和模型参数${references.length ? `、${references.length} 张参考图` : ''}`,
  ].join('；')
  const extras = Object.values(fields ?? {}).flatMap((values) =>
    Object.entries(values).map(([key, value]) => `${model.fields?.find((f) => f.id === key)?.title ?? key}：${JSON.stringify(value)}`),
  )
  const disclosure = [
    `「${name}」${description}；预计 ${cost.map(money).join(' + ') || '免费'}`,
    ...references,
    `提示词：${design.prompt || '（无）'}`,
    `负面提示词：${negative || '（无）'}`,
    ...(design.creation ? [`创作设置：${JSON.stringify(design.creation)}`] : []),
    ...extras,
  ].join('\n')
  if (disclosure.length > 32_000) throw new KernelError('invalid', '生成内容过长，无法完整确认，请缩短提示词或精简参考与模型参数')
  return { ...draft, bound, quote: { cost, description, disclosure, fingerprint: fingerprint(job, bound, cost) } }
}

export async function regenerationEstimate(parts: KernelParts, session: Session, ctx: CallContext, cut: Cut, id: string): Promise<Quote> {
  const account = access(parts, session, ctx)
  return (await plan(parts, session, account, () => repairDraft(session, account, cut, id))).quote
}

export async function batchEstimate(
  parts: KernelParts,
  session: Session,
  ctx: CallContext,
  episode: Episode,
  shot: StoryShot,
  generator?: string,
  prior?: GenerationCheckpoint,
): Promise<Quote> {
  const account = access(parts, session, ctx)
  return (await plan(parts, session, account, () => boardDraft(parts, session, account, episode, shot, generator), prior)).quote
}

/** Only a persisted queue hold proves that an earlier press did not send a request. */
function pending(session: Session, account: string, { node, run }: GenerationCheckpoint) {
  const card = readImage(session.bus.document.nodes[node])
  if (!card) throw uncertain()
  if (card.results.length) return { kind: 'made' as const, card }
  const { runs } = session
  if (!runs.has(node)) {
    const lost = session.lostJob(node, account)
    if (!lost) throw uncertain()
    return { kind: 'lost' as const, card, lost }
  }
  const owner = runs.origin(node)
  if (owner?.account !== account || owner.turn !== run) throw uncertain()
  const held = runs.states().some((r) => r.node === node && r.state === 'queued' && r.paused)
  return { kind: held ? ('held' as const) : ('running' as const), card }
}

/** Human-only consent material, recomputed outside the journal. An already-sent job needs no new quote or upload. */
export async function batchDisclosure(
  parts: KernelParts,
  session: Session,
  ctx: CallContext,
  episode: Episode,
  shot: StoryShot,
  generator: string | undefined,
  prior: GenerationCheckpoint | undefined,
  approvedFingerprint: string,
): Promise<string> {
  const account = access(parts, session, ctx)
  if (prior && prior.fingerprint !== approvedFingerprint) throw changed()
  if (prior?.phase === 'queued') {
    const previous = pending(session, account, prior)
    if (previous.kind !== 'held')
      return `「${nameOf(cardTitle(session.bus.document, previous.card))}」只取回原任务结果，不重新提交；原报价 ${prior.cost.map(money).join(' + ') || '免费'}。`
    const read = () => {
      const job = session.job(prior.node, account)
      if (typeof job === 'string') throw changed()
      return { job, name: nameOf(cardTitle(session.bus.document, previous.card)) }
    }
    const held = await plan(parts, session, account, read, prior)
    if (held.quote.fingerprint !== approvedFingerprint) throw changed()
    return held.quote.disclosure
  }
  const quote = await batchEstimate(parts, session, ctx, episode, shot, generator, prior)
  if (quote.fingerprint !== approvedFingerprint) throw changed()
  return quote.disclosure
}

function within(cost: Cost[], cap?: Cost) {
  if (
    sumCosts(cost).some(
      (c) => !cap || c.currency !== cap.currency || !Number.isFinite(cap.amount) || !(c.amount >= 0 && c.amount <= cap.amount),
    )
  )
    throw new KernelError('refused', '生成价格超出本次确认的剩余额度或币种不符')
}

function withdrawn(session: Session, account: string, state: GenerationCheckpoint, seq: number) {
  const place = session.runs.where(state.node, seq)
  return place.state === 'over' && place.withdrawn?.account === account && place.withdrawn.turn === state.run
}

/** Subscribe to the exact queue entry. Cancelling a production job must not cancel a later manual run on the same card. */
async function waitForTake(session: Session, account: string, state: GenerationCheckpoint, signal: AbortSignal, checkpoint?: Checkpoint) {
  const { runs } = session
  const { node, run } = state
  const seq = runs.latest(node)
  const owner = runs.origin(node)
  if (seq === undefined || (runs.has(node) && (owner?.account !== account || owner.turn !== run))) throw uncertain()
  await new Promise<void>((resolve, reject) => {
    const done = (error?: unknown) => {
      off()
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve()
    }
    const abort = () => {
      done()
      if (runs.latest(node) === seq && runs.has(node)) runs.cancel(node)
    }
    const changedRun = () => {
      if (runs.latest(node) !== seq) return done(changed())
      const place = runs.where(node, seq)
      if (place.state === 'failed') return done(new KernelError('unavailable', place.message))
      if (place.state === 'queued' && place.paused) return done(uncertain())
      if (place.state === 'over') done()
    }
    const off = runs.listen(changedRun)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else changedRun()
  })
  // Closing keeps the queue for the next session. A missing entry alone never proves the request was unsent.
  const cancelled = !session.closed && withdrawn(session, account, state, seq)
  if (cancelled) await checkpoint?.({ ...state, phase: 'prepared' })
  signal.throwIfAborted()
  if (cancelled) throw new KernelError('refused', '生成任务已在提交前取消，请重新确认后继续')
}

async function result(
  parts: KernelParts,
  session: Session,
  account: string,
  state: GenerationCheckpoint,
  signal: AbortSignal,
): Promise<Take> {
  const { node, cost } = state
  const card = readImage(session.bus.document.nodes[node])
  const first = card?.results[0]
  const made = first?.made
  const at = made?.provenance?.backend
  if (
    !card ||
    !first ||
    !made ||
    !at ||
    !VISUAL_ID.test(first.asset) ||
    receipt(made, at.id, at.plugin, cost) !== state.fingerprint.split(':')[0]
  )
    throw uncertain()
  const charges = session.ledger
    .turn(state.run)
    .entries.filter((e) => e.account === account && e.kind === 'run' && e.targets?.includes(node))
  const spent = sumCosts(charges.flatMap((e) => e.cost)).filter((c) => c.amount > 0)
  if (cost.length && !charges.length) throw new KernelError('refused', '任务费用未确认，已停止后续生成，请核对账单')
  within(spent, cost[0])
  if (!(await resolveAsset(session)(first.asset))) throw new KernelError('not-found', '生成结果文件缺失，请先核对任务')
  await session.written(session.bus.rev)
  await session.ledger.saved()
  signal.throwIfAborted()
  if (parts.current() !== session || readImage(session.bus.document.nodes[node])?.results[0]?.asset !== first.asset) throw changed()
  return { source: mediaOf(cardTitle(session.bus.document, card), first, node), spent, node }
}

async function createCard(
  parts: KernelParts,
  session: Session,
  ctx: CallContext,
  approved: Plan,
  signal: AbortSignal,
  checkpoint?: Checkpoint,
  tool?: ToolContext,
): Promise<GenerationCheckpoint> {
  const { job, name, quote } = approved
  const doc = session.bus.document
  const run = randomUUID()
  const source = job.recipe.source ?? (await parts.keptSource(job.recipe.model, accountOf(ctx.principal)))
  const recipe = source ? { ...job.recipe, source } : job.recipe
  const params: ImageParams = {
    name: `${name} · 制作候选`,
    recipe,
    results: [],
    current: 0,
    size: NODE_SIZE,
    steps: [],
    outputs: {},
    ...(job.node && { from: job.node }),
    ...(job.cast && { cast: job.cast.map(({ entityId, revisionId }) => ({ entityId, revisionId })) }),
  }
  const at = doc.nodes[job.node]?.position ?? { x: 0, y: 0 }
  const position = placeAround([{ w: NODE_SIZE, h: (NODE_SIZE * recipe.height) / recipe.width }], at, cardRects(doc))[0]!
  const edges = job.inputs.filter((i) => !isSettingNode(i.node)).map((i) => ({ from: i.node, to: run, port: i.role, fromPort: OUT }))
  const args = { nodes: [{ key: run, type: IMAGE, position, params }], edges }
  const actor = tool?.actor ?? originOf(ctx.principal).actor
  // canvas.paste names a single new card by the invocation digest and its zero-based index (ProjectEdits.idFor).
  const command = 'canvas.paste'
  const node = `${hash([actor, run, command, args]).slice(0, 32)}-0`
  const state: GenerationCheckpoint = { node, run: tool?.turn ?? run, fingerprint: quote.fingerprint, cost: quote.cost, phase: 'prepared' }
  await checkpoint?.(state)
  signal.throwIfAborted()
  if (parts.current() !== session || session.bus.document.nodes[node]) throw changed()
  const written = session.bus.execute({
    actor,
    id: run,
    command,
    args,
    baseRev: session.bus.rev,
    ...session.stepAccount(accountOf(ctx.principal)),
    ...(tool?.turn && { turn: tool.turn }),
    ...(tool?.turnLabel && { turnLabel: tool.turnLabel }),
  })
  if (!written.ok || !session.bus.document.nodes[node]) throw new KernelError('conflict', '未能创建独立的生成卡片')
  await session.written(written.rev)
  return state
}

async function submit(
  parts: KernelParts,
  session: Session,
  ctx: CallContext,
  bound: Bound,
  prior: GenerationCheckpoint,
  signal: AbortSignal,
  still: () => void,
  checkpoint?: Checkpoint,
  tool?: ToolContext,
) {
  const { node, cost } = prior
  const account = access(parts, session, ctx, tool)
  const { runs, bus } = session
  const doc = bus.document
  const held = prior.phase === 'queued'
  const state = !held && tool?.turn && tool.turn !== prior.run ? { ...prior, run: tool.turn } : prior
  const card = readImage(doc.nodes[node])
  const job = session.job(node, account)
  if (
    !card ||
    card.shotId ||
    card.results.length ||
    card.steps.length ||
    typeof job === 'string' ||
    job.skip ||
    fingerprint(job, bound, cost) !== state.fingerprint
  )
    throw changed()
  const seq = runs.latest(node)
  if (!held && seq !== undefined && !withdrawn(session, account, prior, seq)) throw uncertain()
  const check = () => {
    signal.throwIfAborted()
    still()
    const info = parts.backends.info(account)
    const at = info.backends.find((b) => b.id === bound.on)
    if (
      parts.current() !== session ||
      (bus.document !== doc && !equal(session.job(node, account), job)) ||
      parts.backends.listed({ ...job, account })?.on !== bound.on ||
      !at ||
      at.billed ||
      at.plugin !== bound.plugin ||
      !!at.cloud !== bound.cloud ||
      at.machine !== bound.machine ||
      (bound.design && designKey(creativePlan(info, job.recipe, job.inputs, bound.on)) !== bound.design)
    )
      throw changed()
    if (runs.latest(node) !== seq) throw uncertain()
    if (held) {
      const place = seq !== undefined && runs.where(node, seq)
      if (!place || place.state !== 'queued' || !place.paused) throw uncertain()
    }
  }
  check()
  if (!held) await checkpoint?.({ ...state, phase: 'queued' })
  const request = {
    kind: held ? ('held' as const) : ('generate' as const),
    nodes: [node],
    signal,
    prices: { [node]: cost[0] ? { cost: cost[0] } : {} },
    only: { job: { ...job, bound }, check },
  }
  try {
    check()
    if (tool) await tool.spend(request)
    else await parts.spend.run({ ...request, ...originOf(ctx.principal), turn: state.run, ...(ctx.client && { client: ctx.client }) })
  } catch (error) {
    // The gate refused before a new queue entry existed. Preserve the original cancellation proof across refusals.
    if (!held && runs.latest(node) === seq) await checkpoint?.(prior)
    throw error
  }
  await waitForTake(session, account, state, signal, checkpoint)
  return result(parts, session, account, state, signal)
}

/** `still` throws once what the candidate is for has changed. It is asked again as the order goes out, however long the approval took. */
export async function regenerate(
  parts: KernelParts,
  session: Session,
  ctx: CallContext,
  cut: Cut,
  id: string,
  cap: Cost,
  signal: AbortSignal,
  still: () => void,
  approvedFingerprint?: string,
  tool?: ToolContext,
): Promise<Take> {
  signal.throwIfAborted()
  const account = access(parts, session, ctx, tool)
  const approved = await plan(parts, session, account, () => repairDraft(session, account, cut, id))
  still()
  if (approved.quote.fingerprint !== approvedFingerprint) throw changed()
  within(approved.quote.cost, cap)
  const state = await createCard(parts, session, ctx, approved, signal, undefined, tool)
  return submit(parts, session, ctx, approved.bound, state, signal, still, undefined, tool)
}

export async function generateShot(
  parts: KernelParts,
  session: Session,
  ctx: CallContext,
  episode: Episode,
  shot: StoryShot,
  generator: string | undefined,
  cap: Cost | undefined,
  signal: AbortSignal,
  still: () => void,
  checkpoint: Checkpoint,
  prior?: GenerationCheckpoint,
  approvedFingerprint?: string,
  tool?: ToolContext,
): Promise<Take> {
  signal.throwIfAborted()
  const account = access(parts, session, ctx, tool)
  if (prior && prior.fingerprint !== approvedFingerprint) throw changed()
  if (prior?.phase === 'queued') {
    const { node } = prior
    const previous = pending(session, account, prior)
    if (previous.kind === 'made') return result(parts, session, account, prior, signal)
    if (previous.kind !== 'held') {
      if (previous.kind === 'lost') session.reconnect(account, previous.lost)
      await waitForTake(session, account, prior, signal, checkpoint)
      return result(parts, session, account, prior, signal)
    }
    // Only the queue knows a held job was never sent. Its persisted snapshot remains binding even on a new approval.
    within(prior.cost, cap)
    const job = session.job(node, account)
    if (typeof job === 'string') throw changed()
    const on = parts.backends.listed({ ...job, account })?.on
    const info = parts.backends.info(account)
    const place = info.backends.find((b) => b.id === on)
    if (!place) throw changed()
    const bound = {
      ...route(place),
      ...(job.recipe.creation && { design: designKey(creativePlan(info, job.recipe, job.inputs, on)) }),
      ...(prior.cost[0] && { cost: prior.cost[0] }),
    }
    return submit(parts, session, ctx, bound, prior, signal, still, checkpoint, tool)
  }
  const approved = await plan(parts, session, account, () => boardDraft(parts, session, account, episode, shot, generator))
  if (approved.quote.fingerprint !== approvedFingerprint) throw changed()
  within(approved.quote.cost, cap)
  const state =
    prior && session.bus.document.nodes[prior.node] ? prior : await createCard(parts, session, ctx, approved, signal, checkpoint, tool)
  return submit(parts, session, ctx, approved.bound, state, signal, still, checkpoint, tool)
}
