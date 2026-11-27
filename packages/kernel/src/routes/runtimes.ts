import type { Contributions } from '../contributions'
import type { PythonEnvs } from '../pythonEnvs'
import type { runtimesCalls } from '../shared/calls/runtimes'
import { KernelError, type Handlers } from '../shared/rpc'

export function runtimesRoutes({
  envs,
  contributions,
}: {
  envs: Pick<PythonEnvs, 'list' | 'install' | 'cancel' | 'remove' | 'repair' | 'rollback'>
  contributions: Pick<Contributions, 'get'>
}): Handlers<typeof runtimesCalls> {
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
  }
}
