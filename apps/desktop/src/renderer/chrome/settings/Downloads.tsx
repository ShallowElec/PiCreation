import type { ReactNode } from 'react'
import type { DownloadInfo, DownloadState } from '@picreation/plugin-api'
import type { NetSettings, UpstreamStatus } from '@picreation/kernel/shared/models'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import { Again, IconButton } from '../../icons'
import { isEnter } from '../../keys'
import { useStore, type Store } from '../../store'
import { Stat, StatusDot } from '../../ui/labels'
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

const BANDWIDTHS = [0, 1, 5, 10, 50]

const MIRROR_MODES: { value: NetSettings['mirrors']; label: string }[] = [
  { value: 'auto', label: '自动' },
  { value: 'off', label: '关闭' },
]

const MIRROR_NOTES: Record<NetSettings['mirrors'], string> = {
  auto: '自动：测速后选择最快的来源；第三方镜像只用于能校验的文件。',
  off: '关闭：所有下载与联网请求都使用官方地址。',
}

type Source = UpstreamStatus['sources'][number]

/** A source's name and what was last measured of it: its speed in quiet figures, or a red dot while it cools down. */
function sourceLabel(s: Source): ReactNode {
  if (s.down)
    return (
      <>
        {s.name} <StatusDot tone="danger" label="暂不可用" />
      </>
    )
  if (!s.bytesPerSecond) return s.name
  return (
    <>
      {s.name} <span className="choice-aside ui-mono">{bytes(s.bytesPerSecond)}/s</span>
    </>
  )
}

/**
 * Whether mirrors may serve, and while they may, each upstream's sources with their speeds to pick one from. A source
 * cooling down after a failure says why in its row, so a slow download is explained without opening anything.
 */
export function Mirrors({
  net,
  upstreams,
  save,
}: {
  net: NetSettings
  upstreams: UpstreamStatus[]
  save: (patch: Partial<NetSettings>) => void
}) {
  const auto = net.mirrors === 'auto'
  // An upstream no mirror serves leaves nothing to pick.
  const choosable = upstreams.filter((u) => u.sources.length > 1)
  const pick = (upstream: string, choice: string) => {
    const picks = Object.fromEntries(Object.entries(net.picks).filter(([id]) => id !== upstream))
    save({ picks: choice === 'auto' ? picks : { ...picks, [upstream]: choice } })
  }
  return (
    <>
      <Row label="镜像" note={MIRROR_NOTES[net.mirrors]}>
        {auto && (
          <IconButton label="重新测速" small onClick={() => void act.downloads.probe()}>
            <Again />
          </IconButton>
        )}
        <Choice value={net.mirrors} options={MIRROR_MODES} onChange={(v) => save({ mirrors: v === 'off' ? 'off' : 'auto' })} />
      </Row>
      {auto &&
        choosable.map((u) => {
          const picked = net.picks[u.id]
          // The kernel ignores a pick whose mirror is gone, so it shows as 自动.
          const value = picked && u.sources.some((s) => s.id === picked) ? picked : 'auto'
          // Under 自动 the speeds choose, or a pick on an upstream around this one does, so the source in use is named.
          const current = u.sources.find((s) => s.id === u.current)?.name
          const auto = value === 'auto' && current ? `自动（当前：${current}）` : '自动'
          const down = u.sources.filter((s) => s.down).map((s) => `${s.name} 暂不可用：${s.down}`)
          return (
            <Row key={u.id} label={u.name} note={down.join('；') || undefined}>
              <Choice
                value={value}
                options={[{ value: 'auto', label: auto }, ...u.sources.map((s) => ({ value: s.id, label: sourceLabel(s) }))]}
                onChange={(v) => pick(u.id, v)}
              />
            </Row>
          )
        })}
    </>
  )
}

/** The download queue, and how downloads reach the network. */
export function DownloadList({ store }: { store: Store }) {
  const { downloads, net, upstreams } = useStore(store, (s) => s.downloads)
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
        <Mirrors net={net} upstreams={upstreams} save={save} />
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
