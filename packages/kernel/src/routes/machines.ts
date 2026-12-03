import type { KernelParts } from '../parts'
import type { machinesCalls } from '../shared/calls/machines'
import type { Handlers } from '../shared/rpc'

export function machinesRoutes({ machines }: KernelParts): Handlers<typeof machinesCalls> {
  return {
    machinesList: () => machines.list(),
    machinesAdd: (machine) => machines.add(machine),
    machinesRemove: (id) => machines.remove(id),
    machinesRename: (id, name) => machines.rename(id, name),
    machinesConnect: (id, takeOver) => machines.connect(id, takeOver),
    machinesDisconnect: (id) => machines.disconnect(id),
  }
}
