import { accountOf, refusal, requireScope } from '../auth'
import type { KernelParts } from '../parts'
import type { backendsCalls } from '../shared/calls/backends'
import type { Handlers } from '../shared/rpc'

export function backendsRoutes({ backends, carried, prefs, serverLibrary }: KernelParts): Handlers<typeof backendsCalls> {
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
      // On a server, a person who does not manage it asks for a model its engines offer, as for one found in 发现; the
      // rest of what is done to a library, and everything elsewhere, is the machine's owner's.
      const [item] = args
      if (serverLibrary && method === 'download' && typeof item === 'string' && refusal(ctx.principal, 'admin'))
        return serverLibrary(item, backend, ctx.principal)
      requireScope(ctx.principal, 'admin')
      // Recorded first: once the backend stops listing it, the open project would have it read back in.
      if (method === 'remove' && typeof item === 'string') await carried.remove(backend, item)
      return backends.libraryCall(method, args, backend)
    },
  }
}
