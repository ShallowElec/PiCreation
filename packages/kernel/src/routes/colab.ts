/** A personal account, shared by this desktop's projects but never by its remote clients. */
import { join } from 'node:path'
import { accountOf, originOf } from '../auth'
import { acquireGpu, checkStart } from '../colab/allocation'
import { ColabCli, ColabCommandError } from '../colab/cli'
import { colabLogin } from '../colab/login'
import { colabInput, colabPicture, colabResult, confirmedJob } from '../colab/picture'
import { ColabRuntime } from '../colab/runtime'
import { computeRefusal, runCompute, targetOf } from '../computeTarget'
import type { KernelParts } from '../parts'
import { within } from '../processes'
import { RunFailure, type Run } from '../runs'
import type { Session } from '../session'
import {
  COLAB_LANE,
  COLAB_URL,
  type ColabAccount,
  type ColabPending,
  type ColabPreview,
  type ColabStatus,
  type colabCalls,
} from '../shared/calls/colab'
import { worded } from '../shared/reason'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import type { Spend } from '../spend'

interface PendingPreview {
  preview: ColabPreview
  binding: ColabRuntime['binding']
  account?: string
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
    asks,
    emit,
    prefs,
    dataDir,
    logs,
    machinePreferences,
    spend,
    version,
  }: Pick<KernelParts, 'current' | 'asks' | 'emit' | 'prefs' | 'dataDir' | 'logs' | 'machinePreferences' | 'spend' | 'version'>,
  desktop: boolean,
) {
  const changed = () => emit('colab', null)
  const cli = new ColabCli({ dataDir: join(dataDir, 'colab'), log: (message) => logs.add('kernel', 'warn', message), changed })
  const previews = new Map<string, PendingPreview>()
  let active: { id: string; node: string; session: Session; done: Promise<void>; preparing: boolean } | undefined
  let account: ColabAccount | undefined
  let loginNeeded = false
  let changing = false
  const moves = new Set<string>()
  const closing = new AbortController()
  const runtime = new ColabRuntime(cli, changed, configured, cancelTask)
  const busy = () => active !== undefined || runtime.busy
  async function cancelTask() {
    const task = active
    if (!task) return
    task.session.runs.cancel(task.node)
    await task.done
  }

  function local(ctx: CallContext) {
    return desktop && !ctx.remote && (!ctx.principal || ctx.principal.kind === 'owner' || ctx.agent !== undefined)
  }
  function requireLocal(ctx: CallContext) {
    if (!local(ctx)) throw new KernelError('forbidden', '仅限本机所有者使用 Colab')
  }
  function configured() {
    closing.signal.throwIfAborted()
    if (!machinePreferences().remoteMachines || !prefs.value.colab) throw new KernelError('unavailable', '请先添加 Google Colab')
  }
  function canStart() {
    configured()
    if (moves.size) throw new KernelError('conflict', '正在切换服务器，无法申请 Colab GPU')
  }
  function enabled(ctx: CallContext) {
    requireLocal(ctx)
    canStart()
    if (changing || busy()) throw new KernelError('conflict', '请等待 Colab 任务结束')
    if (ctx.agent && runtime.binding && !runtime.binding.vm.owned) throw new KernelError('forbidden', '外部虚拟机仅限本机所有者使用')
  }
  function owner(ctx: CallContext) {
    requireLocal(ctx)
    if (ctx.agent) throw new KernelError('forbidden', '请由本机所有者管理 Colab 账号和虚拟机')
  }
  function signedOut(error: unknown) {
    if (error instanceof ColabCommandError && error.failure === 'login') {
      account = undefined
      loginNeeded = true
      changed()
    }
  }
  async function inspect() {
    const info = await cli.inspect(closing.signal)
    if (runtime.binding && runtime.binding.account !== info.email) throw new KernelError('conflict', '请切回绑定虚拟机时的 Google 账号')
    account = info
    loginNeeded = false
    return info
  }
  async function manage(ctx: CallContext, action: () => Promise<void>) {
    owner(ctx)
    if (changing || busy()) throw new KernelError('conflict', '请等待 Colab 任务结束')
    changing = true
    try {
      await action()
    } catch (error) {
      signedOut(error)
      throw error
    } finally {
      changing = false
      changed()
    }
    return status(ctx, false)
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
    const pending = left.status === 'fulfilled' ? left.value : []
    const uncertain = await blocked(pending)
    const held = runtime.held(active)
    const authorization = account ? 'ready' : loginNeeded ? 'login' : 'unknown'
    return {
      available: machinePreferences().remoteMachines,
      added: !!prefs.value.colab,
      name: prefs.value.colab?.name ?? name,
      cli: !check || check.available ? authorization : check.version ? 'unsupported' : 'missing',
      ...(!ctx.agent && account && { account }),
      ...(!ctx.agent && runtime.binding && { vm: runtime.binding.vm }),
      ...(runtime.waiting && { waiting: runtime.waiting }),
      ...(runtime.failure && { failure: runtime.failure }),
      ...(check?.version ? { version: check.version } : {}),
      ...(check?.reason ? { message: check.reason } : {}),
      ...(check?.detail ? { detail: check.detail } : {}),
      pending,
      ...(left.status === 'rejected' ? { unread: worded(left.reason), blocked: true } : {}),
      ...(uncertain && { blocked: true }),
      held,
      busy: busy(),
    }
  }

  const handlers: Handlers<typeof colabCalls> = {
    colabStatus: (probe, ctx) => status(ctx, probe),
    colabLogin(ctx) {
      return manage(ctx, async () => {
        if (!ctx.client || !machinePreferences().remoteMachines) throw new KernelError('forbidden', '请在本机的远程机器页面登录')
        if (runtime.binding) throw new KernelError('conflict', '请先释放或解绑虚拟机')
        const check = await cli.add(closing.signal)
        if (!check.available) throw new KernelError('unavailable', check.reason ?? '请检查 Google Colab CLI')
        await colabLogin(async (url, signal) => {
          const answer = await asks.ask(
            {
              title: '登录 Google Colab',
              message:
                '官方 CLI 会请求个人资料、邮箱、Colab、Google Cloud 和指定的云端硬盘文件权限。请在浏览器核对后，将一次性授权码填在这里。凭据由本机 CLI 管理。',
              origin: { kind: 'login', label: 'Google Colab' },
              details: [{ type: 'link', url, label: '在浏览器中登录 Google' }],
              fields: { code: { type: 'secret', title: '一次性授权码' } },
              accept: '完成登录',
              scope: 'admin',
              account: accountOf(ctx.principal),
              client: ctx.client,
            },
            signal,
          )
          if (answer.action !== 'accept') throw new KernelError('refused', '已取消 Google 登录')
          return String(answer.values['code'])
        }, closing.signal)
        await inspect()
        if (machinePreferences().remoteMachines && !prefs.value.colab) await prefs.update({ colab: { name: 'Google Colab' } })
      })
    },
    colabRefresh(ctx) {
      return manage(ctx, async () => {
        if (!machinePreferences().remoteMachines) throw new KernelError('unavailable', '请先启用远程机器')
        const info = await inspect()
        const vm = runtime.binding?.vm
        if (vm && !vm.owned && !info.sessions.some((s) => s.id === vm.id)) {
          runtime.detach()
          runtime.failure = '已绑定的 Colab 虚拟机已失效，请重新选择'
        }
      })
    },
    colabBind(id, ctx) {
      return manage(ctx, async () => {
        if (id === null) return runtime.detach()
        configured()
        if (runtime.binding) throw new KernelError('conflict', '请先释放或解绑当前虚拟机')
        if (await blocked(await cli.pending())) throw new KernelError('conflict', '请先确认上次任务的 GPU 已释放')
        const info = await inspect()
        const session = info.sessions.find((s) => s.id === id)
        if (!session) throw new KernelError('not-found', '这台虚拟机已失效，请刷新后重新选择')
        configured()
        runtime.borrow(session, info.email)
      })
    },
    colabReserve(plan, ctx) {
      return manage(ctx, async () => {
        canStart()
        checkStart(plan)
        if (runtime.binding) throw new KernelError('conflict', '请先释放或解绑当前虚拟机')
        await runtime.reserve(plan, async (signal) => {
          if (await blocked(await cli.pending())) throw new KernelError('conflict', '请先确认上次任务的 GPU 已释放')
          signal.throwIfAborted()
          const email = account?.email ?? (await cli.account(signal))
          signal.throwIfAborted()
          await spend.run({
            ...originOf(ctx.principal),
            kind: 'spend',
            title: `预约 Google Colab ${plan.gpu}`,
            client: ctx.client,
            estimate: async () => [],
            spend: async () => {
              signal.throwIfAborted()
              configured()
              checkStart(plan)
              return []
            },
          })
          return email
        })
      })
    },
    async colabConfigure(name, ctx) {
      requireLocal(ctx)
      if (changing || busy() || runtime.binding) throw new KernelError('conflict', '请先结束 Colab 任务并释放或解绑虚拟机')
      changing = true
      try {
        const checked = await status(ctx)
        if (!name && (checked.pending.length || checked.unread || checked.held.length))
          throw new KernelError('conflict', '请先确认 GPU 已释放')
        if (name && (!checked.available || checked.cli === 'missing' || checked.cli === 'unsupported'))
          throw new KernelError('unavailable', checked.message ?? '请检查 Google Colab CLI', { detail: checked.detail })
        previews.clear()
        await prefs.update({ colab: name ? { name } : null })
        if (!name) {
          account = undefined
          runtime.failure = undefined
        }
        changed()
        return status(ctx, false)
      } finally {
        changing = false
      }
    },
    colabPreview(node, asset, plan, ctx) {
      enabled(ctx)
      if (plan) {
        if (runtime.binding) throw new KernelError('conflict', '已绑定虚拟机，请重新确认')
        checkStart(plan)
      }
      const session = current()
      const preview = colabPicture(session, node, asset)
      if (plan) preview.plan = plan
      if (runtime.binding) preview.vm = { ...runtime.binding.vm }
      for (const [id, entry] of previews)
        if (entry.expires <= Date.now() || (entry.client === ctx.client && entry.agent === ctx.agent?.actor)) previews.delete(id)
      if (previews.size >= 16) throw new KernelError('conflict', '请关闭多余的确认窗口')
      previews.set(preview.id, {
        preview: { ...preview, plan: plan && { ...plan }, vm: preview.vm && { ...preview.vm } },
        binding: runtime.binding,
        account: runtime.binding?.account ?? account?.email,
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
          entry.binding !== runtime.binding ||
          current() !== session
        )
          throw new KernelError('conflict', '请重新确认发送内容')
        return entry
      }
      const entry = pending()
      const job = confirmedJob(session, entry.preview)
      const { asset, prompt, seed, plan, vm } = entry.preview
      const gpu = vm?.gpu ?? plan?.gpu ?? 'T4'
      const limits = ctx.agent && runCompute.getStore()
      const run: Run = async (signal, progress) => {
        const finished = Promise.withResolvers<void>()
        const task = { id, node: job.node, session, done: finished.promise, preparing: !vm }
        active = task
        runtime.using(true)
        let started = performance.now()
        const check = () => {
          signal.throwIfAborted()
          configured()
          if (current() !== session || runtime.binding !== entry.binding) throw new KernelError('conflict', '项目或运行位置已更改')
          confirmedJob(session, entry.preview)
          const target = targetOf(limits)
          if (target && target !== 'cloud') throw computeRefusal(target)
        }
        try {
          if (await blocked(await cli.pending())) throw new KernelError('conflict', '请先确认上次任务的 GPU 已释放')
          check()
          const email = entry.account ?? (plan ? await cli.account(signal) : undefined)
          let input: Uint8Array | undefined
          const execute = async (deadline?: () => void, allocated?: () => void) => {
            check()
            started = performance.now()
            if (!input) {
              progress({ fraction: 0.02, phase: '准备底图' })
              input = await colabInput(session, asset)
            }
            const valid = () => {
              deadline?.()
              check()
            }
            valid()
            task.preparing = false
            return cli.execute(id, input, { prompt, seed }, signal, progress, { gpu, account: email, vm, check: valid, allocated })
          }
          const image = plan
            ? await acquireGpu(
                id,
                'task',
                plan,
                signal,
                (state) => {
                  runtime.show(state)
                  if (state?.nextAt) progress({ fraction: 0, phase: state.attempt ? `等待 ${gpu} · 暂无空闲 GPU` : `等待定时申请 ${gpu}` })
                },
                execute,
              )
            : await execute()
          progress({ fraction: 0.95, phase: '保存图片' })
          const made = await colabResult(session, job, image, version, started, gpu)
          signal.throwIfAborted()
          session.finishGeneration({ job, results: [made] })
        } catch (error) {
          signedOut(error)
          if (!(error instanceof ColabCommandError && (error.failure === 'busy' || error.failure === 'terms'))) throw error
          throw new RunFailure(error.message, { fixes: [{ label: '打开 Colab', action: { kind: 'link', url: COLAB_URL } }] })
        } finally {
          active = undefined
          runtime.using(false)
          finished.resolve()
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
          if (plan) checkStart(plan)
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
      if (active?.id === id) await cancelTask()
      await runtime.release(id)
      return status(ctx, false)
    },
    async colabEnded(id, ctx) {
      requireLocal(ctx)
      if (active?.id === id || runtime.held(active).some((gpu) => gpu.id === id)) throw new KernelError('conflict', '请等待 Colab 任务结束')
      await cli.ended(id)
      return status(ctx, false)
    },
  }
  function stop() {
    if (active) active.session.runs.cancel(active.node)
    return runtime.stop()
  }
  return {
    handlers,
    move(id: string, moving: boolean) {
      // Two server connections can overlap. Finishing the older one must not reopen the gate.
      if (moving) {
        moves.add(id)
        previews.clear()
      } else moves.delete(id)
    },
    preferencesChanged() {
      if (!machinePreferences().remoteMachines) void stop()
    },
    closing() {
      closing.abort()
      void stop()
    },
    close() {
      closing.abort()
      return within(Promise.all([stop(), cli.settled()]), CLOSE_MS)
    },
  }
}
