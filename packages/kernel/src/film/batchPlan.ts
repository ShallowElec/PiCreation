/** Plan without creating a card, sending a prompt or changing the project. */
import { createHash, randomUUID } from 'node:crypto'
import type { ProjectDocument } from '@picreation/core'
import type { KernelParts } from '../parts'
import { resolveAsset } from '../routes/film'
import type { Session } from '../session'
import { checkCreation } from '../shared/applyCreation'
import { readFilm, replaceEpisode, type Episode, type Film } from '../shared/film'
import { boardOf, followCut, takeShots } from '../shared/followCut'
import { sumCosts, type Offering } from '../shared/image'
import { inWords } from '../shared/reason'
import { repairSchedule } from '../shared/repairLoop'
import { KernelError, type CallContext } from '../shared/rpc'
import { withNamesFound } from '../shared/shotNames'
import { readShots } from '../shared/shotTable'
import type { BatchDisclosure, BatchPlan, BatchSpec, BatchStep } from '../shared/studioBatch'
import { filmLength, playedCut, type Cut } from '../shared/timeline'
import { accountOf } from '../auth'
import { batchStamp, requestOf, staleBatch, type BatchJournal, type BatchTask } from './batchJournal'
import { VIDEO_ENCODERS } from './encoders'
import { preflightCut } from './render'
import { batchDisclosure, batchEstimate } from './studioGeneration'

export function batchTarget(film: Film, id: string, cutId?: string) {
  const episode = film.episodes.find((e) => e.id === id)
  const stored = episode?.cuts.find((cut) => cut.id === (cutId ?? episode.activeCut))
  if (!episode || !stored) throw new KernelError('not-found', '找不到所选剧集或剪辑版本，请重新选择')
  return { episode: { ...episode, activeCut: stored.id }, stored }
}

/** Derive stable shot ids without storing the script in the private journal. The editor uses the same parser. */
export function boarded(film: Film, episode: Episode, batch: string) {
  if (episode.story.shots.length) throw staleBatch()
  const { script } = episode.story
  const { shots, leftOut } = readShots(script)
  const prefix = `${batch}-${film.episodes.findIndex((e) => e.id === episode.id)}-`
  let at = 0
  const story = {
    ...episode.story,
    shots: shots.map((shot, i) => {
      const start = shot.source ? script.indexOf(shot.source, at) : -1
      if (start >= 0) at = start + shot.source.length
      return { ...shot, id: prefix + i, imageIds: [], ...(start >= 0 && { anchor: { start, end: at } }) }
    }),
  }
  const next = withNamesFound(film, replaceEpisode(film, { ...episode, story }))
  return { episode: batchTarget(next, episode.id, episode.activeCut).episode, leftOut }
}

export function assembled(doc: ProjectDocument, episode: Episode, cut: Cut, offering: Offering) {
  const missing = boardOf(episode, cut).lacking
  const next = missing.length
    ? takeShots(
        doc,
        episode,
        cut,
        offering,
        missing.map((s) => s.id),
      )
    : cut
  checkCreation(episode, cut, next)
  return next
}

export function repairIds(episode: Episode, cut: Cut) {
  return episode.reviews
    .filter((r) => r.cutId === cut.id && r.status === 'open' && r.finding && !r.finding.ignored)
    .sort((a, b) => a.time - b.time || a.finding!.code.localeCompare(b.finding!.code))
    .map((r) => r.id)
}

export const disclosureHash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Reconstruct the requests from the approved snapshot; the private journal never contains their words. */
export async function discloseBatch(parts: KernelParts, session: Session, ctx: CallContext, journal: BatchJournal) {
  const { plan, tasks } = journal
  const { film } = readFilm(session.bus.document.nodes)
  const rows: BatchDisclosure[] = []
  let episode: Episode | undefined
  for (const [i, step] of plan.steps.entries()) {
    if (step.kind !== 'generate' || step.state === 'done') continue
    const task = tasks[i]!
    if (episode?.id !== step.episodeId) {
      episode = batchTarget(film, step.episodeId, task.cutId).episode
      if (!episode.story.shots.length) episode = boarded(film, episode, plan.id).episode
    }
    const shot = episode.story.shots.find((shot) => shot.id === task.shot)
    if (!shot || !task.fingerprint) throw staleBatch()
    const prior = requestOf(journal, task)
    const text =
      prior && journal.intent?.node === prior.node && batchStamp(session.bus.document) === journal.intent.after
        ? '画面已写入，仅核对保存状态，不再生成。'
        : await batchDisclosure(parts, session, ctx, episode, shot, plan.spec.generator, prior, task.fingerprint)
    rows.push({ step: i, text })
  }
  return rows
}

export async function planBatch(
  parts: KernelParts,
  session: Session,
  ctx: CallContext,
  spec: BatchSpec,
  outstanding: BatchJournal['outstanding'],
): Promise<BatchJournal> {
  const account = accountOf(ctx.principal)
  const offering = parts.backends.info(account)
  const { document: doc, rev } = session.bus
  const { film, unreadable } = readFilm(doc.nodes)
  const plan: BatchPlan = {
    id: randomUUID(),
    rev,
    confirmation: randomUUID(),
    spec,
    state: 'planned',
    steps: [],
    warnings: [],
    blockers: [],
    cost: [],
    spent: [],
  }
  const tasks: BatchTask[] = []
  const mark = parts.preferences(account).aiMark
  const check = () => {
    if (parts.current() !== session || session.bus.rev !== rev || session.bus.document !== doc) throw staleBatch()
  }
  if (unreadable.length) plan.blockers.push('影片中存在无法读取的记录，先修复记录再批制。')
  let requests = 0
  let media = false
  for (const [index, id] of spec.episodeIds.entries()) {
    check()
    const target = batchTarget(film, id, spec.cutIds?.[index])
    let { episode } = target
    const { stored } = target
    const prefix = `${episode.name} · ${stored.name}：`
    const add = (kind: BatchStep['kind'], description: string, data: Omit<BatchTask, 'cutId'> = {}, cost: BatchStep['cost'] = []) => {
      plan.steps.push({ kind, description, episodeId: id, episode: episode.name, cut: stored.name, cost, state: 'pending' })
      tasks.push({ cutId: stored.id, ...data })
    }
    if (spec.assemble && !episode.story.shots.length && episode.story.script.trim()) {
      try {
        const board = boarded(film, episode, plan.id)
        episode = board.episode
        add('board', `按剧本原文拆成 ${episode.story.shots.length} 个可编辑分镜，保留剧本。`)
        if (board.leftOut.length) plan.warnings.push(`${prefix}分镜表有 ${board.leftOut.length} 列不导入，原文不变。`)
      } catch (error) {
        plan.blockers.push(prefix + (error instanceof Error ? error.message : '剧本无法拆分'))
      }
    }
    let cut = followCut(doc, episode, stored, offering)
    if (spec.assemble) {
      try {
        cut = assembled(doc, episode, cut, offering)
      } catch (error) {
        plan.blockers.push(prefix + (error instanceof Error ? error.message : '无法组接分镜'))
      }
    }
    const playing = playedCut(cut)
    const missing = playing.clips.filter((c) => !c.source)
    const needed = new Set(missing.flatMap((c) => (c.shotId && c.follows && !c.protected && !c.template ? [c.shotId] : [])))
    const shots = episode.story.shots.filter((shot) => needed.has(shot.id))
    if (!filmLength(playing)) plan.blockers.push(`${prefix}没有可审查的片段，请添加剧本、分镜或剪辑。`)
    if (spec.generate && shots.length) {
      requests += shots.length
      if (film.episodes.some((other) => other.id !== id && other.story.shots.some((shot) => needed.has(shot.id))))
        plan.blockers.push(`${prefix}镜头标识与其他剧集重复，无法安全关联画面。`)
      if (requests > 256) throw new KernelError('invalid', '一次批制最多生成 256 个缺失镜头，请减少剧集')
      for (const version of episode.cuts) {
        const follows = followCut(doc, episode, version, offering).clips.some(
          (clip) => clip.follows && clip.shotId && needed.has(clip.shotId),
        )
        if (follows && version.locked.includes('picture')) plan.blockers.push(`${prefix}关联剪辑「${version.name}」画面轨已锁定。`)
        else if (follows && version.id !== stored.id) plan.warnings.push(`${prefix}「${version.name}」也会跟随此次补齐的分镜画面。`)
      }
      for (const shot of shots) {
        const order = episode.story.shots.indexOf(shot) + 1
        const what = `第 ${order} 镜`
        try {
          check()
          const prior = outstanding.find((entry) => entry.shot === shot.id)?.request
          const quote = await batchEstimate(parts, session, ctx, episode, shot, spec.generator, prior)
          if (prior && prior.fingerprint !== quote.fingerprint)
            plan.blockers.push(`${prefix}${what}还有不同参数的任务，请先在任务列表核对。`)
          add(
            'generate',
            `${what} · ${prior ? '先核对原任务，不重复提交。' : ''}${quote.description}`,
            { shot: shot.id, fingerprint: quote.fingerprint },
            quote.cost,
          )
        } catch (error) {
          const reason = inWords(error) ?? '无法核实生成器或报价，请检查生成器设置后重试'
          add('generate', `${what} · ${reason}`, { shot: shot.id })
          plan.blockers.push(`${prefix}${what}：${reason}`)
        }
      }
    }
    if (spec.assemble) add('assemble', `按分镜组接并保存可编辑时间线，共 ${playing.clips.length} 段主画面，保留已有剪辑和关联。`)
    const possible = new Set(spec.generate ? shots.map((shot) => shot.id) : [])
    const unresolved = missing.filter((c) => !c.follows || c.template || !c.shotId || !possible.has(c.shotId))
    if (unresolved.length)
      (spec.export || spec.generate ? plan.blockers : plan.warnings).push(`${prefix}${unresolved.length} 段缺少画面，不会导出空镜头。`)
    media ||= !!possible.size || playing.clips.some((c) => c.source) || !!playing.sounds.length || !!playing.overlays?.length
    add('audit', '审查整版画面、声音、时间线与分镜，写入审片问题；缺失媒体只做结构检查。')
    if (spec.rounds) {
      const ids = repairIds(episode, cut).slice(0, 24)
      const existing = ids.length ? repairSchedule(episode, cut, { type: 'repairLoop', ids, rounds: spec.rounds }) : undefined
      // A clip name may be the full prompt. Store the actual frame/action bounds, not media names or script text.
      const actions = { grade: '调色', local: '调整字幕', mix: '混音', deflicker: '去闪烁', stabilize: '防抖', generate: '生成' }
      add(
        'repair',
        [
          `审查后选取时间最早的 24 条有效待修意见，每条最多 ${spec.rounds} 轮，每集限时 20 分钟。仅本机调整字幕、调色、混音、去闪烁和防抖；每轮复核，无改善或新增问题则回退，不另行生成。`,
          ...(existing?.tasks.map(
            ({ name, attempts, range }) =>
              `${name}：${actions[attempts[0]!]}，复核第 ${range.start + 1}–${range.end} 帧，最多 ${attempts.length} 轮。`,
          ) ?? []),
        ].join('\n'),
      )
      for (const warning of existing?.warnings ?? []) plan.warnings.push(prefix + warning)
    }
    if (spec.export) {
      const checked = await preflightCut(cut, resolveAsset(session), { format: 'mp4', captions: 'embedded' })
      for (const issue of checked.errors) if (issue.code !== 'empty-clip') plan.blockers.push(prefix + issue.message)
      add('export', `预检、导出原尺寸 MP4（内嵌字幕${mark ? '，按设置标注 AI 生成' : ''}），解码验片并保存至本集。`)
    }
  }
  if (spec.export || media) {
    try {
      const { encoders = [] } = await parts.ffmpeg(false)
      const available = (format: 'mp4' | 'webm') => VIDEO_ENCODERS[format].some(({ name }) => encoders.includes(name))
      if (!available('mp4') && (spec.export || !available('webm'))) plan.blockers.push('没有可用于所选审片或导出格式的编码器。')
    } catch (error) {
      plan.blockers.push(error instanceof KernelError ? error.message : '未检测到可用的 FFmpeg，无法完成实片检查。')
    }
  }
  check()
  plan.cost = sumCosts(plan.steps.flatMap((step) => step.cost))
  if (spec.cap && plan.cost.some(({ currency, amount }) => amount > (currency === spec.cap!.currency ? spec.cap!.amount : 0)))
    plan.blockers.push(`生成报价超出总上限 ${spec.cap.amount} ${spec.cap.currency}，或币种不符。`)
  if (requests) plan.warnings.push('仅提交列明的镜头、提示与所需参考。按顺序逐镜核价，已提交的任务即使取消也可能计费。')
  return { version: 1, plan, tasks, mark, base: batchStamp(doc), outstanding }
}
