import { useEffect, useState } from 'react'
import type { Preferences } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import type { Shell } from '../../../shared/shell'
import { serverShell, shell } from '../../shell'
import { useStore, type Store } from '../../store'
import { BLOCKED, blockedTip, Unavailable, Stat, Status, type UnavailableReason } from '../../ui/labels'
import { Switch } from '../../ui/inputs'
import { Meter } from '../../ui/meters'
import { FeedbackSettings } from '../Feedback'
import { Group, Row, Setting, usePreferences } from './primitives'

/**
 * Why a page without the desktop app's own shell checks for no update. A browser updates nothing: the desktop app updates
 * itself, and a kernel run from the command line is updated with its source. A desktop window on a server shows the
 * server's page, which the server updates; this computer's app checks once the window is back on 本机. A browser on a
 * server says the same, as the desktop app would not check there either. The row stays either way, so that updating is
 * seen to be the desktop app's.
 */
const updatesMarked = (server: boolean): { reason: UnavailableReason; why: string } =>
  serverShell
    ? { reason: 'server', why: '连着服务器时不检查更新，回到本机再检查' }
    : server
      ? { reason: 'server', why: '连着服务器时不检查更新' }
      : { reason: 'desktop', why: '网页版随 PiCreation 一起更新' }

export function About({ store }: { store: Store }) {
  const app = useStore(store, (s) => s.app)
  const updates = useStore(store, (s) => s.updates)
  const [preferences, save] = usePreferences(store)
  const server = useStore(store, (s) => s.server !== undefined)
  return (
    <>
      <Group title="应用">
        <Row
          label={app.name}
          detail={
            shell && (
              <span className="versions">
                <Stat label="Electron" mono>
                  {shell.versions.electron}
                </Stat>
                <Stat label="Chromium" mono>
                  {shell.versions.chromium}
                </Stat>
              </span>
            )
          }
        >
          <span>版本 {app.version}</span>
        </Row>
      </Group>
      {shell ? (
        <Group title="软件更新">
          <Row
            label="更新状态"
            note={
              updates.state === 'unsupported'
                ? undefined
                : updates.state === 'ready' && updates.rollback
                  ? '重新启动时先把项目转换成这个版本的格式，再安装；直接退出则不会回退。'
                  : '更新在后台下载；下载完成后可随时重新启动以安装，否则将在下次退出时安装。'
            }
          >
            <UpdateStatus store={store} shell={shell} />
          </Row>
          {updates.state !== 'unsupported' && (
            <>
              <Setting store={store} id="updateChannel">
                <Choice
                  value={preferences.updateChannel}
                  options={[
                    { value: 'stable', label: '稳定版' },
                    { value: 'nightly', label: '预览版' },
                  ]}
                  onChange={(channel) => save({ updateChannel: channel as Preferences['updateChannel'] })}
                />
              </Setting>
              <Setting store={store} id="autoUpdate">
                <Switch checked={preferences.autoUpdate} label="自动检查更新" onChange={(autoUpdate) => save({ autoUpdate })} />
              </Setting>
              {updates.state !== 'pinned' && !(updates.state === 'ready' && updates.rollback) && (
                <Rollback shell={shell} current={app.version} />
              )}
            </>
          )}
        </Group>
      ) : (
        <Group title="软件更新">
          <Row label="更新状态">
            <Unavailable look="link" {...updatesMarked(server)}>
              检查更新
            </Unavailable>
          </Row>
        </Group>
      )}
      <div data-setting="feedback">
        <FeedbackSettings store={store} />
      </div>
    </>
  )
}

/** Going back to the version run before this one, when there is one; the shell asks before it does anything. */
function Rollback({ shell, current }: { shell: Shell; current: string }) {
  const [previous, setPrevious] = useState<string | null>(null)
  useEffect(() => {
    void shell
      .previous()
      .then((p) => setPrevious(p?.version ?? null))
      .catch(act.failed)
  }, [shell])
  if (previous === null || previous === current) return null
  return (
    <Row label="回退版本" note="装回上一个版本，并把项目转换成它的格式；之后不再自动更新，直到恢复。">
      <button className="link" onClick={() => void shell.rollback().catch(act.failed)}>
        回退到 {previous}
      </button>
    </Row>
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
      return (
        <Status tone="neutral" tip={blockedTip('unsupported', '从源代码运行时不能自动更新')}>
          {BLOCKED.unsupported}
        </Status>
      )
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
        <span className="update-meter">
          <Meter
            value={updates.percent}
            max={100}
            progress
            label={`下载中 ${updates.version}`}
            valueText={`${Math.round(updates.percent)}%`}
          />
        </span>
      )
    case 'ready':
      return (
        <>
          <span>{updates.version} 已下载</span>
          <button className="link" onClick={() => void shell.installUpdate().catch(act.failed)}>
            {updates.rollback ? '重启并回退' : '重启并更新'}
          </button>
          {updates.rollback && (
            <button className="link" onClick={() => void shell.resumeUpdates().catch(act.failed)}>
              取消回退
            </button>
          )}
        </>
      )
    case 'pinned':
      return (
        <>
          <span>已固定在 {updates.version}</span>
          <button className="link" onClick={() => void shell.resumeUpdates().catch(act.failed)}>
            恢复自动更新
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
