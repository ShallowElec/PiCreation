/** Personal, one-shot GPU jobs. Neither a normal Generate call nor an automatic retry can allocate a runtime. */
import { join } from 'node:path'
import { originOf } from '../auth'
import { ColabCli, ColabCommandError } from '../colab/cli'
import { colabInput, colabPicture, colabResult, confirmedJob } from '../colab/picture'
import { computeRefusal, runCompute, targetOf } from '../computeTarget'
import type { KernelParts } from '../parts'
import { within } from '../processes'
import { RunFailure, type Run } from '../runs'
import type { Session } from '../session'
import { COLAB_LANE, COLAB_URL, type ColabPending, type ColabPreview, type ColabStatus, type colabCalls } from '../shared/calls/colab'
import { worded } from '../shared/reason'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import type { Spend } from '../spend'

interface PendingPreview {
  preview: ColabPreview
  agent: string | undefined
  documentId: string
  client: string | undefined
  expires: number
}

/**
 * How long a closing kernel waits for the GPUs being given back: time for `colab stop` to start, as it writes a line
 * before it asks Colab and ends there once the kernel is gone. One that takes longer goes on by itself, and its GPU is
 * told of at the next start.
 */
const CLOSE_MS = 10_000

export function colabRoutes(
  {
    current,
    emit,
    prefs,
    dataDir,
    logs,
    machinePreferences,
    spend,
    version,
  }: Pick<KernelParts, 'current' | 'emit' | 'prefs' | 'dataDir' | 'logs' | 'machinePreferences' | 'spend' | 'version'>,
  desktop: boolean,
) {
  const changed = () => emit('colab', null)
  const cli = new ColabCli({ dataDir: join(dataDir, 'colab'), log: (message) => logs.add('kernel', 'warn', message), changed })
  const previews = new Map<string, PendingPreview>()
  let active: { id: string; node: string; session: Session } | undefined
  let changing = false
  /** A task runs or a GPU is being given back, which the next task waits for. */
  const busy = () => active !== undefined || cli.held().length > 0

  function local(ctx: CallContext) {
    return desktop && !ctx.remote && (!ctx.principal || ctx.principal.kind === 'owner' || ctx.agent !== undefined)
  }
  function requireLocal(ctx: CallContext) {
    if (!local(ctx)) throw new KernelError('forbidden', '仅限本机所有者使用 Colab')
  }
  function enabled(ctx: CallContext) {
    requireLocal(ctx)
    if (!machinePreferences().remoteMachines || !prefs.value.colab) throw new KernelError('unavailable', '请先添加 Google Colab')
    if (changing || busy()) throw new KernelError('conflict', '请等待 Colab 任务结束')
  }
  /** Whether an earlier task may still hold its GPU, which the next one waits for; a damaged record cannot tell. */
  async function blocked(pending: ColabPending[]) {
    const records = await Promise.all(pending.map(({ id }) => cli.status(id).catch(() => null)))
    return records.some((record) => record !== null)
  }
  async function status(ctx: CallContext, probe = true): Promise<ColabStatus> {
    const name = 'Google Colab'
    if (!local(ctx)) return { available: false, added: false, name, cli: 'unknown', pending: [], held: [], busy: false }
    const check = probe ? await cli.add() : undefined
    const [left] = await Promise.allSettled([cli.pending()])
    // Right after `pending`, as a GPU that could not be given back goes from one to the other.
    const held = cli.held()
    const pending = left.status === 'fulfilled' ? left.value : []
    return {
      available: machinePreferences().remoteMachines,
      added: !!prefs.value.colab,
      name: prefs.value.colab?.name ?? name,
      cli: !check ? 'unknown' : check.available ? check.authorization : check.version ? 'unsupported' : 'missing',
      ...(check?.version ? { version: check.version } : {}),
      ...(check?.reason ? { message: check.reason } : {}),
      ...(check?.detail ? { detail: check.detail } : {}),
      pending,
      ...(left.status === 'rejected' ? { unread: worded(left.reason), blocked: true } : {}),
      ...((await blocked(pending)) ? { blocked: true } : {}),
      held,
      busy: busy(),
    }
  }

  const handlers: Handlers<typeof colabCalls> = {
    colabStatus: (probe, ctx) => status(ctx, probe),
    async colabConfigure(name, ctx) {
      requireLocal(ctx)
      if (changing || busy()) throw new KernelError('conflict', '请等待 Colab 任务结束')
      changing = true
      try {
        const checked = await status(ctx)
        if (!name && (checked.pending.length || checked.unread || checked.held.length))
          throw new KernelError('conflict', '请先确认 GPU 已释放')
        if (name && (!checked.available || checked.cli === 'missing' || checked.cli === 'unsupported'))
          throw new KernelError('unavailable', checked.message ?? '请检查 Google Colab CLI', { detail: checked.detail })
        previews.clear()
        await prefs.update({ colab: name ? { name } : null })
        changed()
        return { ...checked, added: !!name, name: name ?? 'Google Colab' }
      } finally {
        changing = false
      }
    },
    colabPreview(node, asset, ctx) {
      enabled(ctx)
      const session = current()
      const preview = colabPicture(session, node, asset)
      for (const [id, entry] of previews)
        if (entry.expires <= Date.now() || (entry.client === ctx.client && entry.agent === ctx.agent?.actor)) previews.delete(id)
      if (previews.size >= 16) throw new KernelError('conflict', '请关闭多余的确认窗口')
      previews.set(preview.id, {
        preview: { ...preview },
        agent: ctx.agent?.actor,
        documentId: session.documentId,
        client: ctx.client,
        expires: Date.now() + 5 * 60_000,
      })
      return preview
    },
    async colabGenerate(id, ctx) {
      enabled(ctx)
      const session = current()
      const pending = () => {
        const entry = previews.get(id)
        if (
          !entry ||
          entry.client !== ctx.client ||
          entry.agent !== ctx.agent?.actor ||
          entry.expires <= Date.now() ||
          entry.documentId !== session.documentId ||
          current() !== session
        )
          throw new KernelError('conflict', '请重新确认发送内容')
        return entry
      }
      const entry = pending()
      const job = confirmedJob(session, entry.preview)
      const { asset, prompt, seed } = entry.preview
      const limits = ctx.agent && runCompute.getStore()
      const run: Run = async (signal, progress) => {
        active = { id, node: job.node, session }
        const started = performance.now()
        try {
          if (await blocked(await cli.pending())) throw new KernelError('conflict', '请先确认上次任务的 GPU 已释放')
          progress({ fraction: 0.02, phase: '准备底图' })
          const input = await colabInput(session, asset)
          signal.throwIfAborted()
          if (!machinePreferences().remoteMachines || !prefs.value.colab || current() !== session)
            throw new KernelError('conflict', '项目或运行位置已更改')
          confirmedJob(session, entry.preview)
          const target = targetOf(limits)
          if (target && target !== 'cloud') throw computeRefusal(target)
          const image = await cli.execute(id, input, { prompt, seed }, signal, progress).catch((error: unknown) => {
            // What the person does on Colab's own page: end another session of theirs, or accept its terms.
            if (!(error instanceof ColabCommandError && (error.failure === 'busy' || error.failure === 'terms'))) throw error
            throw new RunFailure(error.message, { fixes: [{ label: '打开 Colab', action: { kind: 'link', url: COLAB_URL } }] })
          })
          progress({ fraction: 0.95, phase: '保存图片' })
          const made = await colabResult(session, job, image, version, started)
          signal.throwIfAborted()
          session.finishGeneration({ job, results: [made] })
        } finally {
          active = undefined
          changed()
        }
      }
      const origin = originOf(ctx.principal)
      const request: Spend = {
        kind: 'spend',
        title: '用 Google Colab 生成',
        targets: [job.node],
        // As for a run on a machine without a rate: there is no price to weigh, ask about or put down.
        estimate: async () => [],
        spend: async () => {
          // A request the gate took before this one may have started a task or this picture since.
          enabled(ctx)
          if (session.runs.states().some((r) => r.node === job.node && r.state !== 'failed'))
            throw new KernelError('conflict', '这张图片正在生成')
          // Approval may end an agent call before it spends. Consume only the same preview, at the instant the run starts.
          if (pending() !== entry) throw new KernelError('conflict', '请重新确认发送内容')
          confirmedJob(session, entry.preview)
          previews.delete(id)
          session.runs.add(job.node, run, COLAB_LANE, origin)
          return []
        },
      }
      if (ctx.agent) await ctx.agent.spend(request)
      else await spend.run({ ...request, ...origin, client: ctx.client })
    },
    async colabRelease(id, ctx) {
      requireLocal(ctx)
      // The task under way is cancelled as from its card, and gives its GPU back as it ends.
      if (active?.id === id) active.session.runs.cancel(active.node)
      const released = await cli.release(id)
      if (released.phase !== 'released') throw new KernelError('unavailable', released.releaseError)
      return status(ctx, false)
    },
    async colabEnded(id, ctx) {
      requireLocal(ctx)
      if (cli.held().some((gpu) => gpu.id === id)) throw new KernelError('conflict', '请等待 Colab 任务结束')
      await cli.ended(id)
      return status(ctx, false)
    },
  }
  return { handlers, close: () => within(cli.settled(), CLOSE_MS) }
}
