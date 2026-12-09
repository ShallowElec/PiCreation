import type { Preferences } from '@picreation/kernel/shared/api'
import { Choice } from '../../canvas/controls'
import type { Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { Group, Setting, usePreferences } from './primitives'
import { ANIMATION_IDS, SETTINGS } from './settingsIndex'

/** Why the animations' own switches are greyed out: with the speed off, none of them moves, whatever they say. */
export const MOTION_OFF = '动画速度已关闭'

export function Motion({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  // Shown off rather than as set, which they go back to once the speed is on again.
  const off = preferences.motion === 'off'
  return (
    <>
      <Group title="外观">
        <Setting store={store} id="sky">
          <Switch checked={preferences.sky} label={SETTINGS.sky.label} onChange={(on) => save({ sky: on })} />
        </Setting>
      </Group>
      <Group title="动画">
        <Setting store={store} id="motion">
          <Choice
            value={preferences.motion}
            options={[
              { value: 'system', label: '跟随系统' },
              { value: 'slow', label: '慢' },
              { value: 'normal', label: '标准' },
              { value: 'fast', label: '快' },
              { value: 'off', label: '关闭' },
            ]}
            onChange={(motion) => save({ motion: motion as Preferences['motion'] })}
          />
        </Setting>
      </Group>
      <Group title="动画效果" note="可单独关闭以下任一动画。">
        {ANIMATION_IDS.map((id) => (
          <Setting key={id} store={store} id={`still.${id}`}>
            <Switch
              checked={!off && !preferences.still.includes(id)}
              label={SETTINGS[`still.${id}`].label}
              disabled={off}
              tip={off ? MOTION_OFF : undefined}
              onChange={(on) => save({ still: on ? preferences.still.filter((x) => x !== id) : [...preferences.still, id] })}
            />
          </Setting>
        ))}
      </Group>
    </>
  )
}
