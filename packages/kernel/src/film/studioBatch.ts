import { randomUUID } from 'node:crypto'
import { equal, type ProjectDocument } from '@picreation/core'
import { callUnderWay } from '../activity'
import { accountOf, actorOf } from '../auth'
import { rememberFilmExport } from '../filmAcceptance'
import type { KernelParts } from '../parts'
import { renderFilmRecord, type filmService } from '../routes/film'
import type { Session } from '../session'
import { exportCheck } from '../taskResult'
import { checkCreation } from '../shared/applyCreation'
import { applyProduction } from '../shared/applyProduction'
import { filmPlace, readFilm, replaceEpisode, type Episode, type Film, type FilmEdit } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { readImage, shownResult, sumCosts, type Offering } from '../shared/image'
import { filmChange } from '../shared/reviews'
import { KernelError, type CallContext } from '../shared/rpc'
import { latestSince, shotShows } from '../shared/shots'
import { filmLength, playedCut, type Cut } from '../shared/timeline'
import { backgroundEntry } from '../tools/longWork'
import type { ToolContext } from '../tools/registry'
import { auditProgram } from './auditProgram'
import {
  acknowledge,
  batchStamp,
  checkBatch,
  nextStep,
  requestOf,
  saveJournal,
  staleBatch,
  type BatchJournal,
  type BatchReceipt,
} from './batchJournal'
import { assembled, batchTarget, boarded, disclosureHash, repairIds } from './batchPlan'
import type { FilmWork } from './jobs'
import { productionInput } from './productionInput'
import { preflightCut, type FilmRuntime } from './render'
import { repairLoop } from './repairLoop'
import { batchDisclosure, generateShot } from './studioGeneration'
import { watched } from './watched'

/** Project the same record writes as film.save, for recovery if the project reaches disk before our acknowledgement. */
function projected(doc: ProjectDocument, { put, remove }: FilmEdit): ProjectDocument {
  const nodes = { ...doc.nodes }
  for (const { id, params } of put) nodes[id] = { ...(nodes[id] ?? { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }), params }
  for (const id of remove) delete nodes[id]
  return { ...doc, nodes }
}

function assembly(doc: ProjectDocument, film: Film, episode: Episode, cut: Cut, offering: Offering, journal: BatchJournal) {
  const shots = new Map(episode.shots.map((shot) => [shot.id, shot]))
  for (const [i, task] of journal.tasks.entries()) {
    if (!task.shot || !task.node || journal.plan.steps[i]!.episodeId !== episode.id) continue
    if (shotShows(doc, task.shot)?.card !== task.node) throw staleBatch()
    const record = shots.get(task.shot) ?? { id: task.shot, references: [] }
    shots.set(task.shot, { ...record, card: task.node })
  }
  const selected = { ...episode, shots: [...shots.values()] }
  const chosen = replaceEpisode(film, selected)
  // A named video can change the duration of a following shot. Assemble what the new selection will actually play.
  const finalDoc = projected(doc, filmChange(doc, film, chosen, offering, Date.now()))
  const stored = selected.cuts.find((version) => version.id === cut.id)!
  const next = assembled(finalDoc, selected, followCut(finalDoc, selected, stored, offering), offering)
  checkCreation(episode, cut, next)
  const cuts = episode.cuts.map((version) => (version === stored ? storedCut(next) : version))
  return { film: replaceEpisode(film, { ...selected, cuts }), result: `已组接 ${playedCut(next).clips.length} 段主画面。` }
}

type Service = ReturnType<typeof filmService>
const labels = { board: '拆分镜', generate: '补画面', assemble: '组接', audit: '审片', repair: '修复与复核', export: '导出验片' }

/** One project film job. No nested job or second encoder queue, even while a repair tests several alternatives. */
export async function runBatch(
  parts: KernelParts,
  service: Service,
  session: Session,
  ctx: CallContext,
  journal: BatchJournal,
  file: string,
  work: FilmWork,
  approved: ReadonlyMap<number, string>,
  agent?: ToolContext,
) {
  const { plan } = journal
  const account = accountOf(ctx.principal)
  const save = () => saveJournal(file, journal)
  const check = () => {
    work.signal.throwIfAborted()
    if (parts.current() !== session) throw staleBatch()
    checkBatch(journal, session)
  }
  for (let i = nextStep(plan); i >= 0 && i < plan.steps.length; i++) {
    check()
    const step = plan.steps[i]!
    const task = journal.tasks[i]!
    step.state = 'running'
    const prior = requestOf(journal, task)
    if (prior) journal.base = batchStamp(session.bus.document, prior.node)
    await save()
    const progress = (n: number) => {
      step.progress = Math.max(0, Math.min(1, n))
      work.progress((i + step.progress) / plan.steps.length)
    }
    progress(0)
    check()
    const stage = `逐集制作 ${i + 1}/${plan.steps.length} · ${labels[step.kind]}`
    agent?.progress(stage, {
      episodeId: step.episodeId,
      cutId: task.cutId,
      frame: 0,
      rev: session.bus.rev,
      workspace: step.kind === 'board' ? 'script' : step.kind === 'generate' ? 'board' : 'edit',
      ...(task.shot && { shot: task.shot }),
      reason: step.kind === 'generate' ? '只补齐缺失镜头，不覆盖已确认的画面' : step.description.split('\n', 1)[0]!,
    })
    const { document: doc } = session.bus
    const { film } = readFilm(doc.nodes)
    const { episode, stored } = batchTarget(film, step.episodeId, task.cutId)
    const offering = parts.backends.info(account)
    const cut = followCut(doc, episode, stored, offering)
    const commit = async (command: string, args: unknown, intent: BatchReceipt) => {
      check()
      journal.intent = intent
      await save()
      check()
      const by =
        step.kind === 'export'
          ? { actor: 'system' as const }
          : {
              actor: agent?.actor ?? actorOf(ctx.principal),
              turn: agent?.turn ?? plan.id,
              turnLabel: agent?.turnLabel ?? '批量制作',
              ...session.stepAccount(account),
            }
      const outcome = session.bus.execute({ command, args, baseRev: session.bus.rev, ...by })
      if (!outcome.ok) throw new KernelError('refused', outcome.message)
      await session.written(outcome.rev)
      if (session.bus.rev !== outcome.rev || batchStamp(session.bus.document) !== intent.after) throw staleBatch()
      acknowledge(journal, outcome.rev, intent)
    }
    const store = async (next: Film, result: string) => {
      check()
      if (!equal(followCut(doc, episode, stored, parts.backends.info(account)), cut)) throw staleBatch()
      const edit = filmChange(doc, film, next, offering, Date.now())
      if (!edit.put.length && !edit.remove.length) {
        acknowledge(journal, session.bus.rev, { after: journal.base, result, spent: [] })
        return
      }
      await commit('film.save', edit, { after: batchStamp(projected(doc, edit)), result, spent: [] })
    }
    if (step.kind === 'board') {
      const next = boarded(film, episode, plan.id).episode
      await store(replaceEpisode(film, next), `已添加 ${next.story.shots.length} 个分镜。`)
    } else if (step.kind === 'generate') {
      const shot = episode.story.shots.find((s) => s.id === task.shot)
      const cap = plan.spec.cap
      if (!shot || !task.fingerprint || !cap || shotShows(doc, shot.id)) throw staleBatch()
      const remaining = cap.amount - (plan.spent.find((c) => c.currency === cap.currency)?.amount ?? 0)
      if (remaining < 0 || step.cost.some((c) => c.amount > (c.currency === cap.currency ? remaining : 0)))
        throw new KernelError('refused', '生成费用超出剩余预算，已停止')
      const terms = await batchDisclosure(parts, session, ctx, episode, shot, plan.spec.generator, prior, task.fingerprint)
      if (approved.get(i) !== disclosureHash(terms)) throw staleBatch()
      check()
      const made = await generateShot(
        parts,
        session,
        ctx,
        episode,
        shot,
        plan.spec.generator,
        { ...cap, amount: remaining },
        work.signal,
        check,
        async (request) => {
          if (plan.state !== 'running') throw staleBatch()
          if (request.phase === 'queued') agent?.cardProgress?.(stage, request.node, '按已确认的参数生成独立候选，完成后再关联分镜')
          const entry = { shot: shot.id, request }
          journal.outstanding = [...journal.outstanding.filter((entry) => entry.shot !== shot.id), entry]
          try {
            await save()
            check()
          } catch (error) {
            // The gate cannot run until this callback returns. A cancellation here is positively unsent.
            if (request.phase === 'queued') {
              entry.request = { ...request, phase: 'prepared' }
              await save()
            }
            throw error
          }
        },
        prior,
        task.fingerprint,
        agent,
      )
      check()
      if (sumCosts([...plan.spent, ...made.spent]).some((c) => c.amount > (c.currency === cap.currency ? cap.amount : 0)))
        throw new KernelError('refused', '生成账单与上限不符，已停止，请核对任务')
      const now = session.bus.document
      const node = now.nodes[made.node]
      const image = readImage(node)
      if (
        !node ||
        !image ||
        image.shotId ||
        shownResult(image)?.asset !== made.source.asset ||
        requestOf(journal, task)?.node !== made.node
      )
        throw staleBatch()
      const params = { shotId: shot.id, shotSince: Math.max(Date.now(), latestSince(now.nodes) + 1) }
      const linked = { ...now, nodes: { ...now.nodes, [node.id]: { ...node, params: { ...node.params, ...params } } } }
      if (shotShows(linked, shot.id)?.card !== node.id) throw staleBatch()
      for (const version of episode.cuts) {
        checkCreation(episode, followCut(doc, episode, version, offering), followCut(linked, episode, version, offering))
      }
      await commit(
        'node.setParams',
        { id: node.id, params },
        { after: batchStamp(linked), result: '画面已保存并关联到分镜。', spent: made.spent, node: node.id },
      )
    } else if (step.kind === 'assemble') {
      const next = assembly(doc, film, episode, cut, offering, journal)
      await store(next.film, next.result)
    } else {
      const processStep = async (at: FilmWork, heard = (process: FilmRuntime['process']) => process) =>
        service.inFolder('batch-', async (dir) => {
          check()
          let tools: Promise<FilmRuntime> | undefined
          const runtime = () => (tools ??= service.runtime(at.signal, false).then((found) => ({ ...found, process: heard(found.process) })))
          const input = productionInput(
            parts,
            session,
            account,
            episode,
            cut,
            { ...at, dir, runtime, room: service.room },
            !ctx.remote && !parts.gateway,
          )
          if (step.kind === 'export') {
            const output = {
              documentId: session.documentId,
              episodeId: episode.id,
              cut: stored,
              format: 'mp4',
              captions: 'embedded',
              mark: journal.mark,
            } as const
            const tools = await runtime()
            const checked = await preflightCut(cut, input.resolve, { ...output, runtime: tools })
            if (checked.errors.length) throw new KernelError('refused', `导出预检失败：${checked.errors[0]!.message}`)
            check()
            const record = await renderFilmRecord(session, cut, output, randomUUID(), dir, tools, service.room, at)
            const next = replaceEpisode(film, { ...episode, exports: [record, ...episode.exports] })
            const result = `已保存 MP4 · ${record.frames} 帧，验片 ${record.warnings?.length ?? 0} 条提醒。`
            return { film: next, result, record, captions: output.captions }
          }
          const ids = step.kind === 'repair' ? repairIds(episode, cut) : []
          if (step.kind === 'repair' && !ids.length) return { film, result: '没有待处理的审片问题。' }
          const result =
            step.kind === 'audit'
              ? await auditProgram(input)
              : await repairLoop(input, { type: 'repairLoop', ids: ids.slice(0, 24), rounds: plan.spec.rounds })
          const next = applyProduction(film, episode, cut, result, doc, offering, randomUUID, Date.now())
          const summary =
            step.kind === 'audit'
              ? `发现 ${result.findings?.length ?? 0} 条意见。`
              : `已复核并改善 ${result.resolved?.length ?? 0} 项，保留 ${ids.length - (result.resolved?.length ?? 0)} 项。`
          const scores =
            result.scores?.map(({ name, before, after, accepted }) => `${name} ${before} → ${after}（${accepted ? '保留' : '回退'}）`) ?? []
          return { film: next, result: [summary, ...scores, ...result.notices].join(' ').slice(0, 1200) }
        })
      const at = { signal: work.signal, progress }
      const ms = (filmLength(playedCut(cut)) * 1000) / cut.fps
      const next = await (parts.gateway ? watched(at, ms, service.room, processStep) : processStep(at))
      await store(next.film, next.result)
      if (next.record) {
        const { record, captions } = next
        const filmProof = rememberFilmExport(session, episode.id, cut, captions, record)
        const origin = agent && callUnderWay.getStore()
        const call = origin && session.activity?.get(origin.id)
        if (call) {
          const entry = backgroundEntry(record.id, record.created, `已导出成片「${record.name}」· MP4`, call)
          session.activity?.add({ ...entry, outcome: 'done', filmProof })
        }
        agent?.inspection?.(exportCheck(episode.id, record))
      }
    }
    await save()
    progress(1)
  }
}
