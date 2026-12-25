import type { KernelParts } from '../parts'
import type { componentsCalls } from '../shared/calls/components'
import { KernelError, type Handlers } from '../shared/rpc'

export function componentsRoutes({ components }: Pick<KernelParts, 'components'>): Handlers<typeof componentsCalls> {
  const known = (id: string) => {
    const found = components.list().find((c) => c.id === id)
    if (!found) throw new KernelError('not-found', `没有叫 ${id} 的组件`)
    return found.id
  }
  return {
    componentInstall: (id) => components.install(known(id)),
    componentRemove: (id) => components.remove(known(id)),
    async componentCheck() {
      await components.detect()
      await components.check()
    },
  }
}
