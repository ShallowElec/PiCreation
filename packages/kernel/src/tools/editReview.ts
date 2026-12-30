import { randomUUID } from 'node:crypto'
import { equal } from '@picreation/core'
import { z } from 'zod'
import { reviewWithin } from '../film/editReview'
import { reviewStamp } from '../filmAcceptance'
import type { KernelParts } from '../parts'
import type { productionRoutes } from '../routes/production'
import { privateText } from '../shared/creationMedia'
import { KernelError } from '../shared/rpc'
import { playedCut } from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutRange, cutScope, cutTarget, reportPage } from './cut'
import { cutOwner, withStop } from './cutDelivery'
import type { ToolContext, ToolRegistry } from './registry'

const reviewText = (text: string) => (privateText.test(text) ? '（仅在项目中显示）' : text)

const input = z.strictObject({
  ...cutTarget,
  ...cutScope,
  pendingOnly: z.boolean().default(false),
  offset: z.int().nonnegative().optional(),
})

export function registerEditReview(registry: ToolRegistry, parts: KernelParts, review: ReturnType<typeof productionRoutes>['editReview']) {
  const options = { views: parts.views, catalog: (account: string) => parts.backends.info(account) }
  for (const scan of [false, true]) {
    // Pagination cannot trigger another render or reveal the previous turn's evidence to a different caller.
    const pages = new WeakMap<
      ToolContext['handles'],
      { turn: string | undefined; client: string | undefined; target: Pick<z.infer<typeof input>, keyof typeof cutTarget>; text: string }
    >()
    registry.register({
      name: scan ? 'review_edit_events' : 'read_edit_events',
      title: scan ? '复查剪辑改动' : '读取剪辑事件',
      source: 'builtin',
      does: [],
      audience: ['builtin'],
      effect: 'read',
      description:
        (scan
          ? 'Locally recheck changed sections of the selected picture edit, including adjacent shots. Omit scope to check the entire programme. Reuse valid technical findings. Counts and pending ranges describe the whole cut. For audio-only changes use listen_range instead.'
          : 'Read the project event map, expected actions, exact edit boundaries, motion, speech, captions, returning characters and pending review spans without rendering.') +
        ' Copy the latest read_cut target. Filter with one range, shotId or itemId. Use pendingOnly before a rescan. Event id is the eventId for inspect_cut_event and listen_range. Text and measurements are not proof of performance. For paged results repeat target and offset=nextOffset.',
      input,
      async run(args, ctx) {
        const by = cutOwner(ctx)
        const { documentId, rev, episodeId, cutId, offset } = args
        const target = { documentId, rev, episodeId, cutId }
        const current = () => {
          if (parts.current() !== ctx.session) throw new KernelError('conflict', '项目已切换，请重新读取剪辑')
          const before = activeCutFor(ctx, options)
          checkCutTarget(before, target)
          return before.cut
        }
        const cut = current()
        if (offset !== undefined) {
          const saved = pages.get(ctx.handles)
          if (!saved || saved.turn !== ctx.turn || saved.client !== ctx.client || !equal(saved.target, target))
            throw new KernelError('conflict', '事件列表已失效，请重新读取')
          return { text: reportPage(saved, offset).text }
        }
        pages.delete(ctx.handles)
        const range = args.range || args.shotId || args.itemId ? cutRange(cut, args) : undefined
        const job = scan ? randomUUID() : undefined
        if (scan) ctx.progress('剪辑 · 复查改动及相邻剪点', { rev, episodeId, cutId, frame: range?.start ?? 0 })
        const result = job ? await withStop(ctx, by, job, review({ ...target, job, range }, by, ctx)) : await review(target, by, ctx)
        if (!equal(cut, current())) throw new KernelError('conflict', '画面或配音已改变，请重新读取剪辑')
        const { events, findings, ...summary } = result
        const selected = events.filter((e) => (!args.pendingOnly || e.pending) && (!range || (e.start < range.end && range.start < e.end)))
        const visible = range ? reviewWithin(findings, range) : findings
        if (scan) {
          // The event map always checks caption geometry for the whole cut. After an edit, keep a distant
          // warning only if the same cue still fails today, without decoding outside the requested range.
          const scope = JSON.stringify(['program', episodeId, cutId, ...(range ? [range.start, range.end] : [])])
          const stamp = reviewStamp(episodeId, playedCut(cut))
          const prior = ctx.filmGoal?.review
          const cues = new Map(cut.captions.map((cue) => [cue.id, cue]))
          let outstanding = visible
          if (range && prior?.episodeId === episodeId && prior.cutId === cutId) {
            const captions = new Set<string>()
            for (const finding of prior.findings) {
              // Other scopes of this exact edit are already retained by the task.
              if (prior.stamp === stamp && finding.scope !== scope) continue
              for (const point of finding.points ?? []) if (point.caption) captions.add(point.caption)
            }
            const remaining = findings.filter((f) => f.item && captions.has(f.item) && (f.frame < range.start || f.frame >= range.end))
            if (remaining.length) outstanding = [...visible, ...remaining].sort((a, b) => a.frame - b.frame)
          }
          // The tool still reports the timeline. Only the delivery check excludes dialogue omitted by the brief.
          if (ctx.filmGoal?.captions === false)
            outstanding = outstanding.filter(({ item }) => !item || !cues.has(item) || cues.get(item)!.lane)
          const first = outstanding[0]
          const incomplete = result.ranges.some((span) => !range || (span.start < range.end && span.end > range.start))
          const issue = first
            ? `第 ${first.frame + 1} 帧：${reviewText(first.text)}`
            : incomplete
              ? '复查范围内还有未实测的画面，请检查素材和本地运行环境。'
              : undefined
          ctx.inspection?.({
            scope,
            program: {
              episodeId,
              cutId,
              whole: !range,
              stamp,
              ...(first && {
                points: outstanding.map(({ frame, text, item, code, measuredCut }) => ({
                  frame,
                  reason: reviewText(text),
                  ...(item && cues.has(item) && { caption: item }),
                  ...(!incomplete && measuredCut && (code === 'colour' || code === 'light') && { transition: code }),
                })),
              }),
            },
            ...(issue && { issue }),
          })
        }
        const point = visible[0] ?? selected[0]
        if (point)
          ctx.progress(scan ? '剪辑 · 已复查改动' : '剪辑 · 核对事件', {
            rev,
            episodeId,
            cutId,
            frame: point.frame,
            ...(point.item && { clip: point.item }),
          })
        const body = { ...target, fps: cut.fps, ...summary, totalFindings: findings.length, findings: visible, events: selected }
        const text = JSON.stringify(body, (_key, value: unknown) => (typeof value === 'string' ? reviewText(value) : value))
        const page = reportPage({ target, text })
        if (page.more) pages.set(ctx.handles, { target, text, turn: ctx.turn, client: ctx.client })
        return { text: page.text }
      },
    })
  }
}
