import { holds, useStore, type Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { About } from './About'
import { LocalConnection } from './LocalConnection'
import { Group, Setting, usePreferences } from './primitives'
import { Remote } from './Remote'
import { Storage } from './Storage'

/**
 * 通用: the app and its updates, where projects go, the kernel's port on this machine, remote access, and remote
 * machines. A page that may not manage sees only the app's version, as the others change the machine.
 */
export function General({ store }: { store: Store }) {
  const manage = useStore(store, (s) => holds(s, 'manage'))
  return (
    <>
      <About store={store} />
      {manage && <Storage store={store} />}
      {manage && <LocalConnection />}
      {manage && <Remote />}
      {manage && <RemoteCompute store={store} />}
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
