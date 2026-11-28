import type { AnimationId, Preferences } from '@picreation/kernel/shared/api'
import { Choice } from '../../canvas/controls'
import type { Store } from '../../store'
import { Group, ON_OFF, Row, SHOW_HIDE, usePreferences } from './primitives'

const ANIMATIONS: { id: AnimationId; label: string; note: string }[] = [
  { id: 'glide', label: '镜头移动', note: '缩放、定位以及打开或收起图片时，镜头平滑过渡。' },
  { id: 'coast', label: '平移惯性', note: '拖动画布并松开后，画布沿原速度继续滑行一段距离。' },
  { id: 'flight', label: '卡片抽出', note: '在三维视图中，细节卡片从卡片堆中抽出与放回。' },
  { id: 'develop', label: '画面显影', note: '新图片从星点噪声中逐渐显现。' },
  { id: 'unfold', label: '卡片展开', note: '导出与询问卡片、Agent 输入行和小地图从所在位置展开与收起。' },
  { id: 'place', label: '页面切换', note: '打开模型库、引擎与平台、插件或设置时，画布滑向一旁，页面从右侧滑入。' },
  { id: 'sparkle', label: '星光粒子', note: '界面元素移动时留下的细微光点。' },
]

export function Motion({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="外观">
        <Row label="星空背景" note="在画布后方显示缓慢闪烁的星空。">
          <Choice value={preferences.sky ? 'on' : 'off'} options={SHOW_HIDE} onChange={(v) => save({ sky: v === 'on' })} />
        </Row>
      </Group>
      <Group title="动画">
        <Row label="动画速度" note="选择“跟随系统”时，若系统设置为减少动态效果，则关闭全部动画。">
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
        </Row>
      </Group>
      <Group title="动画效果" note="可单独关闭以下任一动画。">
        {ANIMATIONS.map((a) => (
          <Row key={a.id} label={a.label} note={a.note}>
            <Choice
              value={preferences.still.includes(a.id) ? 'off' : 'on'}
              options={ON_OFF}
              onChange={(v) => save({ still: v === 'on' ? preferences.still.filter((x) => x !== a.id) : [...preferences.still, a.id] })}
            />
          </Row>
        ))}
      </Group>
    </>
  )
}
