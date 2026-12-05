import type { Preferences } from '@picreation/kernel/shared/api'
import { Choice } from '../../canvas/controls'
import type { Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { Group, Setting, usePreferences } from './primitives'
import { ANIMATION_IDS, SETTINGS } from './settingsIndex'

export function Motion({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="外观">
        {/* The 2D canvas shows the stars on its own when the canvas is empty or the camera flies; the switch keeps them. */}
        <Setting
          store={store}
          id="sky"
          note={preferences.canvas2d ? '始终在画布后方显示星空。关闭时，星空只在画布为空和镜头远距离移动时出现。' : undefined}
        >
          <Switch
            checked={preferences.sky}
            label={preferences.canvas2d ? '星空背景：始终显示' : '星空背景'}
            onChange={(sky) => save({ sky })}
          />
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
              checked={!preferences.still.includes(id)}
              label={SETTINGS[`still.${id}`].label}
              onChange={(on) => save({ still: on ? preferences.still.filter((x) => x !== id) : [...preferences.still, id] })}
            />
          </Setting>
        ))}
      </Group>
    </>
  )
}
