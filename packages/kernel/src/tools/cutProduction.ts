import { randomBytes, randomUUID } from 'node:crypto'
import { equal } from '@picreation/core'
import { z } from 'zod'
import type { AgentService } from '../agentService'
import { accountOf, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { productionRoutes } from '../routes/production'
import { showsSince } from '../filmWatch'
import { checkCreation } from '../shared/applyCreation'
import { applyProduction } from '../shared/applyProduction'
import type { AskDetail } from '../shared/ask'
import { creationMedia, privateText, refOf } from '../shared/creationMedia'
import { directionCalls, directionRefs, directionScript, maxDirectionCalls, type DirectionResult } from '../shared/directionEvidence'
import { replaceEpisode } from '../shared/film'
import { syncDialogue } from '../shared/filmDependencies'
import { followCut } from '../shared/followCut'
import { money } from '../shared/image'
import {
  productionAtomic,
  productionLabel,
  productionNeedsRun,
  productionSchemas,
  productionSchema,
  type ProductionOp,
  type ProductionResult,
} from '../shared/production'
import { itemId, rangeSchema } from '../shared/productionFields'
import { because } from '../shared/reason'
import { repairLoopSchema } from '../shared/repairLoop'
import { KernelError } from '../shared/rpc'
import { linesOf } from '../shared/shotLength'
import { factsOnNewTakes, goOn, newTakes, replacesNote, resultOnNewTakes, updatedNote } from '../shared/takes'
import { filmLength, playedCut, type Cut } from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutRange, cutTarget, editReason, isCutOf, isCutTarget, reportPage, saveFilm } from './cut'
import { cutApproval, cutOwner, withStop } from './cutDelivery'
import type { ToolContext, ToolRegistry } from './registry'

type Active = ReturnType<typeof activeCutFor>
const identity = ({ episode, cut, rev, documentId }: Active) => ({ documentId, rev, episodeId: episode.id, cutId: cut.id })
type Target = ReturnType<typeof identity>
type Report = { target: Target; text: string }
type Preview = { target: Target; before: Active; operation: ProductionOp; result: ProductionResult; id: string; reason?: string }
const expired = (paid?: boolean) => new KernelError('conflict', `预览或证据已失效，${goOn(paid, '请重新查看当前剪辑')}`)

/** The page approves the actual computed plan, not a summary supplied by the model. */
async function confirm(parts: KernelParts, ctx: ToolContext, title: string, details: AskDetail[], accept: string, run?: 'local' | 'paid') {
  const by = cutOwner(ctx)
  const answer = await parts.asks.ask(
    {
      title,
      details,
      accept,
      decline: '取消',
      danger: run === 'paid',
      origin: { kind: 'agent', label: '小派 · 剪辑' },
      account: accountOf(by.principal),
      ...cutApproval(ctx, !!run),
      ...(ctx.client !== undefined && { client: ctx.client }),
    },
    ctx.signal,
  )
  if (answer.action !== 'accept') throw new KernelError('refused', '未确认，未执行')
}

export function registerCutProduction(
  registry: ToolRegistry,
  parts: KernelParts,
  production: ReturnType<typeof productionRoutes>,
  agent: AgentService,
) {
  const options = { views: parts.views, catalog: (account: string) => parts.backends.info(account), now: Date.now }
  const reports = new WeakMap<ToolContext['handles'], Report>()
  const previews = new WeakMap<ToolContext['handles'], Preview>()
  const observations = new WeakMap<ToolContext['handles'], { target: Target; cut: Active['cut']; evidence: DirectionResult['evidence'] }>()
  function active(ctx: ToolContext, target: Target) {
    const now = answered(ctx, target)
    checkCutTarget(now, target)
    return now
  }
  /** The cut that something made of `target` is laid on. */
  function answered(ctx: ToolContext, target: Target, paid?: boolean) {
    cutOwner(ctx)
    if (parts.current() !== ctx.session) throw expired()
    const now = activeCutFor(ctx, options)
    if (!isCutOf(now, target)) throw expired(paid)
    return now
  }
  function page(ctx: ToolContext, report: Report, offset = 0) {
    const result = reportPage(report, offset)
    if (result.more) reports.set(ctx.handles, report)
    else reports.delete(ctx.handles)
    return { text: result.text }
  }
  function report(ctx: ToolContext, target: Target, body: object) {
    return page(ctx, {
      target,
      text: JSON.stringify({ ...target, ...body }, (_key, value: unknown) =>
        typeof value === 'string' && privateText.test(value) ? '（仅在项目中显示）' : value,
      ),
    })
  }
  function show(ctx: ToolContext, at: Active, label: string, point?: ProductionResult['points'][number], reason?: string) {
    ctx.progress(`剪辑 · ${label}`, {
      episodeId: at.episode.id,
      cutId: at.cut.id,
      rev: at.rev,
      frame: point?.frame ?? at.selection?.frame ?? 0,
      ...(point?.item && { clip: point.item }),
      ...(reason && !privateText.test(reason) && { reason }),
    })
  }
  const basisOf = ({ document: doc, film, episode, cut, offering }: Active) => ({ doc, film, episode, cut, offering })
  /**
   * What `operation` made of the cut as it was `before`, on the pictures it plays by `now`, and which of those it did not see.
   * `replaces` says where it would put a file in the place of a new one, for the person to agree to.
   */
  function onNow(before: Active, now: Active, operation: object, result: ProductionResult, seen = before.cut) {
    if (!newTakes(before.cut, now.cut)) throw expired(result.basedOn !== undefined)
    const note = updatedNote(seen, now.cut, before.episode, operation)
    try {
      const laid = resultOnNewTakes(basisOf(before), basisOf(now), result, operation)
      const replaces = laid.cut ? replacesNote(before.cut, now.cut, laid.cut, before.episode) : ''
      const notes = [...(replaces && [replaces]), ...(note && [`${note}，请核对`])]
      return { result: notes.length ? { ...laid, notices: [...new Set([...notes, ...laid.notices])] } : laid, replaces }
    } catch (error) {
      throw error instanceof Error ? because('无法应用结果', error, 'conflict') : error
    }
  }
  async function finish(
    ctx: ToolContext,
    before: Active,
    operation: ProductionOp,
    made: ReturnType<typeof onNow>,
    apply: boolean,
    reason?: string,
  ): Promise<{ text: string }> {
    const { result } = made
    const by = cutOwner(ctx)
    const { cut, document, film, offering, episode } = before
    const { points, notices, findings, resolved, scores, comparisons, versions, materials, delivery, otherCuts } = result
    if (operation.type === 'auditProgram') {
      const first = findings?.[0]
      ctx.inspection?.({
        scope: JSON.stringify(['program', episode.id, cut.id]),
        ...(first && { issue: `整片审查有待核对项：第 ${first.frame + 1} 帧，${first.text}` }),
      })
    }
    const target = identity(before)
    const label = productionLabel[operation.type]
    const next = applyProduction(film, episode, cut, result, document, offering, randomUUID, Date.now())
    const changed = !equal(film, next)
    if (apply && changed) {
      const approve =
        operation.type === 'templates' ||
        (operation.type === 'chapters' && operation.action === 'trim') ||
        (operation.type === 'director' && ['remember', 'forget', 'inherit'].includes(operation.action)) ||
        (operation.type === 'rework' && operation.action === 'replace')
      if (approve || made.replaces) {
        const details: AskDetail[] =
          otherCuts?.map(({ episodeId, cut: item }) => ({
            type: 'fact',
            label: film.episodes.find((e) => e.id === episodeId)!.name,
            value: item.name,
          })) ?? []
        if (operation.type === 'director')
          details.push({
            type: 'diff',
            before: cut.memory?.map((m) => `${m.key}：${m.value}`).join('\\n') ?? '',
            after: result.cut?.memory?.map((m) => `${m.key}：${m.value}`).join('\\n') ?? '',
          })
        for (const text of notices) details.push({ type: 'text', text })
        for (const point of points) details.push({ type: 'fact', label: `第 ${point.frame + 1} 帧`, value: point.label })
        await confirm(parts, ctx, `应用「${cut.name}」的${label}？`, details, '确认修改')
        // Another picture that came during the question was not part of it.
        const now = answered(ctx, target, result.basedOn !== undefined)
        const late = onNow(before, now, operation, result)
        if (late.replaces) return finish(ctx, now, operation, late, apply, reason)
      }
      target.rev = await saveFilm(ctx, options, before, next, label, reason ?? notices[0], {
        coupled: productionAtomic(result, operation),
        approved: approve,
        derived: result.derived,
        paid: result.basedOn !== undefined,
      })
    }
    if (delivery?.download) parts.emit('handoff', { account: accountOf(by.principal), name: delivery.name, download: delivery.download })
    const preview = changed && !apply ? randomUUID() : undefined
    if (preview) previews.set(ctx.handles, { id: preview, target, before, operation, result, ...(reason && { reason }) })
    else previews.delete(ctx.handles)
    show(ctx, { ...before, rev: target.rev }, label, points[0], reason)
    const links = result.dependencies
    const rework = links && {
      targets: links.targets.map(({ kind, id, card, status, item, frame, ref, cutId, shot }) => {
        const node = kind === 'card' ? id : card
        const picture = node && document.nodes[node] ? ctx.handles.of('p', node) : undefined
        return { kind, status, shot, item, frame, ref, cutId, picture, ...(kind === 'review' && { id }) }
      }),
      cues: links.cues.map(({ id, start, frames }) => ({ id, start, frames })),
      captions: links.captions.map(({ id, frame, frames, reason }) => ({ id, frame, frames, reason })),
      replacements: links.replacements.map(({ id, frame, options }) => ({ id, frame, refs: options.map((o) => o.ref) })),
    }
    return report(ctx, target, {
      rework,
      changed: target.rev !== before.rev,
      preview,
      // Per-target labels are for local display. They may include excerpts from other versions or the script.
      notices: links ? notices.slice(0, 1) : notices,
      points: links ? undefined : points,
      findings,
      resolved,
      scores,
      comparisons: comparisons?.map((c) => ({ frame: c.frame, before: refOf(c.before.asset), after: refOf(c.after.asset) })),
      frames: filmLength(playedCut(result.cut ?? cut)),
      versions: versions?.map((v) => ({ id: v.id, name: v.name, frames: filmLength(playedCut(v)) })),
      affected: otherCuts?.map(({ episodeId, cut: item }) => ({ episodeId, cutId: item.id })),
      newShots: result.story?.shots.slice(episode.story.shots.length).map((shot) => shot.id),
      materials: materials?.map((m) => refOf(m.asset)),
      ...(delivery && { readyForSave: true, expiresInMinutes: 10 }),
    })
  }
  async function perform(ctx: ToolContext, before: Active, operation: ProductionOp, apply: boolean, reason?: string, seen?: Cut) {
    const by = cutOwner(ctx)
    if (productionNeedsRun(operation)) requireScope(by.principal, 'run')
    const target = identity(before)
    const request = { documentId: target.documentId, episodeId: target.episodeId, cut: before.stored, rev: target.rev, operation }
    const label = productionLabel[operation.type]
    if (operation.type === 'rework' && 'card' in operation.root) {
      const card = ctx.handles.id('p', operation.root.card, 'root.card')
      request.operation = { ...operation, root: { ...operation.root, card } }
      ctx.cardProgress?.('画布 · 核对素材依赖', card, '定位这张卡片在成片中的使用位置')
    } else if (operation.type === 'rework' && ('shot' in operation.root || 'passage' in operation.root)) {
      const shot = 'shot' in operation.root ? operation.root.shot : undefined
      ctx.progress(shot ? '分镜 · 核对关联片段' : '剧本 · 核对原文范围', {
        episodeId: target.episodeId,
        cutId: target.cutId,
        rev: target.rev,
        frame: 0,
        workspace: shot ? 'board' : 'script',
        ...(shot && { shot }),
        reason: '区分可同步的内容和需要复核的改动',
      })
    } else show(ctx, before, label, undefined, reason)
    let approval: string | undefined
    if (operation.type === 'repairLoop') {
      const plan = await production.productionPlan(request, by)
      await confirm(
        parts,
        ctx,
        `按计划修复「${before.cut.name}」并应用通过复查的修改？`,
        [...plan.steps, ...plan.warnings].map((text) => ({ type: 'text', text })),
        '确认并执行修复',
        operation.generate ? 'paid' : 'local',
      )
      approval = plan.approval
    } else if (operation.type === 'frameFiles' && operation.action === 'export') {
      const { range, format, split } = operation
      await confirm(
        parts,
        ctx,
        `打包「${before.cut.name}」供你保存？`,
        [
          {
            type: 'fact',
            label: '内容',
            value: `${format === 'alpha' ? '透明 MOV' : format.toUpperCase()} · ${range ? `第 ${range.start + 1}–${range.end} 帧` : '全片'}${split ? ' · 分段' : ''}`,
          },
          { type: 'text', text: '只准备下载，不对外发送。' },
        ],
        '打包',
      )
    } else if (operation.type === 'lipSync') {
      await confirm(
        parts,
        ctx,
        '对授权画面执行本地口型同步？',
        [
          { type: 'fact', label: '画面', value: before.cut.clips.find((c) => c.id === operation.id)?.name ?? operation.id },
          { type: 'text', text: '请确认有权调整出镜者的口型并配用所选对白。' },
        ],
        '确认授权并同步',
        'local',
      )
    }
    const asked = answered(ctx, target)
    const takes = newTakes(before.cut, asked.cut)
    // Its lips were cleared to be moved; those in another picture were not.
    if (!takes || (operation.type === 'lipSync' && takes.has(operation.id))) throw expired()
    const id = randomUUID()
    const result = await withStop(ctx, by, id, production.run({ ...request, ...(approval && { approval }) }, id, by, ctx))
    const now = answered(ctx, target, result.basedOn !== undefined)
    return finish(ctx, now, operation, onNow(asked, now, operation, result, seen), apply, reason)
  }

  const spokenLine = z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .regex(/^[^\r\n]+$/u)
  registry.register({
    name: 'revise_story_line',
    does: ['film.save'],
    title: '局部修改台词',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'edit',
    description:
      'Revise one exact, unique script dialogue line in the specified anchored shot. Include the same speaker in before and after. Shows the person the exact text and impact before synchronizing only verified links. Never regenerates speech. Reread the affected shot and inspect rework afterward.',
    input: z.strictObject({ ...cutTarget, shotId: itemId, before: spokenLine, after: spokenLine }),
    async run(args, ctx) {
      const before = active(ctx, args)
      const { episode, cut, document, film, offering } = before
      const { story } = episode
      const shot = story.shots.find((s) => s.id === args.shotId)
      const { anchor, source } = shot ?? {}
      if (!shot || !anchor || !source || story.script.slice(anchor.start, anchor.end) !== source)
        throw new KernelError('conflict', '对应的分镜原文已更改或没有明确关联，请先核对剧本')
      const [line] = linesOf(args.before)
      if (!line || line.speaker !== linesOf(args.after)[0]?.speaker || args.before === args.after)
        throw new KernelError('invalid', '请提供带同一说话人的原台词和新台词')
      const rows = source.split('\n')
      const matches = rows.filter((row) => row.trim() === args.before)
      if (matches.length !== 1) throw new KernelError('conflict', '请先定位唯一的原台词')
      const row = matches[0]!
      const start = anchor.start + rows.slice(0, rows.indexOf(row)).reduce((n, value) => n + value.length + 1, 0) + row.indexOf(args.before)
      const script = story.script.slice(0, start) + args.after + story.script.slice(start + args.before.length)
      const next = syncDialogue(document, film, replaceEpisode(film, { ...episode, story: { ...story, script } }), offering)
      const updated = next.episodes.find((e) => e.id === episode.id)!
      const changed = updated.story.shots.filter((s, i) => s.sound !== story.shots[i]?.sound)
      if (changed.length !== 1 || changed[0]!.id !== shot.id) throw new KernelError('conflict', '无法唯一关联原文和分镜对白，已保留原稿')
      const focus = playedCut(cut).clips.find((c) => c.shotId === shot.id)
      const place = { episodeId: episode.id, cutId: cut.id, shot: shot.id, frame: focus?.start ?? 0, ...(focus && { clip: focus.id }) }
      ctx.progress('剧本 · 核对原台词', { ...place, rev: before.rev, workspace: 'script', reason: '只同步本句的明确关联，不重做整集' })
      const details: AskDetail[] = [{ type: 'diff', before: args.before, after: args.after }]
      let synced = 0
      for (const [i, version] of updated.cuts.entries()) {
        const old = episode.cuts[i]!
        const original = followCut(document, episode, old, offering)
        const projected = followCut(document, updated, version, offering)
        if (equal(original, projected)) continue
        try {
          checkCreation(episode, original, projected)
        } catch (error) {
          if (error instanceof Error && error.constructor === Error) throw because(`无法同步「${version.name}」的台词`, error, 'forbidden')
          throw error
        }
        const words = version.captions.filter((caption, index) => caption.text !== old.captions[index]?.text).length
        const delta = filmLength(playedCut(projected)) - filmLength(playedCut(original))
        if (words || delta)
          details.push({
            type: 'fact',
            label: version.name,
            value: `同步 ${words} 条字幕${delta ? ` · 时长 ${delta > 0 ? '+' : ''}${delta} 帧` : ''}`,
          })
        synced += words
      }
      details.push({ type: 'text', text: '同步剧本和对应分镜。手改、锁定或关联不明的字幕不覆盖。保留原录音和历史成片，不提交生成。' })
      await confirm(parts, ctx, `修改「${episode.name}」的这句台词？`, details, '修改并同步')
      active(ctx, args)
      const rev = await saveFilm(ctx, options, before, next, '同步台词', '只改动这句台词及已核实的关联字幕', {
        coupled: '原文、分镜和关联字幕需一起修改。',
        approved: true,
      })
      await ctx.session.written(rev)
      ctx.progress('分镜 · 已同步台词', { ...place, rev, workspace: 'board', reason: `同步 ${synced} 条字幕，原录音待核对` })
      return report(
        ctx,
        { ...identity(before), rev },
        {
          shot: shot.id,
          synced,
          generated: false,
          next: 'Inspect rework with this shot. Do not replace existing recordings or submit generation without approval.',
        },
      )
    },
  })

  // Keep the large operation schemas out of unrelated turns. Validate each request against exactly the schema it can inspect.
  registry.register({
    name: 'production_options',
    does: [],
    title: '查看制作参数',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'read',
    description:
      'Read the JSON schema for one produce_cut operation. Request this before using an unfamiliar type. For long results use read_production with nextOffset.',
    input: z.strictObject({ type: z.object(productionSchemas).keyof() }),
    async run({ type }, ctx) {
      cutOwner(ctx)
      const at = activeCutFor(ctx, options)
      const schema = z.toJSONSchema(productionSchemas[type], {
        io: 'input',
        override: ({ jsonSchema }) => {
          if (jsonSchema.properties) delete jsonSchema.properties.evidence
        },
      })
      const target = identity(at)
      return page(ctx, { target, text: JSON.stringify({ ...target, schema }) })
    },
  })
  registry.register({
    name: 'read_production',
    does: [],
    title: '查看后续制作报告',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'read',
    description:
      'Read the next chunk of the latest production report without resubmitting work. Use the returned target and nextOffset as offset.',
    input: z.strictObject({ ...cutTarget, offset: z.int().positive() }),
    async run(args, ctx) {
      const before = active(ctx, args)
      const previous = reports.get(ctx.handles)
      if (!previous || !isCutTarget(before, previous.target)) throw expired()
      return page(ctx, previous, args.offset)
    },
  })
  registry.register({
    name: 'produce_cut',
    does: ['film.save'],
    title: '制作剪辑',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'edit',
    description: `Use a production_options operation (${Object.keys(productionSchemas)
      .filter((key) => key !== 'repairLoop')
      .join(
        ', ',
      )}). Preview or apply:true for one undoable edit. Use apply_cut_production with the returned preview to avoid rerunning. frameFiles export asks before packaging. For repairLoop use repair_cut.`,
    input: z.strictObject({
      ...cutTarget,
      operation: z.record(z.string(), z.unknown()),
      reason: editReason,
      apply: z.boolean().default(false),
      useEvidence: z
        .boolean()
        .optional()
        .describe('Reuse the latest review_direction facts for this target. Do not supply evidence yourself.'),
    }),
    async run(args, ctx) {
      const before = active(ctx, args)
      if ('evidence' in args.operation) throw new KernelError('invalid', '请用「小派看画面」已授权的结果，不要手写审片证据')
      let operation = args.operation
      let seen: Cut | undefined
      if (args.useEvidence) {
        const facts = observations.get(ctx.handles)
        if (!facts || !isCutOf(before, facts.target) || !newTakes(facts.cut, before.cut)) throw expired()
        operation = { ...operation, evidence: factsOnNewTakes(facts.cut, before.cut, facts.evidence) }
        seen = facts.cut
      }
      const parsed = productionSchema.safeParse(operation)
      if (!parsed.success)
        throw new KernelError('invalid', `请按 production_options 提供参数：${z.prettifyError(parsed.error).slice(0, 1200)}`)
      if (parsed.data.type === 'repairLoop') throw new KernelError('invalid', '请使用 repair_cut 确认修复计划')
      if (parsed.data.type === 'rework' && parsed.data.action === 'replace') {
        const picked = new Set(parsed.data.picks.map(({ id }) => id))
        // Its versions were chosen before these pictures came.
        if (before.cut.clips.some((c) => picked.has(c.id) && c.follows && c.shotId && !showsSince(before.bus, args.rev, c.shotId)))
          throw expired()
      }
      return perform(ctx, before, parsed.data, args.apply, args.reason, seen)
    },
  })
  registry.register({
    name: 'apply_cut_production',
    does: ['film.save'],
    title: '应用剪辑预览',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'edit',
    description: 'Apply the exact latest produce_cut preview once on its original target. No re-render or new model request.',
    input: z.strictObject({ ...cutTarget, preview: z.string().uuid() }),
    async run(args, ctx) {
      const before = answered(ctx, args)
      const value = previews.get(ctx.handles)
      if (!value || value.id !== args.preview || !isCutOf(before, value.target)) throw expired()
      if (productionNeedsRun(value.operation)) requireScope(cutOwner(ctx).principal, 'run')
      return finish(ctx, before, value.operation, onNow(value.before, before, value.operation, value.result), true, value.reason)
    },
  })
  registry.register({
    name: 'repair_cut',
    does: [],
    title: '按计划修复并复查',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'run',
    description:
      'Ask about the complete plan for selected open review IDs, run bounded repairs and commit only verified improvements. Do not request generation without user intent and a total cap. Never repeat an uncertain submission.',
    input: z.strictObject({ ...cutTarget, operation: repairLoopSchema }),
    async run(args, ctx) {
      return perform(ctx, active(ctx, args), args.operation, true)
    },
  })
  registry.register({
    name: 'review_direction',
    does: [],
    title: '小派看画面',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'run',
    description:
      'Ask permission before sending thumbnails, optional spoken/script words and selected project references to the chosen vision model. Get timecoded direction, action, continuity and performance evidence. apply:true also saves review markers. Use produce_cut with useEvidence:true on this target.',
    input: z.strictObject({
      ...cutTarget,
      range: rangeSchema,
      refs: directionRefs.optional(),
      script: z.boolean().default(false),
      apply: z.boolean().default(false),
    }),
    async run(args, ctx) {
      const by = cutOwner(ctx)
      const account = accountOf(by.principal)
      const before = active(ctx, args)
      const { cut, episode, stored, document, offering, film } = before
      const range = cutRange(cut, { range: args.range })
      const refs = args.refs ?? []
      const maxCalls = directionCalls(cut, range, refs)
      if (maxCalls < 1 || maxCalls > maxDirectionCalls) throw new KernelError('invalid', '请缩小范围，单次审片最多 32 次模型请求')
      const { providers } = await agent.state(account)
      const prefs = parts.preferences(account).agent
      const provider = providers.find((p) => p.loggedIn !== null && (prefs.provider === null || p.id === prefs.provider))
      const model = prefs.provider && prefs.model ? prefs.model : provider?.latest
      if (!provider || !model) throw new KernelError('unavailable', '请先登录支持图片的 Agent 模型')
      const cap = prefs.turnCap
      const details: AskDetail[] = [
        { type: 'fact', label: '发送至', value: `${provider.name} · ${model}` },
        {
          type: 'fact',
          label: cut.name,
          value: `第 ${range.start + 1}–${range.end} 帧，按剪点、运镜和对白等事件选取，每个主镜头最多 3 张缩略图，含可见叠加画面。不会发送音频或原文件。`,
        },
        {
          type: 'fact',
          label: `最多 ${maxCalls} 次请求`,
          value: provider.billing === 'plan' ? '订阅内使用' : `累计达到 ${money(cap)} 后停止，最后一次请求可能超出上限。`,
        },
      ]
      if (refs.length) {
        const media = creationMedia(document, film, offering)
        for (const ref of refs) {
          const match = media.find((m) => m.ref === ref)
          if (!match) throw new KernelError('invalid', '请选择本项目素材')
          details.push({ type: 'fact', label: '完整素材取样，最多 3 张', value: match.source.name })
        }
      }
      const script = args.script ? directionScript(cut, episode, range).flatMap((row) => row.words) : []
      details.push({ type: 'text', text: script.length ? `随附文字：\n${script.join('\n')}` : '不附带剧本、对白或字幕文字。' })
      if (args.apply) details.push({ type: 'text', text: '审片结果将写入本版的审片问题。' })
      await confirm(parts, ctx, '允许小派看画面时发送这些内容？', details, '确认发送', 'paid')
      if (!equal(active(ctx, args).cut, cut)) throw expired()
      show(ctx, before, '小派看画面', { frame: range.start, label: '小派看画面' })
      const id = randomBytes(16).toString('hex')
      const stop = () => agent.abortOnce('看画面', id, by)
      ctx.signal.throwIfAborted()
      ctx.signal.addEventListener('abort', stop, { once: true })
      try {
        const result = await agent.direction(
          {
            documentId: args.documentId,
            episodeId: episode.id,
            cut: stored,
            rev: args.rev,
            id,
            provider: provider.id,
            model,
            billing: provider.billing,
            cap,
            maxCalls,
            refs,
            script: args.script,
            range,
            confirmed: true,
          },
          by,
        )
        const now = answered(ctx, args)
        const { result: laid } = onNow(before, now, { range }, result)
        const { notices, points, findings } = laid
        const target = identity(now)
        if (args.apply)
          target.rev = await saveFilm(
            ctx,
            options,
            now,
            applyProduction(now.film, now.episode, now.cut, laid, now.document, now.offering, randomUUID, Date.now()),
          )
        observations.set(ctx.handles, { target, cut, evidence: result.evidence })
        return report(ctx, target, { notices, points, findings, observations: result.evidence.length, changed: target.rev !== now.rev })
      } finally {
        ctx.signal.removeEventListener('abort', stop)
      }
    },
  })
}
