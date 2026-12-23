import type { KernelParts } from '../parts'
import type { componentsCalls } from '../shared/calls/components'
import { KernelError, type Handlers } from '../shared/rpc'

export function componentsRoutes({ components, feedback }: KernelParts): Handlers<typeof componentsCalls> {
  const known = (id: string) => {
    const found = components.list().find((c) => c.id === id)
    if (!found) throw new KernelError('not-found', `没有叫 ${id} 的组件`)
    return found.id
  }
  return {
    // A component installed as a prerequisite belongs to the enclosing environment build or runtime start.
    componentInstall: (id) => components.install(known(id), feedback.onFailure('install_failed')),
    componentRemove: (id) => components.remove(known(id)),
    async componentCheck() {
      await components.detect()
      await components.check()
    },
  }
}
