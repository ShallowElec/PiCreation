/** Inventory and local preparation only. The run tools own approval, submission and recovery. */
import { equal } from '@picreation/core'
import { z } from 'zod'
import type { Job } from '../backend'
import { boarded, disclosureHash } from '../film/batchPlan'
import { newShotDraft, unresolved } from '../film/studioGeneration'
import type { KernelParts } from '../parts'
import { resolveAsset } from '../routes/film'
import type { BackendInfo } from '../shared/api'
import { applyCreation } from '../shared/applyCreation'
import { creationMedia, privateText, refOf, searchMedia } from '../shared/creationMedia'
import { editCut, finishEdit } from '../shared/editCut'
import { readFilm, replaceEpisode } from '../shared/film'
import { boardOf, followCut, takeShots } from '../shared/followCut'
import {
  canMake,
  cardRects,
  cardTitle,
  IMAGE,
  inputIssue,
  isSettingNode,
  OUT,
  placeOf,
  readImage,
  runnableModels,
  shownResult,
  takes,
  type ImageParams,
} from '../shared/image'
import { NODE_SIZE, placeAround } from '../shared/layout'
import { mediaKindOf, PICTURE_ID } from '../shared/mediaId'
import { because } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { settingsNamed } from '../shared/shotPlaces'
import { cardsOf, shotVersions } from '../shared/shots'
import { fitsSource, playedCut, settled, sourceEnd, type FilmSource } from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutTarget, editReason, reportPage, saveFilm } from './cut'
import { cutOwner } from './cutDelivery'
import { write } from './edit'
import type { ToolContext, ToolRegistry } from './registry'

const id = z.string().min(1).max(256)
const input = z.strictObject({
  ...cutTarget,
  apply: z.boolean().default(false),
  shotIds: z
    .array(id)
    .min(1)
    .max(50)
    .optional()
    .describe('Limit to these shotIds. Include a shot with text matches only after rejecting those alternatives.'),
  reuse: z
    .array(z.strictObject({ shotId: id, ref: id }))
    .min(1)
    .max(50)
    .optional()
    .describe('Choose actual project image or video refs for empty slots. A text match is not proof.'),
  model: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe('From find_models. Only for shots needing a new recipe; omit for assembly and reuse alone.'),
  output: z.enum(['image', 'video']).optional().describe('Default image for new cards. Existing recipes keep their output.'),
  reason: editReason,
  offset: z.int().positive().optional(),
})
type Args = z.infer<typeof input>
type Target = Pick<Args, keyof typeof cutTarget>
type Active = ReturnType<typeof activeCutFor>
type Row = {
  shotId: string
  action: string
  frames: number
  state: 'omitted' | 'ready' | 'blocked' | 'missing' | 'choose' | 'reuse' | 'pending' | 'planned' | 'prepared'
  clips: string[]
  refs?: string[]
  matches?: { ref: string; kind: string; reason: string; duration?: number | undefined }[]
  issue?: string
  picture?: string
  alternatives?: string[]
  independent?: boolean
  recipe?: { model: string; output: string; count: number; inputs: number; duration?: number }
}
type Plan = { row: Row; job: Job; name: string; backend: string; create: boolean }
const stale = () => new KernelError('conflict', '项目、剪辑或生成设置已变化，请重新读取剪辑和素材清单')
const key = (...parts: string[]) => disclosureHash(JSON.stringify(parts)).slice(0, 24)

function storyboard({ episode, film, documentId }: Active) {
  if (episode.story.shots.length) return { episode, leftOut: [] }
  if (!episode.story.script.trim()) throw new KernelError('invalid', '本集还没有剧本或分镜，请先读取创作内容')
  try {
    return boarded(film, episode, key(documentId, episode.id, episode.story.script))
  } catch (error) {
    if (error instanceof Error && error.constructor === Error) throw because('无法将剧本拆成分镜', error, 'invalid')
    throw error
  }
}

function generator(info: BackendInfo, id: string, output: 'image' | 'video') {
  const at = placeOf(info, id)
  const model = runnableModels(info).find((m) => m.id === id && m.backend === at)
  if (
    !model ||
    info.backends.find((b) => b.id === at)?.machineOffline ||
    !canMake(info, id, output) ||
    (model.takes && !model.takes.includes('prompt'))
  )
    return
  return { model, output }
}

/** No path, unverified metadata, or missing file can turn a gap into an available take. */
function files(ctx: ToolContext) {
  const resolve = resolveAsset(ctx.session)
  const seen = new Map<string, boolean>()
  return async (asset: string) => {
    ctx.signal.throwIfAborted()
    if (!seen.has(asset)) seen.set(asset, !!(await resolve(asset)))
    return seen.get(asset)!
  }
}

async function inventory(parts: KernelParts, ctx: ToolContext, before: Active, args: Args) {
  const { film, document, offering } = before
  const { episode, leftOut } = storyboard(before)
  const account = ctx.account!
  const info = parts.backends.info(account)
  const fallback = args.model ? generator(info, args.model, args.output ?? 'image') : undefined
  if (args.model && !fallback) throw new KernelError('unavailable', '请用 find_models 选择能在当前运行位置按描述生成所需画面的模型')
  const reuse = new Map(args.reuse?.map(({ shotId, ref }) => [shotId, ref]))
  const selected = new Set(args.shotIds ?? (args.reuse && !args.model ? reuse.keys() : episode.story.shots.map((shot) => shot.id)))
  const shots = episode.story.shots.filter((shot) => selected.has(shot.id))
  if (
    shots.length !== selected.size ||
    (args.shotIds && selected.size !== args.shotIds.length) ||
    (args.reuse && reuse.size !== args.reuse.length) ||
    [...reuse.keys()].some((id) => !selected.has(id))
  )
    throw new KernelError('invalid', '请从当前清单中选择镜头，每镜只能选择一次')
  if (film.episodes.some((e) => e.id !== episode.id && e.story.shots.some((shot) => selected.has(shot.id))))
    throw new KernelError('conflict', '镜头标识与其他剧集重复，不能安全关联画面')
  // Only shots never taken by this version. A deleted shot is still in cut.board and must stay out.
  const add = boardOf(episode, before.cut)
    .lacking.filter((s) => selected.has(s.id))
    .map((s) => s.id)
  const pictureLocked = before.cut.locked.includes('picture')
  if (args.apply && add.length && pictureLocked) throw new KernelError('forbidden', '画面轨已锁定，不能加入分镜')
  let cut = before.cut
  if (add.length && !pictureLocked) {
    const initial = settled(cut)
    cut = finishEdit(initial, takeShots(document, episode, initial, offering, add))
  }
  const clips = Map.groupBy(playedCut(cut).clips, (clip) => clip.shotId)
  const other = episode.cuts.flatMap((stored) => (stored.id === cut.id ? [] : followCut(document, episode, stored, offering).clips))
  const related = Map.groupBy(other, (clip) => clip.shotId)
  const isolate = new Set(cut.clips.filter((c) => c.follows && (c.template || c.excluded)).map((c) => c.shotId))
  for (const clip of other) if (clip.follows) isolate.add(clip.shotId)
  const bin = () => {
    const media = creationMedia(document, film, offering).filter(({ source }) => source.kind !== 'audio')
    return { media, byRef: new Map(media.map(({ ref, source }) => [ref, source])) }
  }
  let project: ReturnType<typeof bin> | undefined
  const available = files(ctx)
  const usable = async (source: FilmSource) =>
    source.kind !== 'audio' && mediaKindOf(source.asset) === source.kind && (await available(source.asset))
  const plans: Plan[] = []
  const rows: Row[] = []
  const records = new Map(episode.shots.map((r) => [r.id, r]))
  // A card shared by other following versions would change all of them on arrival. Keep a separate,
  // visibly labelled candidate in that case. Its label is a lookup hint, never authority to place it.
  const separate = new Map<string, { id: string; p: ImageParams }[]>()
  for (const node of Object.values(document.nodes)) {
    const p = readImage(node)
    if (!p || p.shotId || !p.recipe || p.recipe.output === 'audio') continue
    const tag = / · 备选 ([0-9a-f]{24})$/u.exec(p.name)?.[1]
    if (tag) separate.set(tag, [...(separate.get(tag) ?? []), { id: node.id, p }])
  }
  for (const shot of shots) {
    const shotId = shot.id
    const playing = clips.get(shotId) ?? []
    const query = shot.action || shot.source
    const row: Row = {
      shotId,
      state: 'omitted',
      action: privateText.test(query) ? '' : query.slice(0, 100),
      frames: playing.reduce((n, clip) => n + clip.frames, 0),
      clips: playing.map((clip) => clip.id),
    }
    rows.push(row)
    const chosen = reuse.get(shotId)
    const gaps: typeof playing = []
    const ready = new Set<string>()
    for (const clip of playing) {
      if (clip.source && (await usable(clip.source))) ready.add(refOf(clip.source.asset))
      else gaps.push(clip)
    }
    if (ready.size) row.refs = [...ready]
    if (!gaps.length) {
      if (chosen) throw new KernelError('refused', '不能替换已有画面或恢复主动移除的镜头')
      if (playing.length) row.state = 'ready'
      else if (pictureLocked && add.includes(shotId)) {
        row.state = 'blocked'
        row.issue = '画面轨已锁定，不能加入分镜。'
      }
      continue
    }
    const locked = pictureLocked || gaps.some((c) => c.protected || c.template)
    if (locked) {
      if (chosen) throw new KernelError('forbidden', '不能替换锁定、受保护或模板内的画面')
      row.state = 'blocked'
      row.issue = '画面已锁定、受保护或属于模板。'
      continue
    }
    const { media, byRef } = (project ??= bin())
    const fits = (source: FilmSource) =>
      gaps.every((clip) =>
        source.kind === 'image'
          ? !clip.retime
          : source.duration !== undefined &&
            fitsSource({ ...clip, source, inFrame: clip.trims?.[source.asset] ?? clip.from ?? 0 }, cut.fps),
      )
    if (chosen) {
      const source = byRef.get(chosen)
      if (!source || !(await usable(source)) || !fits(source))
        throw new KernelError('invalid', '所选项目素材不可用或无法覆盖镜头，请重新选择')
      for (const clip of gaps) cut = editCut(cut, { type: 'replaceTake', clip: clip.id, source })
      row.state = 'reuse'
      row.refs = [...ready, chosen]
      continue
    }

    const siblings = related.get(shotId) ?? []
    const tag = key(episode.id, cut.id, shotId)
    const independent = separate.get(tag) ?? []
    const own = new Set(ready)
    for (const { source } of shotVersions(document, shotId)) own.add(refOf(source.asset))
    for (const { source } of siblings) if (source) own.add(refOf(source.asset))
    for (const { p } of independent) {
      const shown = shownResult(p)
      if (shown) own.add(refOf(shown.asset))
    }
    const record = records.get(shotId)
    const matches: NonNullable<Row['matches']> = []
    const offer = async (ref: string, reason: string) => {
      const source = byRef.get(ref)
      if (source && fits(source) && (await usable(source))) matches.push({ ref, kind: source.kind, reason, duration: source.duration })
    }
    for (const ref of own) await offer(ref, '同镜头的其他版本或独立候选，请核对')
    const sameShot = !!matches.length
    if (!sameShot && row.action) {
      // The bin indexes reference photos by this shot's own words too. They are not finished takes.
      const references = new Set(settingsNamed(document.nodes, record?.references ?? []).flatMap((s) => s.pictures))
      for (const id of shot.imageIds) {
        const image = readImage(document.nodes[id])
        const file = image && shownResult(image)
        if (file) references.add(file.asset)
      }
      for (const { ref, reason } of searchMedia(media, query, { focused: true })) {
        if (references.has(byRef.get(ref)!.asset)) continue
        await offer(ref, reason)
        if (matches.length >= 3) break
      }
    }
    if (matches.length) row.matches = matches
    if (gaps.some((c) => c.source)) {
      row.state = 'blocked'
      row.issue = '原素材文件不可用。先重连，或明确选择可用版本 reuse，不重新生成。'
      continue
    }
    if (sameShot) {
      row.state = 'choose'
      continue
    }
    const originals = cardsOf(document.nodes, shotId).filter((c) => c.p.recipe)
    const cards = [...independent, ...originals]
    const pending = cards.find(({ id, p }) => unresolved(ctx.session, account, id, p.recipe!))
    if (pending) {
      row.state = 'pending'
      row.picture = ctx.handles.of('p', pending.id)
      row.issue = '已有排队、运行或待核对任务，等待或用 recover_run 核对，不能再次生成。'
      continue
    }
    const named = originals.find((c) => c.id === record?.card)
    const originalsToUse = independent.length ? independent : named ? [named] : originals
    if (originalsToUse.length > 1) {
      row.state = 'choose'
      row.alternatives = originalsToUse.map(({ id }) => ctx.handles.of('p', id))
      row.issue = '有多个未生成的候选，请先 inspect_item 核对，再只为选定的卡片申请生成。'
      continue
    }
    const [original] = originalsToUse
    if ((!original && !fallback) || (matches.length && !args.shotIds)) {
      row.state = matches.length ? 'choose' : 'missing'
      continue
    }
    const isolated = isolate.has(shotId)
    const create = !original || (isolated && !!original.p.shotId)
    row.independent = isolated || !!(original && !original.p.shotId)
    const seconds = Math.max(...gaps.map((c) => sourceEnd({ ...c, inFrame: c.from ?? 0 }))) / cut.fps
    let job: Job
    let name: string
    if (original) {
      row.picture = ctx.handles.of('p', original.id)
      const existing = ctx.session.job(original.id, account)
      if (
        typeof existing === 'string' ||
        original.p.results.length ||
        existing.skip ||
        (args.model && existing.recipe.model !== args.model) ||
        (args.output && existing.recipe.output !== args.output)
      ) {
        row.state = 'blocked'
        row.issue = '已有不同或不可运行的卡片，请先 inspect_item 核对配方与结果，不覆盖原卡。'
        continue
      }
      job = existing
      name = cardTitle(document, original.p)
    } else {
      try {
        const draft = newShotDraft(document, episode, shot, info, parts.settings(account), fallback!, seconds)
        job = draft.job
        name = draft.name
        if (draft.omitted) row.issue = '模型参考图插槽有限，部分设定仅以文字或首帧传达，请核对。'
      } catch (error) {
        if (!(error instanceof KernelError) || error.code !== 'invalid') throw error
        row.state = 'blocked'
        row.issue = error.message
        continue
      }
    }
    const { recipe, inputs } = job
    if (recipe.output === 'audio') throw stale()
    const at = generator(info, recipe.model, recipe.output)?.model.backend
    if (!at) {
      row.state = 'blocked'
      row.issue = '已有卡片的模型、运行位置或提示词不可用，请先核对，不另建卡片。'
      continue
    }
    if (unresolved(ctx.session, account, job.node, recipe)) {
      row.state = 'pending'
      row.issue = '有相同配方的任务尚未确认，不重复提交。'
      continue
    }
    const problem =
      inputIssue(
        info,
        recipe.model,
        recipe.output,
        inputs.map((i) => i.role),
      ) || parts.backends.blocked(recipe, account)
    if ([recipe.prompt, recipe.negative, JSON.stringify(recipe.plugins ?? {})].some((text) => privateText.test(text))) {
      row.state = 'blocked'
      row.issue = '画面提示或参数中含私密信息、网址或路径，请先移除。'
      continue
    }
    if (problem) {
      row.state = 'blocked'
      row.issue = privateText.test(problem) ? '生成配置不可用，请检查模型与参考图。' : problem
      continue
    }
    for (const { asset } of inputs) {
      if (!PICTURE_ID.test(asset) || !(await available(asset))) {
        row.state = 'blocked'
        row.issue = '分镜的参考图不可用，请重新关联。'
        break
      }
    }
    if (row.state === 'blocked') continue
    if (recipe.output === 'video' && takes(info, recipe).duration && recipe.duration < seconds) {
      row.state = 'blocked'
      row.issue = '模型可生成的时长不足，请选择更长的模型或拆分镜头。'
      continue
    }
    row.recipe = {
      model: recipe.model,
      output: recipe.output,
      inputs: inputs.length,
      count: recipe.count,
      ...(recipe.output === 'video' && { duration: recipe.duration }),
    }
    row.state = create ? 'planned' : 'prepared'
    plans.push({ row, job, name: row.independent && create ? `${name} · 备选 ${tag}` : name, backend: at, create })
  }
  return { episode, cut, rows, plans, add, leftOut }
}

function paste(ctx: ToolContext, plans: Plan[], source: Job['recipe']['source']) {
  const { document } = ctx.session.bus
  const sizes = plans.map(({ job: { recipe } }) => ({ w: NODE_SIZE, h: (NODE_SIZE * recipe.height) / recipe.width }))
  const positions = placeAround(sizes, { x: 0, y: 0 }, cardRects(document))
  const edges: { from: string; to: string; port: string; fromPort: string }[] = []
  const nodes = plans.map(({ row, job, name }, i) => {
    const key = `visual-${i}`
    const recipe = !job.node && source && source.model === job.recipe.model ? { ...job.recipe, source } : job.recipe
    const params: ImageParams = {
      name,
      recipe,
      results: [],
      current: 0,
      size: NODE_SIZE,
      steps: [],
      outputs: {},
      ...(row.independent
        ? { cast: job.cast?.map(({ entityId, revisionId }) => ({ entityId, revisionId })) ?? [] }
        : { shotId: row.shotId }),
      ...(job.node && { from: job.node }),
    }
    for (const { node, role } of job.inputs) if (!isSettingNode(node)) edges.push({ from: node, to: key, port: role, fromPort: OUT })
    return { key, type: IMAGE, position: positions[i]!, params }
  })
  const { ids } = write(ctx, 'canvas.paste', { nodes, edges }, []) as { ids: string[] }
  ctx.handles.saw(ids, ctx.session.bus)
  ids.forEach((node, i) => {
    const row = plans[i]!.row
    row.picture = ctx.handles.of('p', node)
    row.state = 'prepared'
    ctx.cardProgress?.(`画布 · 准备镜头画面（${i + 1}/${ids.length}）`, node, '只补缺失的画面，尚未提交生成')
  })
}

export function registerCutVisuals(registry: ToolRegistry, parts: KernelParts): void {
  const options = { views: parts.views, catalog: (account: string) => parts.backends.info(account), now: Date.now }
  const reports = new WeakMap<ToolContext['handles'], { target: Target; text: string; client: string | undefined }>()
  const current = (ctx: ToolContext, target: Target) => {
    const by = cutOwner(ctx)
    if (
      ctx.client !== by.client ||
      parts.current() !== ctx.session ||
      (ctx.client && !parts.views.of(ctx.client) && parts.views.active(ctx.account!))
    )
      throw stale()
    const active = activeCutFor(ctx, options)
    checkCutTarget(active, target)
    return active
  }
  registry.register({
    name: 'prepare_cut_visuals',
    does: ['canvas.paste', 'film.save'],
    title: '准备分镜画面',
    source: 'builtin',
    audience: ['builtin'],
    effect: 'edit',
    input,
    description:
      'Use the read_cut target. Omit apply to inventory the current board (or preview a script breakdown), gaps, existing takes and project matches. With apply:true, save a missing board, assemble only never-added shots, fill gaps from explicit reuse refs, and prepare editable cards for remaining gaps with model. Inspect uncertain matches before choosing; if none fit, select those shotIds explicitly. No run or thumbnail. For chunks repeat only the returned target and offset=nextOffset. Use propose_plan with a generate line and these items before generate({items}); wait_for_run, refresh read_cut and this inventory. Following shots fill on arrival. For independent results use search_cut_media by picture then apply reuse. Never resubmit pending work.',
    async run(args, ctx) {
      const before = current(ctx, args)
      if (args.offset !== undefined) {
        const report = reports.get(ctx.handles)
        if (!report || report.client !== ctx.client || args.apply) throw stale()
        checkCutTarget(before, report.target)
        return { text: reportPage(report, args.offset).text }
      }
      reports.delete(ctx.handles)
      if (readFilm(before.document.nodes).unreadable.length) throw new KernelError('refused', '影片记录不完整，请先修复后再准备画面')
      const { episode, cut, rows, plans, add, leftOut } = await inventory(parts, ctx, before, args)
      const target = { documentId: args.documentId, episodeId: episode.id, cutId: cut.id, rev: args.rev }
      const cards = plans.filter((p) => p.create)
      if (args.apply && plans.length > 50) throw new KernelError('invalid', '请用 shotIds 分批准备，每批至多 50 镜')
      const source =
        args.apply && args.model && cards.some(({ job }) => !job.node) ? await parts.keptSource(args.model, ctx.account!) : undefined
      const check = () => {
        const active = current(ctx, target)
        const info = parts.backends.info(ctx.account!)
        for (const { job, backend } of plans) {
          const { recipe } = job
          if (
            recipe.output === 'audio' ||
            generator(info, recipe.model, recipe.output)?.model.backend !== backend ||
            unresolved(ctx.session, ctx.account!, job.node, recipe)
          )
            throw stale()
        }
        return active
      }
      if (!equal(check().cut, before.cut)) throw stale()
      const reason = args.reason ?? '按原文补齐缺失的分镜画面，保留已有剪辑'
      if (args.apply) {
        if (episode !== before.episode || cut !== before.cut) {
          const next = replaceEpisode(before.film, applyCreation(episode, before.cut, cut))
          target.rev = await saveFilm(
            ctx,
            options,
            before,
            next,
            '补齐分镜画面',
            reason,
            cards.length ? { coupled: '按当前分镜与待建的画面卡整组补齐。' } : undefined,
          )
          if (target.rev === before.rev) return { text: JSON.stringify({ ...target, changed: false, items: [] }) }
          check()
          const first = playedCut(cut).clips.find((clip) =>
            rows.some((r) => (add.includes(r.shotId) || r.state === 'reuse') && clip.shotId === r.shotId),
          )
          ctx.progress('剪辑 · 补齐分镜画面', {
            ...target,
            frame: first?.start ?? 0,
            ...(first && { clip: first.id }),
            ...(!privateText.test(reason) && { reason }),
          })
        }
        if (cards.length) paste(ctx, cards, source)
        target.rev = ctx.session.bus.rev
        if (target.rev !== before.rev) await ctx.session.written(target.rev)
        current(ctx, target)
      }
      const items = args.apply ? plans.map(({ row }) => row.picture!) : []
      const text = JSON.stringify(
        {
          ...target,
          changed: target.rev !== before.rev,
          board: episode.story.shots.length,
          leftOut,
          assemble: add,
          shots: rows,
          items,
          next: items.length
            ? 'propose_plan with a generate line for these items; only after approval generate these items, wait_for_run, then refresh read_cut and prepare_cut_visuals.'
            : 'Check gaps and matches. Use reuse only with verified project refs; never generate ready or pending shots.',
        },
        (_key, value: unknown) => (typeof value === 'string' && privateText.test(value) ? '（仅在项目中显示）' : value),
      )
      const report = { target, text, client: ctx.client }
      const page = reportPage(report)
      if (page.more) reports.set(ctx.handles, report)
      return { text: page.text }
    },
  })
}
