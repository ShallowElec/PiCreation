/** Personal, one-shot GPU jobs. Neither a normal Generate call nor an automatic retry can allocate a runtime. */
import { join } from 'node:path'
import { ColabCli } from '../colab/cli'
import { colabInput, colabPicture, colabResult, confirmedJob } from '../colab/picture'
import type { KernelParts } from '../parts'
import type { ColabPreview, ColabStatus, colabCalls } from '../shared/calls/colab'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'

interface PendingPreview {
  preview: ColabPreview
  documentId: string
  client: string | undefined
  expires: number
}

const lane = { id: 'machine:colab', slots: 1 }

export function colabRoutes(
  { current, prefs, dataDir, logs, machinePreferences, version }: KernelParts,
  desktop: boolean,
): Handlers<typeof colabCalls> {
  const cli = new ColabCli({ dataDir: join(dataDir, 'colab'), log: (message) => logs.add('kernel', 'warn', message) })
  const previews = new Map<string, PendingPreview>()
  let active: string | undefined
  let changing = false

  function local(ctx: CallContext) {
    return desktop && !ctx.remote && (!ctx.principal || ctx.principal.kind === 'owner')
  }
  function requireLocal(ctx: CallContext) {
    if (!local(ctx)) throw new KernelError('forbidden', '仅限本机所有者使用 Colab')
  }
  function enabled(ctx: CallContext) {
    requireLocal(ctx)
    if (!machinePreferences().remoteMachines || !prefs.value.colab) throw new KernelError('unavailable', '请先添加 Google Colab')
    if (changing || active) throw new KernelError('conflict', '请等待 Colab 任务结束')
  }
  /** Whether an earlier task may still hold its GPU, which the next one waits for; a damaged record cannot tell. */
  async function blocked(pending: string[]) {
    const records = await Promise.all(pending.map((id) => cli.status(id).catch(() => null)))
    return records.some((record) => record !== null)
  }
  async function status(ctx: CallContext, probe = true): Promise<ColabStatus> {
    const unconfigured: ColabStatus = { available: false, added: false, name: 'Google Colab', cli: 'unknown', pending: [], busy: false }
    if (!local(ctx)) return unconfigured
    const name = prefs.value.colab?.name
    const available = machinePreferences().remoteMachines
    if (!probe && !name) return { ...unconfigured, available }
    const [check, ids] = await Promise.all([probe ? cli.add() : undefined, cli.pending()])
    const pending = ids.filter((id) => id !== active)
    return {
      available,
      added: name !== undefined,
      name: name ?? unconfigured.name,
      cli: !check ? 'unknown' : check.available ? check.authorization : check.version ? 'unsupported' : 'missing',
      ...(check?.version ? { version: check.version } : {}),
      ...(check?.reason ? { message: check.reason } : {}),
      pending,
      ...((await blocked(pending)) ? { blocked: true } : {}),
      busy: active !== undefined,
    }
  }

  return {
    colabStatus: (probe, ctx) => status(ctx, probe),
    async colabConfigure(name, ctx) {
      requireLocal(ctx)
      if (active || changing) throw new KernelError('conflict', '请等待 Colab 任务结束')
      changing = true
      try {
        const checked = await status(ctx)
        if (!name && checked.pending.length) throw new KernelError('conflict', '请先确认 GPU 已释放')
        if (name && (!checked.available || checked.cli === 'missing' || checked.cli === 'unsupported'))
          throw new KernelError('unavailable', checked.message ?? '请检查 Google Colab CLI')
        previews.clear()
        await prefs.update({ colab: name ? { name } : null })
        return { ...checked, added: !!name, name: name ?? 'Google Colab' }
      } finally {
        changing = false
      }
    },
    colabPreview(node, asset, ctx) {
      enabled(ctx)
      const session = current()
      const preview = colabPicture(session, node, asset)
      for (const [id, entry] of previews) if (entry.expires <= Date.now() || entry.client === ctx.client) previews.delete(id)
      if (previews.size >= 16) throw new KernelError('conflict', '请关闭多余的确认窗口')
      previews.set(preview.id, {
        preview: { ...preview },
        documentId: session.documentId,
        client: ctx.client,
        expires: Date.now() + 5 * 60_000,
      })
      return preview
    },
    colabGenerate(id, ctx) {
      enabled(ctx)
      const entry = previews.get(id)
      if (!entry || entry.client !== ctx.client) throw new KernelError('conflict', '请重新确认发送内容')
      previews.delete(id)
      const session = current()
      if (entry.expires <= Date.now() || entry.documentId !== session.documentId) throw new KernelError('conflict', '请重新确认发送内容')
      const job = confirmedJob(session, entry.preview)
      if (session.runs.states().some((r) => r.node === job.node && r.state !== 'failed'))
        throw new KernelError('conflict', '这张图片正在生成')
      const { asset, prompt, seed } = entry.preview
      session.runs.add(
        job.node,
        async (signal, progress) => {
          active = id
          const started = performance.now()
          try {
            if (await blocked(await cli.pending())) throw new KernelError('conflict', '请先确认上次任务的 GPU 已释放')
            progress({ fraction: 0.02, phase: '准备底图' })
            const input = await colabInput(session, asset)
            signal.throwIfAborted()
            if (!machinePreferences().remoteMachines || !prefs.value.colab || current() !== session)
              throw new KernelError('conflict', '项目或运行位置已更改')
            confirmedJob(session, entry.preview)
            const result = await cli.execute(id, input, { prompt, seed }, signal, progress)
            progress({ fraction: 0.95, phase: '保存图片' })
            const made = await colabResult(session, job, result.image, version, started)
            session.finishGeneration({ job, results: [made] }, signal)
          } finally {
            active = undefined
          }
        },
        lane,
      )
    },
    async colabRelease(id, ctx) {
      requireLocal(ctx)
      if (active || changing) throw new KernelError('conflict', '请等待 Colab 任务结束')
      changing = true
      try {
        if (!(await cli.pending()).includes(id)) throw new KernelError('not-found', '找不到待释放的任务')
        const released = await cli.release(id)
        if (released.phase !== 'released') throw new KernelError('unavailable', released.releaseError)
        return await status(ctx, false)
      } finally {
        changing = false
      }
    },
  }
}
