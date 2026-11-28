import type { KernelParts } from '../parts'
import type { backendsCalls } from '../shared/calls/backends'
import type { Handlers } from '../shared/rpc'

export function backendsRoutes({ backends, prefs }: KernelParts): Handlers<typeof backendsCalls> {
  return {
    async useBackend(id) {
      backends.use(id)
      await prefs.update({ backend: id })
    },
    checkKey: (id) => backends.checkKey(id),
    async setEngineUpdate(id, policy) {
      const { [id]: _was, ...others } = prefs.value.engineUpdates ?? {}
      // `notify` is what a backend does unless told otherwise, so it is kept as no entry.
      await prefs.update({ engineUpdates: policy === 'notify' ? others : { ...others, [id]: policy } })
      backends.updatePolicyChanged(id)
    },
    libraryCall: (method, args, backend) => backends.libraryCall(method, args, backend),
  }
}
