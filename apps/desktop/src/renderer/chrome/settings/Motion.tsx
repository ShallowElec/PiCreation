import type { Preferences } from '@picreation/kernel/shared/api'
import { Choice } from '../../canvas/controls'
import type { Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { Unavailable } from '../../ui/labels'
import { Group, Setting, usePreferences } from './primitives'
import { ANIMATION_IDS, SETTINGS } from './settingsIndex'

/**
 * A switch for something that moves, while the speed is off: greyed in place and shown off, since nothing moves whatever
 * it says, with a tip that the speed is off and, as `then`, what follows from it. Turned on again, the speed gives the
 * switch back as it was set.
 */
export const MotionOffSwitch = ({ label, then }: { label: string; then?: string }) => (
  <Unavailable look="ui-switch" reason="off" label={label} why={then ? `动画速度已关闭，${then}` : '动画速度已关闭'}>
    <span className="ui-switch-thumb" />
  </Unavailable>
)

export function Motion({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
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
            label={SETTINGS.motion.label}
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
            {off ? (
              <MotionOffSwitch label={SETTINGS[`still.${id}`].label} />
            ) : (
              <Switch
                checked={!preferences.still.includes(id)}
                label={SETTINGS[`still.${id}`].label}
                onChange={(on) => save({ still: on ? preferences.still.filter((x) => x !== id) : [...preferences.still, id] })}
              />
            )}
          </Setting>
        ))}
      </Group>
    </>
  )
}
