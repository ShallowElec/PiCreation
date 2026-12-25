import type { Preferences } from '@picreation/kernel/shared/api'
import { useEffect, useState } from 'react'
import { backgroundKey, isBackgroundImage, saveBackground, type CanvasBackground } from '../../background'
import { DEVICE_BACKGROUND_IMAGE_LIMIT } from '../../../shared/shell'
import { Choice } from '../../canvas/controls'
import { chooseFile } from '../../actions/files'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Unavailable } from '../../ui/labels'
import { BackgroundPreview } from '../../places/Backdrop'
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

async function chooseBackgroundImage(store: Store): Promise<void> {
  const account = backgroundKey(store.state.principal)
  const file = await chooseFile('.png,.jpg,.jpeg,.webp')
  if (!file) return
  if (file.size > DEVICE_BACKGROUND_IMAGE_LIMIT) {
    toast('背景图片不能超过 10 MB')
    return
  }
  if (!isBackgroundImage(file)) {
    toast('背景图片请使用 PNG、JPEG 或 WebP')
    return
  }
  try {
    const bitmap = await createImageBitmap(file)
    bitmap.close()
  } catch {
    toast('无法读取这张背景图片')
    return
  }
  // Keep bytes only. The local preference does not retain the file name or a handle to its folder.
  if (account !== backgroundKey(store.state.principal)) return
  saveBackground(store, { kind: 'image', image: file.slice(0, file.size, file.type) })
}

function Background({ store }: { store: Store }) {
  const background = useStore(store, (s) => s.background)
  const [brightness, setBrightness] = useState(background.brightness)
  useEffect(() => setBrightness(background.brightness), [background.brightness])
  const saveBrightness = () => brightness !== background.brightness && saveBackground(store, { brightness })
  const choose = (kind: CanvasBackground['kind']) => {
    if (kind === 'image' && !background.image) void chooseBackgroundImage(store)
    else saveBackground(store, { kind })
  }
  return (
    <Setting store={store} id="sky" className="canvas-background" note="本机保存，按用户区分，不随项目分享。">
      <div className={`background-control background-control-${background.kind}`}>
        <BackgroundPreview background={{ ...background, brightness }} />
        <Choice
          label="画布背景"
          value={background.kind}
          options={[
            { value: 'solid', label: '纯色' },
            { value: 'image', label: '图片' },
            { value: 'sky', label: '星空' },
          ]}
          onChange={(kind) => choose(kind as CanvasBackground['kind'])}
        />
        {background.kind === 'solid' && (
          <label className="background-color">
            <span>背景颜色</span>
            <input
              type="color"
              aria-label="背景颜色"
              value={background.color}
              onChange={(event) => saveBackground(store, { color: event.target.value })}
            />
          </label>
        )}
        {background.kind === 'image' && (
          <span className="background-image-actions">
            <button type="button" onClick={() => void chooseBackgroundImage(store)}>
              换一张
            </button>
            <button type="button" onClick={() => saveBackground(store, { kind: 'solid', image: null })}>
              移除图片
            </button>
          </span>
        )}
        <label className="background-brightness">
          <span>背景亮度</span>
          <input
            type="range"
            min="0"
            max="200"
            step="1"
            value={brightness}
            aria-label="背景亮度"
            onChange={(event) => setBrightness(Number(event.target.value))}
            onPointerUp={saveBrightness}
            onPointerCancel={saveBrightness}
            onKeyUp={saveBrightness}
            onBlur={saveBrightness}
          />
          <output>{brightness}%</output>
        </label>
      </div>
    </Setting>
  )
}

export function Motion({ store }: { store: Store }) {
  const [preferences, save] = usePreferences(store)
  const off = preferences.motion === 'off'
  return (
    <>
      <Group title="外观">
        <Background store={store} />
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
