import { namedAccount, originOf, requireScope } from '../auth'
import type { Contributions } from '../contributions'
import type { GpuArbiter } from '../gpu/arbiter'
import type { GpuMonitor } from '../gpu/monitor'
import type { MachineModels } from '../machines/models'
import type { PluginManager } from '../pluginManager'
import type { PythonEnvs } from '../pythonEnvs'
import type { RunQueue } from '../runs'
import type { Session } from '../session'
import type { runtimesCalls } from '../shared/calls/runtimes'
import { KernelError, type Handlers, type WorkerCalls } from '../shared/rpc'
import type { SpendGate } from '../spend'

interface MachineParts {
  envs: Pick<PythonEnvs, 'list' | 'install' | 'cancel' | 'remove' | 'repair' | 'rollback'>
  contributions: Pick<Contributions, 'get'>
  gpuArbiter: Pick<GpuArbiter, 'free'>
  gpuMonitor: Pick<GpuMonitor, 'state'>
}

export function machineRuntimesRoutes({
  envs,
  contributions,
  gpuArbiter,
  gpuMonitor,
}: MachineParts): Handlers<WorkerCalls<typeof runtimesCalls>> {
  const known = (plugin: string, id: string) => {
    const info = envs.list().find((e) => e.plugin === plugin && e.id === id)
    if (!info) throw new KernelError('not-found', `没有 ${plugin} 的运行环境 ${id}`)
    return info
  }
  // A turned-off plugin's environments stay listed so that they can be removed; building one is for a plugin that runs.
  const buildable = (plugin: string, id: string) => {
    const { name } = known(plugin, id)
    if (!contributions.get('pythonEnvs', plugin, id)?.enabled) throw new KernelError('refused', `「${name}」的插件已停用，启用后才能安装`)
  }
  return {
    envInstall: (plugin, id) => {
      buildable(plugin, id)
      return envs.install(plugin, id)
    },
    envCancel: (plugin, id) => {
      known(plugin, id)
      envs.cancel(plugin, id)
    },
    envRemove: (plugin, id) => {
      known(plugin, id)
      return envs.remove(plugin, id)
    },
    envRepair: (plugin, id) => {
      buildable(plugin, id)
      return envs.repair(plugin, id)
    },
    envRollback: (plugin, id) => {
      known(plugin, id)
      return envs.rollback(plugin, id)
    },
    // Only what `gpu` lists: no page can have the kernel stop the programs of a plugin that holds nothing.
    gpuFree: (plugin) => {
      if (!gpuMonitor.state().holders.some((h) => h.plugin === plugin)) throw new KernelError('not-found', `${plugin} 没有占用显卡`)
      return gpuArbiter.free(plugin)
    },
  }
}

interface FixParts {
  current(): { runs: Pick<RunQueue, 'fix'>; execute: Session['execute'] }
  gpuArbiter?: Pick<GpuArbiter, 'free'>
  plugins: Pick<PluginManager, 'saveSetting'>
  spend: Pick<SpendGate, 'run'>
  machineModels: Pick<MachineModels, 'download'>
}

export function runtimesRoutes(parts: MachineParts & FixParts): Handlers<typeof runtimesCalls> {
  return { ...machineRuntimesRoutes(parts), ...fixRoutes(parts) }
}

export function fixRoutes({
  current,
  gpuArbiter,
  plugins,
  spend,
  machineModels,
}: FixParts): Pick<Handlers<typeof runtimesCalls>, 'applyFix'> {
  return {
    // The action is the one the kernel stored with the failure: the page names it only by its place in the list.
    applyFix: async (node, index, said, ctx) => {
      const session = current()
      const failed = session.runs.fix(node, index)
      if (!failed) throw new KernelError('not-found', '这个修复已经不能用了')
      const { fix, ...run } = failed
      const { action } = fix
      requireScope(ctx.principal, action.kind === 'recipe' ? 'edit' : 'admin')
      if (ctx.transfer && action.kind !== 'machineDownload') throw new KernelError('conflict', '这个修复已经不能用了')
      // The model takes a while to get there, so the run is not tried again now; the download shows in the list.
      if (action.kind === 'machineDownload') {
        if (ctx.agent && !ctx.transfer) throw new KernelError('conflict', '这个修复已经不能用了')
        return void (await machineModels.download(
          action.machine,
          action.model,
          namedAccount(ctx.principal),
          ...(ctx.transfer ? [ctx.transfer] : []),
        ))
      }
      if (action.kind === 'machineCard') throw new KernelError('refused', '在「引擎与平台」的这台机器上修复')
      if (action.kind === 'link') throw new KernelError('refused', `请在浏览器中打开 ${action.url}`)
      if (action.kind === 'free') {
        if (!gpuArbiter) throw new KernelError('unavailable', '服务器的运行环境由所有者管理')
        await gpuArbiter.free(action.plugin)
      } else if (action.kind === 'setting') await plugins.saveSetting(action.plugin, action.setting, action.value)
      else {
        const outcome = session.execute({ command: 'image.setRecipe', args: { id: node, recipe: action.recipe } }, ctx.principal)
        if (!outcome.ok) throw new KernelError('refused', outcome.message)
      }
      const request = {
        ...run,
        nodes: [node],
        ...(said?.price && { prices: { [node]: said.price } }),
        ...(said?.steps && { shown: { [node]: said.steps } }),
      }
      if (ctx.agent) await ctx.agent.spend(request)
      else await spend.run({ ...request, ...originOf(ctx.principal), client: ctx.client })
    },
  }
}
