import type { KernelParts } from '../parts'
import type { backendsCalls } from '../shared/calls/backends'
import type { Handlers } from '../shared/rpc'

export function backendsRoutes({ backends, prefs }: KernelParts): Handlers<typeof backendsCalls> {
  return {
    async useBackend(id) {
      backends.use(id)
      await prefs.update({ backend: id })
    },
    balance: () => backends.balance(),
    libraryCall: (method, args) => backends.libraryCall(method, args),
  }
}
