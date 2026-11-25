import type { KernelParts } from '../parts'
import type { modelsCalls } from '../shared/calls/models'
import type { Handlers } from '../shared/rpc'

export function modelsRoutes({ library }: KernelParts): Handlers<typeof modelsCalls> {
  return {
    importModels: (paths) => library.import(paths),
    forgetModels: (path) => library.forget(path),
    removeModel: (id) => library.remove(id),
    setModelCard: (id, card) => library.setCard(id, card),
    rescanModels: (tools) => library.rescan(tools === true),
  }
}
