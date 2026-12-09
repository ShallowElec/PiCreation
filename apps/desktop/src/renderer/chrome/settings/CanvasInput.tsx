import type { Preferences } from '@picreation/kernel/shared/api'
import { Choice } from '../../canvas/controls'
import type { Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { MotionOffSwitch } from './Motion'
import { Group, Setting, usePreferences } from './primitives'
import { SETTINGS } from './settingsIndex'

export function CanvasInput({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="鼠标与触控板">
        <Setting store={store} id="wheel">
          <Choice
            label={SETTINGS.wheel.label}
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
            label={SETTINGS.minimap.label}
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
          {preferences.motion === 'off' ? (
            <MotionOffSwitch label="3D 视图" then="聚焦为平面" />
          ) : (
            <Switch checked={preferences.depthView} label="3D 视图" onChange={(depthView) => save({ depthView })} />
          )}
        </Setting>
      </Group>
    </>
  )
}
