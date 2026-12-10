/**
 * 网络: how downloads and the app's other requests reach the network, through a proxy, at what speed, how many at
 * once, and from which mirrors.
 */
import type { ReactNode } from 'react'
import type { NetSettings, UpstreamStatus } from '@picreation/kernel/shared/models'
import * as act from '../../actions'
import { Choice } from '../../canvas/controls'
import { Again, IconButton, Unlink } from '../../icons'
import { isEnter } from '../../keys'
import { useStore, type Store } from '../../store'
import { StateBadge } from '../../ui/labels'
import { bytes, Group, Row, Setting, useMark, type Mark } from './primitives'
import { SETTINGS } from './settingsIndex'

const BANDWIDTHS = [0, 1, 5, 10, 50]

const MIRROR_MODES: { value: NetSettings['mirrors']; label: string }[] = [
  { value: 'auto', label: '自动' },
  { value: 'off', label: '关闭' },
]

const MIRROR_NOTES: Record<NetSettings['mirrors'], string> = {
  auto: '自动：测速后选择最快的下载源；第三方镜像只用于可校验的文件。',
  off: '关闭：所有下载与联网请求都使用官方地址。',
}

type Source = UpstreamStatus['sources'][number]

/**
 * A source's name and what was last measured of it: its speed in quiet figures, or, while it cools down after a
 * failure, the 未连接 badge with why in its tip, so a slow download is explained without opening anything.
 */
function sourceLabel(s: Source): ReactNode {
  if (s.down)
    return (
      <>
        {s.name}
        <StateBadge state="disconnected" why={s.down} icon={<Unlink />} />
      </>
    )
  if (!s.bytesPerSecond) return s.name
  return (
    <>
      {s.name} <span className="choice-aside ui-mono">{bytes(s.bytesPerSecond)}/s</span>
    </>
  )
}

/** Whether mirrors may serve, and while they may, each upstream's sources with their speeds to pick one from. */
export function Mirrors({
  net,
  upstreams,
  mark,
  save,
}: {
  net: NetSettings
  upstreams: UpstreamStatus[]
  /** The 镜像 row's in the settings index. */
  mark?: Mark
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
      <Row label={SETTINGS.mirrors.label} note={MIRROR_NOTES[net.mirrors]} {...(mark && { mark })}>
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
          // Under 自动 the speeds choose, or a pick on an upstream around this one does, so the source in use is named, in
          // a tip: in the label it would make this row wider than the others.
          const current = u.sources.find((s) => s.id === u.current)?.name
          const auto = value === 'auto' && current ? <span data-tip={`当前：${current}`}>自动</span> : '自动'
          // A source picked is a change from 自动, which 只看已修改的 shows and 恢复默认 takes back, row by row.
          const changed = mark && value !== 'auto' ? { id: `${mark.id}.${u.id}`, found: false, reset: () => pick(u.id, 'auto') } : undefined
          return (
            <Row key={u.id} label={u.name} className="mirror" {...(changed && { mark: changed })}>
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

export function Network({ store }: { store: Store }) {
  const { net, upstreams } = useStore(store, (s) => s.downloads)
  const save = (patch: Partial<NetSettings>) => void act.downloads.save({ ...net, ...patch })
  const mirrors = useMark(store, 'mirrors')
  return (
    <Group title="下载与联网">
      <Setting store={store} id="proxy">
        <input
          className="pref-input"
          key={net.proxy}
          defaultValue={net.proxy}
          placeholder="http://127.0.0.1:7890"
          aria-label="代理服务器"
          onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
          onBlur={(e) => e.currentTarget.value.trim() !== net.proxy && save({ proxy: e.currentTarget.value.trim() })}
        />
      </Setting>
      <Setting store={store} id="bandwidth">
        <Choice
          value={String(net.bandwidth)}
          options={BANDWIDTHS.map((mb) => ({ value: String(mb * 1e6), label: mb ? `${mb} MB/s` : '不限' }))}
          onChange={(v) => save({ bandwidth: Number(v) })}
        />
      </Setting>
      <Setting store={store} id="parallel">
        <Choice
          value={String(net.parallel)}
          options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(v) => save({ parallel: Number(v) })}
        />
      </Setting>
      <Mirrors net={net} upstreams={upstreams} mark={mirrors} save={save} />
    </Group>
  )
}
