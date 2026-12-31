/** The model chooses numbered targets; only the kernel keeps their project identities and single-use approval. */
import { z } from 'zod'
import type { KernelParts } from '../parts'
import type { studioBatchRoutes } from '../routes/studioBatch'
import { privateText } from '../shared/creationMedia'
import { openFilm, readFilm } from '../shared/film'
import { KernelError } from '../shared/rpc'
import { batchNeedsRun, batchSpecSchema, type BatchDisclosure, type BatchPlan, type BatchStatus } from '../shared/studioBatch'
import { cutApproval, cutOwner } from './cutDelivery'
import { MAX_TEXT } from './dispatcher'
import type { Confirm, ToolContext, ToolRegistry } from './registry'

const clean = (text: string) => (privateText.test(text) ? '（内容仅在项目中显示）' : text)
const refresh = () => new KernelError('conflict', 'Call studio_batch_status to review this project and its saved plan first.')

function question(plan: BatchPlan, disclosures: BatchDisclosure[]): Confirm {
  if (plan.state !== 'planned' && plan.state !== 'paused') throw refresh()
  if (plan.blockers.length) throw new KernelError('refused', 'Review the blocked steps under 批量 in the AI 工具 panel before starting.')
  const terms = new Map(disclosures.map(({ step, text }) => [step, text]))
  if (plan.steps.some((step, i) => step.kind === 'generate' && step.state !== 'done' && !terms.get(i))) throw refresh()
  const resume = plan.state === 'paused'
  const cost = (list: BatchPlan['cost']) => list.map(({ amount, currency }) => `${amount} ${currency}`).join(' + ') || '0'
  return {
    title: `${resume ? '确认继续' : '确认'}制作 ${plan.spec.episodeIds.length} 集？`,
    details: [
      { type: 'text', text: '按下列顺序自动编辑并保存；已完成的步骤不再执行。可暂停，已提交的生成仍可能计费。' },
      {
        type: 'text',
        text: `预计费用 ${cost(plan.cost)} · 已计入 ${cost(plan.spent)} · 总上限 ${plan.spec.cap ? cost([plan.spec.cap]) : '不生成'}`,
      },
      ...(plan.error ? [{ type: 'text' as const, text: plan.error }] : []),
      ...plan.warnings.map((text) => ({ type: 'text' as const, text })),
      {
        type: 'steps',
        steps: plan.steps.map((step, i) => ({
          text: `${i + 1}. ${step.state === 'done' ? '已完成 · ' : ''}${step.episode} · ${step.cut}：${step.description}${step.cost.length ? ` · ${cost(step.cost)}` : ''}`,
          effect: step.kind === 'generate' || step.kind === 'repair' || step.kind === 'export' ? 'run' : 'edit',
        })),
      },
      ...disclosures.map(({ step, text }) => ({
        type: 'text' as const,
        text: `第 ${step + 1} 步 · ${plan.steps[step]!.episode}\n${text}`,
      })),
    ],
    accept: resume ? '确认并继续' : '确认并开始',
    danger: true,
  }
}

/** Only editable film targets cross the boundary, not the journal, provider addresses, source text or asset identities. */
function report(rows: unknown[], offset = 0) {
  if (offset > rows.length) throw new KernelError('invalid', 'Offset is outside this batch report.')
  let left = MAX_TEXT - 80
  let end = offset
  for (; end < rows.length; end++) {
    left -= JSON.stringify(rows[end]).length + 1
    if (left < 0) break
  }
  return { text: JSON.stringify({ rows: rows.slice(offset, end), ...(end < rows.length && { nextOffset: end }) }) }
}

function summary(plan: BatchPlan) {
  return [
    {
      state: plan.state,
      estimated: plan.cost,
      spent: plan.spent,
      cap: plan.spec.cap,
      rounds: plan.spec.rounds,
      blockers: plan.blockers.length,
      warnings: plan.warnings.length,
      ...(plan.error && { interrupted: true }),
    },
    ...plan.steps.map(({ episodeId, kind, cost, state, progress }) => ({ episodeId, kind, state, cost, progress })),
  ]
}

export function registerBatchTools(registry: ToolRegistry, parts: KernelParts, batch: ReturnType<typeof studioBatchRoutes>) {
  const common = { source: 'builtin' as const, audience: ['builtin' as const] }
  const seen = new WeakMap<ToolContext['handles'], BatchStatus & { rev: number; disclosures: BatchDisclosure[] }>()
  const requested = new WeakMap<ToolContext, BatchPlan>()
  const caller = (ctx: ToolContext) => {
    ctx.signal.throwIfAborted()
    const by = cutOwner(ctx)
    if (parts.current() !== ctx.session) throw refresh()
    return by
  }
  const targets = (ctx: ToolContext) => {
    const view = (ctx.client === undefined ? undefined : parts.views.of(ctx.client))?.view ?? parts.views.active(ctx.account!)?.view
    return openFilm(readFilm(ctx.session.bus.document.nodes).film, view?.film ?? { cuts: {} }).episodes
  }
  const remember = async (ctx: ToolContext, plan: BatchPlan) => {
    const known = seen.get(ctx.handles)
    if (!known) throw refresh()
    known.batch = plan
    known.disclosures = []
    if (
      (plan.state === 'planned' || plan.state === 'paused') &&
      !plan.blockers.length &&
      plan.steps.some((s) => s.kind === 'generate' && s.state !== 'done')
    ) {
      try {
        known.disclosures = await batch.studioBatchDisclosure(ctx.session.documentId, plan.id, plan.confirmation, caller(ctx))
      } catch (error) {
        if (!(error instanceof KernelError)) throw error
        // Keep the saved plan available for stop; a failed disclosure can never authorize a run.
        return report([{ blocked: 'Cannot verify submission terms. Review the plan under 批量 in the AI 工具 panel.' }, ...summary(plan)])
      }
    }
    return report(summary(plan))
  }
  registry.register({
    ...common,
    name: 'studio_batch_status',
    does: [],
    title: '查看逐集制作进度',
    effect: 'read',
    description:
      'Read this account’s saved batch, episode and version numbers, and available fallback generators. Call before planning, resuming or stopping. Use nextOffset for additional entries.',
    input: z.strictObject({ offset: z.int().nonnegative().optional() }),
    async run({ offset }, ctx) {
      const status = await batch.studioBatchStatus(ctx.session.documentId, caller(ctx))
      seen.set(ctx.handles, { ...status, rev: ctx.session.bus.rev, disclosures: [] })
      if (status.batch) await remember(ctx, status.batch)
      return report(
        [
          ...(status.batch ? summary(status.batch) : [{ state: 'none' }]),
          ...targets(ctx).flatMap((episode, i) =>
            episode.cuts.map((cut, j) => ({
              episode: i + 1,
              episodeId: episode.id,
              name: clean(episode.name),
              version: j + 1,
              cutId: cut.id,
              cut: clean(cut.name),
              active: cut.id === episode.activeCut,
            })),
          ),
          ...status.generators.map((model, i) => ({ generator: i + 1, name: clean(model.name) })),
        ],
        offset,
      )
    },
  })
  const number = z.int().positive()
  const { assemble, generate, cap, rounds, export: deliver } = batchSpecSchema.shape
  registry.register({
    ...common,
    name: 'plan_studio_batch',
    does: [],
    title: '预览逐集制作计划',
    effect: 'edit',
    description:
      'Save a sequential production plan, with no edits to the film and no generation. Use episode and optional version numbers from studio_batch_status. Omit version for the active cut. Audit always runs. Optional fallback generator number is for missing shots without a configured card. A zero cap permits free runs only.',
    input: z.strictObject({
      episodes: z
        .array(z.strictObject({ number, version: number.optional() }))
        .min(1)
        .max(24),
      assemble,
      generate,
      generator: number.optional(),
      cap,
      rounds,
      export: deliver,
    }),
    async run({ episodes, generator, ...options }, ctx) {
      const by = caller(ctx)
      const known = seen.get(ctx.handles)
      if (!known || known.rev !== ctx.session.bus.rev) throw refresh()
      const all = targets(ctx)
      const chosen = episodes.map(({ number, version }) => {
        const episode = all[number - 1]
        const cut = version === undefined ? episode?.activeCut : episode?.cuts[version - 1]?.id
        if (!episode || !cut) throw refresh()
        return { episode: episode.id, cut }
      })
      const model = generator !== undefined && known.generators[generator - 1]
      if (generator !== undefined && !model) throw refresh()
      const spec = batchSpecSchema.parse({
        ...options,
        episodeIds: chosen.map((item) => item.episode),
        cutIds: chosen.map((item) => item.cut),
        ...(model && { generator: model.id }),
      })
      return remember(ctx, await batch.studioBatchPlan(ctx.session.documentId, known.rev, spec, by))
    },
  })
  registry.register({
    ...common,
    name: 'run_studio_batch',
    does: [],
    title: '按计划逐集制作',
    effect: 'run',
    description:
      'Run or resume the exact saved plan last read. Always shows the entire plan, providers, steps and caps for explicit human approval. Never resubmits a charge of unknown status.',
    input: z.strictObject({}),
    confirm(_, ctx) {
      caller(ctx)
      const known = seen.get(ctx.handles)
      const plan = known?.batch
      if (!plan) throw refresh()
      const ask = question(plan, known.disclosures)
      requested.set(ctx, plan)
      return { ...ask, ...cutApproval(ctx, batchNeedsRun(plan.spec)) }
    },
    async run(_, ctx) {
      const plan = requested.get(ctx)
      if (!plan) throw refresh()
      requested.delete(ctx)
      const result = await batch.studioBatchRun(ctx.session.documentId, plan.id, plan.confirmation, caller(ctx), ctx)
      const response = await remember(ctx, result)
      return result.state === 'done' ? response : { ...response, isError: true }
    },
  })
  registry.register({
    ...common,
    name: 'stop_studio_batch',
    does: [],
    title: '停止逐集制作',
    effect: 'edit',
    description:
      'Interrupt the current batch and pause it. Set cancel only to abandon remaining work permanently. Completed outputs are retained.',
    input: z.strictObject({ cancel: z.boolean() }),
    confirm({ cancel }, ctx) {
      caller(ctx)
      const plan = seen.get(ctx.handles)?.batch
      if (!plan) throw refresh()
      requested.set(ctx, plan)
      return cancel
        ? {
            title: '取消剩余的逐集制作任务？',
            ...cutApproval(ctx),
            details: [{ type: 'text', text: '保留已完成的结果。已发送的请求仍可能计费。' }],
            accept: '结束计划',
            danger: true,
          }
        : undefined
    },
    async run({ cancel }, ctx) {
      const plan = requested.get(ctx)
      if (!plan) throw refresh()
      return remember(ctx, await batch.studioBatchStop(ctx.session.documentId, plan.id, cancel, caller(ctx)))
    },
  })
}
