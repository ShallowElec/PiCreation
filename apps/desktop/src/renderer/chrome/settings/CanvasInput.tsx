import type { Preferences } from '@picreation/kernel/shared/api'
import { Choice } from '../../canvas/controls'
import type { Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { MOTION_OFF } from './Motion'
import { Group, Setting, usePreferences } from './primitives'

export function CanvasInput({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="鼠标与触控板">
        <Setting store={store} id="wheel">
          <Choice
            value={preferences.wheel}
            options={[
              { value: 'zoom', label: '缩放画布' },
              { value: 'pan', label: '平移画布' },
            ]}
            onChange={(wheel) => save({ wheel: wheel as Preferences['wheel'] })}
          />
        </Setting>
      </Group>
      <Group title="画布">
        <Setting store={store} id="minimap">
          <Choice
            value={preferences.minimap}
            options={[
              { value: 'auto', label: '自动' },
              { value: 'shown', label: '展开' },
              { value: 'hidden', label: '收起' },
            ]}
            onChange={(minimap) => save({ minimap: minimap as Preferences['minimap'] })}
          />
        </Setting>
        <Setting store={store} id="depthView">
          {/* Focus is flat while nothing moves (canvas/FocusScene.tsx), so the switch says so until the speed is on again. */}
          <Switch
            checked={preferences.depthView && preferences.motion !== 'off'}
            label="3D 视图"
            disabled={preferences.motion === 'off'}
            tip={preferences.motion === 'off' ? `${MOTION_OFF}，聚焦为平面` : undefined}
            onChange={(depthView) => save({ depthView })}
          />
        </Setting>
      </Group>
    </>
  )
}
