import type { KernelParts } from '../parts'
import type { machinesCalls } from '../shared/calls/machines'
import type { Handlers } from '../shared/rpc'

export function machinesRoutes({ machines, adding, machineModels }: KernelParts): Handlers<typeof machinesCalls> {
  return {
    machinesList: () => ({ keyProtection: machines.keyProtection, machines: machines.list() }),
    machinesAdd: (machine) => machines.add(machine),
    machinesRemove: (id) => machines.remove(id),
    machinesRename: (id, name) => machines.rename(id, name),
    machinesConnect: (id, takeOver, ctx) => machines.connect(id, takeOver, ctx.client),
    machinesDisconnect: (id) => machines.disconnect(id),
    machineParse: (command) => adding.parse(command),
    machineScan: (target) => adding.scan(target),
    machineTrust: (draft, password) => adding.trust(draft, password),
    machineProbe: (draft) => adding.probe(draft),
    machineInstall: (draft, options) => adding.install(draft, options),
    machineDownload: (machine, model) => machineModels.download(machine, model),
    machineUpload: (machine, model) => machineModels.upload(machine, model),
    machineSettings: (machine, changes) => machines.settings(machine, changes),
    machineKeep: (machine, minutes) => machines.keep(machine, minutes),
    machineShutdown: (machine) => machines.shutdown(machine),
  }
}
