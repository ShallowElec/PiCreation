import type { DownloadInfo, DownloadState } from '@picreation/plugin-api'
import type { NetSettings } from '@picreation/kernel/shared/models'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import { isEnter } from '../../keys'
import { useStore, type Store } from '../../store'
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

/** One download: how far it is, how fast, and pausing, resuming or cancelling it. */
function DownloadRow({ d }: { d: DownloadInfo }) {
  const fraction = d.size ? d.bytes / d.size : 0
  const running = d.state === 'running'
  const said =
    d.state === 'failed'
      ? `${DOWNLOAD_STATE.failed}：${d.problem ?? ''}`
      : [
          running ? `${DOWNLOAD_STATE.running} ${Math.round(fraction * 100)}%` : DOWNLOAD_STATE[d.state],
          d.size && d.state !== 'done' ? `${d.bytes ? bytes(d.bytes) : '0'} / ${bytes(d.size)}` : bytes(d.size),
          running && d.bytesPerSecond ? `${bytes(d.bytesPerSecond)}/s` : '',
          running && d.etaSeconds !== undefined ? `剩余约 ${remaining(d.etaSeconds)}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
  return (
    <li className={`library-item download ${d.state}`}>
      <div className="library-text">
        <span className="library-name">{d.name}</span>
        <small>{said}</small>
        {(running || d.state === 'paused') && (
          <span className="library-bar">
            <span style={{ width: `${fraction * 100}%` }} />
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

const BANDWIDTHS = [0, 1, 5, 10, 50]

/** The download queue, and how downloads reach the network. */
export function DownloadList({ store }: { store: Store }) {
  const { downloads, net } = useStore(store, (s) => s.downloads)
  const save = (patch: Partial<NetSettings>) => void act.downloads.save({ ...net, ...patch })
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
      <Group title="网络">
        <Row label="代理服务器" note="所有下载与联网请求经此代理，支持 HTTP 与 HTTPS 代理；留空则直接连接。">
          <input
            className="pref-input"
            key={net.proxy}
            defaultValue={net.proxy}
            placeholder="http://127.0.0.1:7890"
            aria-label="代理服务器"
            onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
            onBlur={(e) => e.currentTarget.value.trim() !== net.proxy && save({ proxy: e.currentTarget.value.trim() })}
          />
        </Row>
        <Row label="带宽限制" note="所有下载共用的最高速度。">
          <Choice
            value={String(net.bandwidth)}
            options={BANDWIDTHS.map((mb) => ({ value: String(mb * 1e6), label: mb ? `${mb} MB/s` : '不限' }))}
            onChange={(v) => save({ bandwidth: Number(v) })}
          />
        </Row>
        <Row label="同时下载" note="同时进行的下载任务数。">
          <Choice
            value={String(net.parallel)}
            options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
            onChange={(v) => save({ parallel: Number(v) })}
          />
        </Row>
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
