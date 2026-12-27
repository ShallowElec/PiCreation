import { accountOf, namedAccount, originOf } from '../auth'
import type { KernelParts } from '../parts'
import type { machinesCalls } from '../shared/calls/machines'
import { KernelError, type Handlers } from '../shared/rpc'

export function machinesRoutes({
  machines,
  adding,
  machineModels,
  serving,
  tunnels,
}: Pick<KernelParts, 'machines' | 'adding' | 'machineModels' | 'serving' | 'tunnels'>): Handlers<typeof machinesCalls> {
  return {
    machinesList: () => ({ keyProtection: machines.keyProtection, machines: machines.list() }),
    machinesAdd: (machine) => machines.add(machine),
    machinesRemove: (id) => machines.remove(id),
    machinesRename: (id, name) => machines.rename(id, name),
    machinesConnect: (id, ctx) =>
      machines.connect(id, ctx.agent ?? { ...originOf(ctx.principal), ...(ctx.client === undefined ? {} : { client: ctx.client }) }),
    machinesDisconnect: (id) => machines.disconnect(id),
    machineConfirmStopped: (id, startedAt, ctx) => {
      if (ctx.remote || ctx.agent || ctx.principal?.acting || (ctx.principal && ctx.principal.kind !== 'owner'))
        throw new KernelError('forbidden', '只有本机所有者能确认机器已在平台停机')
      return machines.confirmStopped(id, startedAt)
    },
    machineParse: (command) => adding.parse(command),
    machineScan: (target) => adding.scan(target),
    machineTrust: (draft, password) => adding.trust(draft, password),
    machineProbe: (draft) => adding.probe(draft),
    machineInstall: (draft, options, ctx) => adding.install(draft, options, ctx.approvedConnection),
    machineDownload: (machine, model, ctx) => machineModels.download(machine, model, namedAccount(ctx.principal), ctx.transfer),
    machineUpload: (machine, model, ctx) => machineModels.upload(machine, model, accountOf(ctx.principal), ctx.transfer),
    machineSettings: (machine, changes) => machines.settings(machine, changes),
    machineKeep: (machine, minutes) => machines.keep(machine, minutes),
    machineShutdown: (machine) => machines.shutdown(machine),
    machineJobs: (machine) => machines.machine(machine).jobs(),
    machineRestartEngine: (machine) => machines.machine(machine).restartEngine(),
    machineServe: (machine, options) => serving.open(machine, options),
    machineOwnerInvite: (machine) => serving.ownerInvite(machine),
    machineServerUpdate: (machine) => serving.update(machine),
    // A kernel on a server, through its gateway, makes it there as the worker's admin (`serverAdmin.ts`), before this is reached.
    serverWorker: () => Promise.reject(new KernelError('unavailable', '这个项目不在服务器上，无法管理服务器')),
    sshTunnel: (server, local) => {
      adding.release(server.alias)
      return tunnels.open(server, local)
    },
    sshTunnelClose: (alias) => tunnels.close(alias),
    sshTunnelCheck: (alias) => tunnels.check(alias),
  }
}
