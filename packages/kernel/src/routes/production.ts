import { createHash, randomUUID } from 'node:crypto'
import type { ProjectDocument } from '@picreation/core'
import { accountOf, namedAccount, requireScope } from '../auth'
import { reviewEdits } from '../film/editReview'
import type { EditReviewRequest } from '../shared/editReview'
import type { FilmWork } from '../film/jobs'
import { produce } from '../film/production'
import { productionInput, type ProductionInput } from '../film/productionInput'
import { repairPlanFor } from '../film/repairLoop'
import type { FilmRuntime } from '../film/render'
import { regenerate, regenerationEstimate } from '../film/studioGeneration'
import { watched } from '../film/watched'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import type { Session } from '../session'
import { applyProduction } from '../shared/applyProduction'
import type { productionCalls } from '../shared/calls/production'
import { cleanName } from '../shared/delivery'
import { readFilm } from '../shared/film'
import { followCut } from '../shared/followCut'
import { money, pastBudget, sumCosts } from '../shared/image'
import { productionNeedsRun, type ProductionPlan, type ProductionResult } from '../shared/production'
import { because } from '../shared/reason'
import { goOn, newTakes, shapeOf } from '../shared/takes'
import { KernelError, type ArgsOut, type CallContext, type Handlers } from '../shared/rpc'
import { filmLength, playedCut, type Cut } from '../shared/timeline'
import type { ToolContext } from '../tools/registry'
import type { PreparedDownloads } from './delivery'
import { filmLabel, filmService, resolveAsset, workOn } from './film'
import { filmZip } from './workprint'

type Task = ArgsOut<typeof productionCalls.produceFilm>[0]
const stale = (paid?: boolean) => new KernelError('conflict', `项目、剪辑或生成条件已更改，${goOn(paid, '请重新确认制作计划')}`)

export function productionRoutes(parts: KernelParts, processes: ProcessSupervisor, prepared: PreparedDownloads) {
  const { current, backends, gateway } = parts
  const { start, room, inFolder, runtime } = filmService(parts, processes)
  const plans = new WeakMap<Session, Map<string, { expires: number; binding: string }>>()

  function snapshot(request: Task, ctx: CallContext) {
    requireScope(ctx.principal, 'own')
    requireScope(ctx.principal, 'edit')
    if (productionNeedsRun(request.operation)) requireScope(ctx.principal, 'run')
    const session = current()
    const account = accountOf(ctx.principal)
    const target = workOn(session, request, () => backends.info(account))
    if (!target) throw stale()
    const { cut, film, episode, media } = target
    function check(clip?: string, paid?: boolean) {
      try {
        if (current() === session && target!.holds(clip)) return
      } catch (error) {
        // An edit of the cut itself has a reason of its own, which says to start over.
        if (!paid) throw error
      }
      throw stale(paid)
    }
    // A repair may add independent recipe cards. Whatever else happened on the canvas while one was made, it is paid for.
    async function generated<T extends { node: string }>(work: () => Promise<T>, paid: boolean) {
      check(undefined, paid)
      const before = session.bus.document
      const answer = await work()
      if (!session.bus.document.nodes[answer.node] || before.nodes[answer.node]) throw stale(paid)
      check(undefined, true)
      return answer
    }
    return { session, account, cut, film, episode, media, check, generated }
  }

  async function inspect(request: Task, ctx: CallContext, { session, episode, cut, account, check }: ReturnType<typeof snapshot>) {
    const { operation: op } = request
    if (op.type !== 'repairLoop') throw new KernelError('invalid', '只有自动修复需要先确认修复计划')
    const { steps, warnings, generate } = repairPlanFor(episode, cut, op)
    const runs = new Map<string, string>()
    const prices = []
    for (const id of generate) {
      if (!op.cap || !op.generate) throw new KernelError('refused', '没有授权生成修复素材')
      const { cost, disclosure, fingerprint } = await regenerationEstimate(parts, session, ctx, cut, id)
      check()
      runs.set(id, fingerprint)
      prices.push(...cost)
      steps.push(disclosure)
    }
    const total = sumCosts(prices)
    if (op.cap) {
      const limit = op.cap
      if (total.some((c) => c.currency !== limit.currency && c.amount > 0) || pastBudget(limit, [], total))
        throw new KernelError('refused', `生成预计 ${total.map(money).join('、')}，不在预算 ${money(limit)} 内`)
      warnings.push(
        `最多生成 ${runs.size} 个候选，预计 ${total.map(money).join('、') || '免费'}，预算上限 ${money(limit)}。已提交的生成即使未采用也可能计费。`,
      )
    }
    const binding = createHash('sha256')
      .update(
        JSON.stringify([
          account,
          ctx.principal?.id,
          ctx.client,
          ctx.remote,
          request.documentId,
          episode.id,
          shapeOf(cut),
          cut.clips.filter(({ id }) => runs.has(id)),
          op,
          steps,
          warnings,
          [...runs],
        ]),
      )
      .digest('hex')
    return { steps, warnings, runs, binding }
  }

  async function productionPlan(request: Task, ctx: CallContext): Promise<ProductionPlan> {
    const target = snapshot(request, ctx)
    const { steps, warnings, binding } = await inspect(request, ctx, target)
    target.check()
    const approvals = plans.get(target.session) ?? new Map<string, { expires: number; binding: string }>()
    plans.set(target.session, approvals)
    const now = Date.now()
    for (const [key, entry] of approvals) if (entry.expires <= now || entry.binding === binding) approvals.delete(key)
    if (approvals.size >= 128) approvals.delete(approvals.keys().next().value!)
    const approval = randomUUID()
    approvals.set(approval, { expires: now + 10 * 60_000, binding })
    return { steps, warnings, approval }
  }

  function startProduction<T>(
    session: Session,
    cut: Cut,
    ctx: CallContext,
    id: string,
    make: (at: FilmWork, heard?: (p: FilmRuntime['process']) => FilmRuntime['process']) => Promise<T>,
  ) {
    const about = { id, kind: 'production' as const, cut: cut.name, by: namedAccount(ctx.principal) }
    const why = '制作失败，请检查素材、可用空间及本地运行环境'
    if (!gateway) return start(session, about, why, make).done
    const ms = (1000 * filmLength(playedCut(cut))) / cut.fps
    return start(
      session,
      about,
      why,
      (at) => watched(at, ms, room, make),
      () => gateway.ask('filmTurn', {}),
    ).done
  }

  async function editReview(request: EditReviewRequest, ctx: CallContext, tool?: ToolContext) {
    requireScope(ctx.principal, 'own')
    requireScope(ctx.principal, 'edit')
    const { documentId, rev, episodeId, cutId, job } = request
    const stored = readFilm(current().bus.document.nodes)
      .film.episodes.find((e) => e.id === episodeId)
      ?.cuts.find((c) => c.id === cutId)
    if (!stored) throw stale()
    const { session, film, episode, cut, account, check } = snapshot(
      { documentId, rev, episodeId, cut: stored, operation: { type: 'auditProgram' } },
      ctx,
    )
    const owner = JSON.stringify([account, ctx.principal?.id])
    const resolve = resolveAsset(session)
    const review = async (input?: ProductionInput) => {
      const report = await reviewEdits(session, owner, cut, episode, film.entities, resolve, check, input, input && request.range)
      if (!tool) report.workedOn = { rev: session.bus.rev, cut }
      return report
    }
    if (!job) return review()
    await session.films.yieldCache()
    check()
    tool?.signal.throwIfAborted()
    return startProduction(session, cut, ctx, job, ({ signal, progress }, heard = (p) => p) =>
      inFolder('edit-review-', async (dir) => {
        check()
        signal.throwIfAborted()
        let tools: Promise<FilmRuntime> | undefined
        const input = productionInput(
          parts,
          session,
          account,
          episode,
          cut,
          {
            dir,
            signal,
            progress,
            room,
            runtime: () => (tools ??= runtime(signal, false).then((found) => ({ ...found, process: heard(found.process) }))),
          },
          !ctx.remote && !gateway && !parts.accountNeeded,
        )
        return review(input)
      }),
    )
  }

  async function run(request: Task, id: string, ctx: CallContext, tool?: ToolContext): Promise<ProductionResult> {
    const target = snapshot(request, ctx)
    const { session, account, episode, cut, media, check } = target
    const { operation: op, approval } = request
    const exporting = op.type === 'frameFiles' && op.action === 'export'
    if (request.folder !== undefined && !exporting) throw new KernelError('invalid', '只有导出时可指定保存位置')
    const approvals = plans.get(session)
    const entry = approval && approvals?.get(approval)
    if (op.type === 'repairLoop' && (!entry || entry.expires <= Date.now()))
      throw new KernelError('refused', '请先查看并确认完整修复计划，授权仅限一次')
    await session.films.yieldCache()
    check()
    tool?.signal.throwIfAborted()
    const make = ({ signal, progress }: FilmWork, heard = (p: FilmRuntime['process']) => p) =>
      inFolder('production-', async (dir) => {
        check()
        signal.throwIfAborted()
        // Claim and reprice inside the cancellable film job, before any provider submission.
        const authorize = async () => {
          if (!entry || !approval || !approvals?.delete(approval) || entry.expires <= Date.now()) throw stale()
          const plan = await inspect(request, ctx, target)
          signal.throwIfAborted()
          if (entry.binding !== plan.binding) throw stale()
          return plan.runs
        }
        const runs = op.type === 'repairLoop' ? await authorize() : undefined
        let made = false
        const folder = request.folder === undefined ? undefined : await jailed(ctx.principal, request.folder)
        let tools: Promise<FilmRuntime> | undefined
        const label = exporting
          ? await filmLabel(session, cut, { captions: 'burn', format: 'mp4', mark: true, ...(op.range && { range: op.range }) })
          : undefined
        const input = productionInput(
          parts,
          session,
          account,
          episode,
          cut,
          {
            dir,
            signal,
            progress,
            room,
            runtime: () => (tools ??= runtime(signal, false).then((found) => ({ ...found, process: heard(found.process) }))),
          },
          !ctx.remote && !gateway && !parts.accountNeeded,
          {
            media,
            ...(label !== undefined && { label }),
            async deliver(name, mime, write) {
              if (!exporting || mime !== 'application/zip' || !name.endsWith('.zip')) throw new KernelError('invalid', '未知的交付格式')
              check()
              return filmZip(parts, prepared, ctx, folder, signal, check, cleanName(name.slice(0, -4)), write)
            },
          },
        )
        // Of a file made of one it made before, what that was made from counts as well.
        const derived = new Map<string, string[]>()
        const { put } = input
        input.put = async (file, origins) => {
          const asset = await put(file, origins)
          derived.set(asset, [...new Set(origins.flatMap((origin) => [origin, ...(derived.get(origin) ?? [])]))])
          return asset
        }
        if (runs?.size && op.type === 'repairLoop' && op.cap) {
          const ceiling = op.cap
          let remaining = ceiling.amount
          input.generate = async (clip, cap) => {
            const approved = runs.get(clip)
            if (!approved || cap.currency !== ceiling.currency || cap.amount < 0 || cap.amount > remaining + 1e-9)
              throw new KernelError('refused', '超出已确认的生成范围或预算')
            runs.delete(clip)
            const result = await target.generated(
              () =>
                regenerate(parts, session, ctx, cut, clip, cap, signal, () => check(clip), approved, tool).catch((error: unknown) => {
                  if (!made || signal.aborted || tool?.signal.aborted) throw error
                  throw because(goOn(true, ''), error)
                }),
              made,
            )
            made = true
            remaining -= result.spent.reduce((amount, c) => amount + c.amount, 0)
            return result
          }
        }
        const result = await produce(input, op)
        signal.throwIfAborted()
        check(undefined, made)
        // It read other versions too, whose shots may have come to last another time.
        const plays = (doc: ProjectDocument, id: string, version: string) => {
          const of = input.film.episodes.find((e) => e.id === id)
          const stored = of?.cuts.find((c) => c.id === version)
          if (!of || !stored) throw stale(made)
          return followCut(doc, of, stored, input.offering)
        }
        const others = result.otherCuts?.map(({ episodeId, cut: { id } }) => ({ episodeId, cut: plays(input.doc, episodeId, id) }))
        if (others?.some(({ episodeId, cut: was }) => !newTakes(was, plays(session.bus.document, episodeId, was.id)))) throw stale(made)
        try {
          applyProduction(input.film, episode, cut, result, input.doc, input.offering, input.newId, Date.now())
        } catch (error) {
          if (!(error instanceof Error)) throw error
          throw because('无法应用制作结果', error, 'invalid')
        }
        if (made) result.basedOn = session.bus.rev
        if (derived.size) result.derived = [...derived].map(([asset, from]) => ({ asset, from }))
        return { ...result, workedOn: { rev: session.bus.rev, cut, ...(others && { others }) } }
      })
    return startProduction(session, cut, ctx, id, make)
  }
  const routes: Handlers<typeof productionCalls> = { agentEditReview: editReview, productionPlan, produceFilm: run }
  return { routes, run, productionPlan, editReview }
}
