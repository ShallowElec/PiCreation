import { accountOf, refusal, requireScope } from '../auth'
import { libraryAdmin } from '../modelLicences'
import type { KernelParts } from '../parts'
import type { backendsCalls } from '../shared/calls/backends'
import type { Handlers } from '../shared/rpc'

type MachineParts = Pick<KernelParts, 'backends' | 'prefs'>
type ProjectParts = Pick<KernelParts, 'carried' | 'serverLibrary'>

export function backendsRoutes(parts: MachineParts & ProjectParts): Handlers<typeof backendsCalls> {
  return machineBackendsRoutes(parts, parts)
}

export function machineBackendsRoutes({ backends, prefs }: MachineParts, project?: ProjectParts): Handlers<typeof backendsCalls> {
  const { carried, serverLibrary } = project ?? {}
  return {
    runOn: (model, backend, ctx) => backends.runOn(model, backend, accountOf(ctx.principal)),
    checkKey: (id, ctx) => backends.checkKey(id, accountOf(ctx.principal)),
    async setEngineUpdate(id, policy) {
      const { [id]: _was, ...others } = prefs.value.engineUpdates ?? {}
      // `notify` is what a backend does unless told otherwise, so it is kept as no entry.
      await prefs.update({ engineUpdates: policy === 'notify' ? others : { ...others, [id]: policy } })
      backends.updatePolicyChanged(id)
    },
    libraryCall: async (method, args, backend, ctx) => {
      // On a server, a person who does not manage it asks for a model its engines offer, as for one found in 获取模型; the
      // rest of what is done to a library, and everything elsewhere, is the machine's owner's.
      const [item] = args
      if (serverLibrary && method === 'download' && typeof item === 'string' && refusal(ctx.principal, 'admin'))
        return serverLibrary(item, backend, ctx.principal)
      requireScope(ctx.principal, 'admin')
      if (method === 'download') return libraryAdmin.run(accountOf(ctx.principal), () => backends.libraryCall(method, args, backend))
      if (!carried || method !== 'remove' || typeof item !== 'string' || backends.isEngineBuild(backend, item))
        return backends.libraryCall(method, args, backend)
      // Recorded first: once the backend stops listing it, the open project would have it read back in. A removal that
      // fails takes the record back, so a model the backend still has is brought back where it is later lost.
      const undo = await carried.remove(backend, item)
      try {
        return await backends.libraryCall(method, args, backend)
      } catch (error) {
        await undo()
        throw error
      }
    },
  }
}
