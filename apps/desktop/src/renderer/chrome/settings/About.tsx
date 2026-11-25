import type { Preferences } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import type { Shell } from '../../../shared/shell'
import { shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { Group, ON_OFF, Row, usePreferences } from './primitives'

export function About({ store }: { store: Store }) {
  const app = useStore(store, (s) => s.app)
  const updates = useStore(store, (s) => s.updates)
  const [preferences, save] = usePreferences(store)
  return (
    <>
      <Group title="应用">
        <Row label={app.name} note={shell && `Electron ${shell.versions.electron} · Chromium ${shell.versions.chromium}`}>
          <span>版本 {app.version}</span>
        </Row>
      </Group>
      {shell && (
        <Group title="软件更新">
          <Row
            label="更新状态"
            note={
              updates.state === 'unsupported'
                ? '从源代码运行时不支持自动更新。'
                : '更新在后台下载；下载完成后可随时重新启动以安装，否则将在下次退出时安装。'
            }
          >
            <UpdateStatus store={store} shell={shell} />
          </Row>
          {updates.state !== 'unsupported' && (
            <>
              <Row label="更新通道" note="每日构建版每晚由最新代码生成，可提前获得新功能，但可能不稳定。">
                <Choice
                  value={preferences.updateChannel}
                  options={[
                    { value: 'stable', label: '稳定版' },
                    { value: 'nightly', label: '每日构建版' },
                  ]}
                  onChange={(channel) => save({ updateChannel: channel as Preferences['updateChannel'] })}
                />
              </Row>
              <Row label="自动检查更新" note="启动时及每隔数小时检查一次。">
                <Choice value={preferences.autoUpdate ? 'on' : 'off'} options={ON_OFF} onChange={(v) => save({ autoUpdate: v === 'on' })} />
              </Row>
            </>
          )}
        </Group>
      )}
    </>
  )
}

/** Where updating stands, and the one thing to do about it. The shell does the updating; a browser has none. */
function UpdateStatus({ store, shell }: { store: Store; shell: Shell }) {
  const updates = useStore(store, (s) => s.updates)
  const check = (
    <button className="link" onClick={() => void shell.checkUpdates().catch(act.failed)}>
      检查更新
    </button>
  )
  switch (updates.state) {
    case 'unsupported':
      return <span className="quiet">不可用</span>
    case 'idle':
      return check
    case 'checking':
      return <span className="quiet">正在检查…</span>
    case 'latest':
      return (
        <>
          <span className="quiet">已是最新</span>
          {check}
        </>
      )
    case 'downloading':
      return (
        <span>
          下载中 {updates.version} · {Math.round(updates.percent)}%
        </span>
      )
    case 'ready':
      return (
        <>
          <span>{updates.version} 已下载</span>
          <button className="link" onClick={() => void shell.installUpdate().catch(act.failed)}>
            重新启动并更新
          </button>
        </>
      )
    case 'error':
      return (
        <>
          <span className="bad">检查失败：{updates.message}</span>
          {check}
        </>
      )
  }
}
