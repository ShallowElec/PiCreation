import { holds, useStore, type Store } from '../../store'
import { About } from './About'
import { LocalConnection } from './LocalConnection'
import { Remote } from './Remote'
import { Storage } from './Storage'

/**
 * 通用: the app and its updates, where projects go, the kernel's port on this machine and remote access. A page that may
 * not manage sees only the app's version, as the others change the machine.
 */
export function General({ store }: { store: Store }) {
  const manage = useStore(store, (s) => holds(s, 'manage'))
  return (
    <>
      <About store={store} />
      {manage && <Storage store={store} />}
      {manage && <LocalConnection />}
      {manage && <Remote />}
    </>
  )
}
