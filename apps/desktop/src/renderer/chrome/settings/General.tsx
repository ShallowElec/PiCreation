import { holds, useStore, type Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { About } from './About'
import { LocalConnection } from './LocalConnection'
import { Group, Setting, usePreferences } from './primitives'
import { Remote } from './Remote'
import { Storage } from './Storage'

/**
 * 通用: the app and its updates, where projects go, the kernel's port on this machine, remote access, and remote
 * machines. Where projects go is the person's own (`own`); the others change the machine (`admin`). A page with
 * neither sees only the app's version. A server's page has no port on this machine to set: the port is of this
 * computer's own kernel, which the server's page does not run on, so it is left out rather than marked unavailable.
 */
export function General({ store }: { store: Store }) {
  const own = useStore(store, (s) => holds(s, 'own'))
  const admin = useStore(store, (s) => holds(s, 'admin'))
  const server = useStore(store, (s) => s.server !== undefined)
  return (
    <>
      <About store={store} />
      {own && <Storage store={store} />}
      {admin && !server && <LocalConnection />}
      {admin && <Remote />}
      {admin && <RemoteCompute store={store} />}
    </>
  )
}

/** Remote machines are on by default; the switch stays so a person who has none can hide them from the canvas and agent. */
function RemoteCompute({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <Group title="远程算力">
      <Setting store={store} id="remoteMachines">
        <Switch checked={preferences.remoteMachines} label="远程机器" onChange={(remoteMachines) => save({ remoteMachines })} />
      </Setting>
    </Group>
  )
}
