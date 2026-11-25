import type { Preferences } from '@picreation/kernel/shared/api'
import { Choice } from '../../canvas/controls'
import type { Store } from '../../store'
import { Group, ON_OFF, Row, SHOW_HIDE, usePreferences } from './primitives'

export function General({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="画布">
        <Row label="鼠标滚轮行为" note="触控板始终以双指滑动平移、双指捏合缩放；按住右键拖动始终平移画布。">
          <Choice
            value={preferences.wheel}
            options={[
              { value: 'zoom', label: '缩放画布' },
              { value: 'pan', label: '平移画布' },
            ]}
            onChange={(wheel) => save({ wheel: wheel as Preferences['wheel'] })}
          />
        </Row>
        <Row label="小地图" note="在右下角显示整个画布的缩略图，点击或拖动即可定位。">
          <Choice value={preferences.minimap ? 'on' : 'off'} options={SHOW_HIDE} onChange={(v) => save({ minimap: v === 'on' })} />
        </Row>
      </Group>
      <Group title="图片详情">
        <Row label="三维视图" note="开启时，打开图片后镜头倾斜，细节层展开为一叠卡片；关闭时，细节在配方栏下方按层展开。">
          <Choice value={preferences.depthView ? 'on' : 'off'} options={ON_OFF} onChange={(v) => save({ depthView: v === 'on' })} />
        </Row>
      </Group>
    </>
  )
}
