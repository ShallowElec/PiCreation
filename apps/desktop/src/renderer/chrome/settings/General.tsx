import { holds, useStore, type Store } from '../../store'
import { CollaborationSettings } from '../../collaboration/Collaboration'
import { Switch } from '../../ui/inputs'
import { About } from './About'
import { LocalConnection } from './LocalConnection'
import { Group, Setting, usePreferences } from './primitives'
import { Remote } from './Remote'
import { Storage } from './Storage'

/**
 * 通用: the app and its updates, where projects go, the kernel's port on this machine, remote access, and remote
 * machines. Where projects go is the person's own (`own`); the others change the machine (`admin`). A page with
 * neither sees only the app's version. A server's page has no port on this machine to set and no remote access: both
 * are of this computer's own kernel, which the server's page does not run on, so they are left out rather than marked
 * unavailable. The server is reached through its gateway, and a person adds a device of theirs in 我的设备.
 */
export function General({ store }: { store: Store }) {
  const own = useStore(store, (s) => holds(s, 'own'))
  const admin = useStore(store, (s) => holds(s, 'admin'))
  const server = useStore(store, (s) => s.server !== undefined)
  return (
    <>
      <About store={store} />
      {own && <Storage store={store} />}
      {/* Keep this deep link above the remote settings that are inserted after their IPC replies. */}
      <CollaborationSettings store={store} />
      {admin && !server && <LocalConnection />}
      {admin && !server && <Remote store={store} />}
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
