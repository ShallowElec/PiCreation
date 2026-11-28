import type { DownloadInfo, DownloadState } from '@picreation/plugin-api'
import * as act from '../../actions'
import { useStore, type Store } from '../../store'
import { Stat } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { bytes, Foot, Group, Row } from './primitives'

const DOWNLOAD_STATE: Record<DownloadState, string> = {
  queued: '排队中',
  running: '下载中',
  paused: '已暂停',
  done: '已完成',
  failed: '下载失败',
  cancelled: '已取消',
}

/** Seconds in words: 40 秒, 12 分钟, 1.5 小时. */
function remaining(seconds: number): string {
  if (seconds < 90) return `${Math.ceil(seconds)} 秒`
  if (seconds < 5400) return `${Math.round(seconds / 60)} 分钟`
  return `${(seconds / 3600).toFixed(1)} 小时`
}

/** One download: how far it is, how fast and through which mirror, and pausing, resuming or cancelling it. */
export function DownloadRow({ d }: { d: DownloadInfo }) {
  const fraction = d.size ? d.bytes / d.size : 0
  const running = d.state === 'running'
  const failed = d.state === 'failed'
  const amount = d.size && d.state !== 'done' ? `${d.bytes ? bytes(d.bytes) : '0'} / ${bytes(d.size)}` : bytes(d.size)
  // A speed of 0 is a stall, not a speed: it is left out, as before any is measured.
  const speed = (running && d.bytesPerSecond) || undefined
  const eta = running ? d.etaSeconds : undefined
  const via = running ? d.via : undefined
  return (
    <li className={`library-item download ${d.state}`}>
      <div className="library-text">
        <span className="library-name">{d.name}</span>
        {running || d.state === 'paused' ? (
          <Meter value={fraction} progress label={DOWNLOAD_STATE[d.state]} valueText={`${Math.round(fraction * 100)}%`} />
        ) : (
          <small>{failed ? `${DOWNLOAD_STATE.failed}：${d.problem ?? ''}` : DOWNLOAD_STATE[d.state]}</small>
        )}
        {!failed && (amount || speed !== undefined || eta !== undefined || via) && (
          <span className="library-facts">
            {amount && (
              <Stat label="大小" mono>
                {amount}
              </Stat>
            )}
            {speed !== undefined && (
              <Stat label="速度" mono>
                {bytes(speed)}/s
              </Stat>
            )}
            {eta !== undefined && (
              <Stat label="剩余" mono>
                约 {remaining(eta)}
              </Stat>
            )}
            {via && <Stat label="经由">{via}</Stat>}
          </span>
        )}
      </div>
      <span className="links">
        {(running || d.state === 'queued') && (
          <button className="link" onClick={() => void act.downloads.pause(d.id)}>
            暂停
          </button>
        )}
        {(d.state === 'paused' || d.state === 'failed') && (
          <button className="link" onClick={() => void act.downloads.resume(d.id)}>
            {d.state === 'failed' ? '重试' : '继续'}
          </button>
        )}
        {d.state !== 'done' && d.state !== 'cancelled' && (
          <button className="link quiet-link" onClick={() => void act.downloads.cancel(d.id)}>
            取消
          </button>
        )}
      </span>
    </li>
  )
}

/** The download queue; how downloads reach the network is 网络's, in settings. */
export function DownloadList({ store }: { store: Store }) {
  const downloads = useStore(store, (s) => s.downloads.downloads)
  const ended = downloads.some((d) => d.state === 'done' || d.state === 'failed' || d.state === 'cancelled')
  return (
    <>
      <Group title="下载队列">
        {downloads.length === 0 ? (
          <Row label="没有下载任务" note="下载的模型与引擎在此排队，可暂停、继续或取消；退出后再次启动时将自动继续。" />
        ) : (
          <ul className="library">
            {downloads.map((d) => (
              <DownloadRow key={d.id} d={d} />
            ))}
          </ul>
        )}
      </Group>
      <Foot text="下载请求附带的登录凭据仅保存在本机，不写入日志，也不在界面中显示。">
        {ended && (
          <button className="link" onClick={() => void act.downloads.clear()}>
            清除已结束的任务
          </button>
        )}
      </Foot>
    </>
  )
}
