import type { Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { Group, Setting, usePreferences } from './primitives'

export function Labs({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <Group title="画布">
      <Setting store={store} id="canvas2d">
        <Switch checked={preferences.canvas2d} label="二维画布" onChange={(canvas2d) => save({ canvas2d })} />
      </Setting>
    </Group>
  )
}
