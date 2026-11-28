import { holds, useStore, type Store } from '../../store'
import { About } from './About'
import { Remote } from './Remote'
import { Storage } from './Storage'

/**
 * 通用: the app and its updates, where projects go, and remote access. A page that may not manage sees only the app's
 * version, as the others change the machine.
 */
export function General({ store }: { store: Store }) {
  const manage = useStore(store, (s) => holds(s, 'manage'))
  return (
    <>
      <About store={store} />
      {manage && <Storage store={store} />}
      {manage && <Remote />}
    </>
  )
}
