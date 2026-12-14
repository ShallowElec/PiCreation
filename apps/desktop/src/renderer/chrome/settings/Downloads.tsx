/**
 * The model library's 下载 section. Each download is a row that says at a glance what it is, how far each of its files
 * is, how long it still takes, where it comes from and, for a remote machine's, which machine it goes to, and pauses,
 * resumes, cancels or retries from another source.
 * Above the rows are the speed of all of them and the disk they fill; how downloads reach the network is 网络's, in
 * settings, which a link at the foot opens. A page of a kernel on a server shows the server's downloads, read-only: its
 * owner runs them, and a member's own requests above them, waiting for the owner's approval or declined.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { ServerInfo } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import type { ServerDownload } from '@picreation/kernel/shared/calls/worker'
import type { DownloadGroup, DownloadPart, DownloadStage } from '@picreation/kernel/shared/models'
import type { ModelKind } from '@picreation/plugin-api'
import * as act from '../../actions'
import { Again, Close, Film, First, Globe, IconButton, Models as ModelIcon, Play } from '../../icons'
import { placeAt } from '../../places/places'
import { Reveal } from '../Reveal'
import { holds, useStore, type Store } from '../../store'
import { Card, Chip, CountBadge, Empty, Stat, Status, StatusDot, type Tone } from '../../ui/labels'
import { Meter, SegmentedProgress, Sparkline } from '../../ui/meters'
import { MachineChip, useMachines } from './Machines'
import { KINDS, OFFERED } from './Models'
import { bytes, Foot, timeLeft } from './primitives'

/** Each state's tone, and the words of its pill; one under way has none, its bar and figures say it. */
const STATES: Record<DownloadStage, { tone: Tone; label?: string }> = {
  running: { tone: 'accent' },
  verifying: { tone: 'info', label: '校验中' },
  queued: { tone: 'neutral', label: '排队中' },
  paused: { tone: 'warn', label: '已暂停' },
  failed: { tone: 'danger', label: '失败' },
  done: { tone: 'ok', label: '已完成' },
  cancelled: { tone: 'neutral', label: '已取消' },
}

/** How far a file is, in its legend: a share while it comes in, else its state. */
const PART_WORDS: Record<Exclude<DownloadStage, 'running'>, string> = {
  verifying: '校验中',
  queued: '排队中',
  paused: '已暂停',
  failed: '失败',
  done: '已完成',
  cancelled: '已取消',
}

/** The order of the rows: what moves first, then what needs the user, then what waits. */
const RANK: Record<DownloadStage, number> = { running: 0, verifying: 0, failed: 1, paused: 2, queued: 3, done: 4, cancelled: 5 }

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const moving = (g: DownloadGroup) => g.state === 'running' || g.state === 'verifying'
// Started or resumed, a download looks for its sources and measures them before a byte comes, which can take a while;
// until one delivers it says so rather than show a still bar. The kernel names no source while an attempt has none.
const connecting = (g: DownloadGroup) => g.state === 'running' && !g.source && !g.bytesPerSecond
const kindName = (kind: ModelKind | undefined) => (kind ? KINDS[kind] : undefined)

/**
 * Bytes so far out of the whole, the whole as every other place gives a size (`bytes`), so one file has one size
 * everywhere: 15.1 / 22.4 GB in one unit, as one figure, or 30 MB / 1.8 GB while the part done is in a smaller unit,
 * so the first tens of megabytes of a few gigabytes count up rather than stay at 0.0.
 */
function amount(done: number, size: number | undefined): string {
  if (size === undefined) return bytes(done)
  const [doneText, whole] = [bytes(done), bytes(size)]
  const unit = (text: string) => text.slice(text.lastIndexOf(' '))
  return unit(doneText) === unit(whole) ? `${doneText.slice(0, doneText.lastIndexOf(' '))} / ${whole}` : `${doneText} / ${whole}`
}

/** A download's picture: its kind's icon, as a download has no picture of its own, and colours alone read as one failed to load. */
const Thumb = ({ kind }: { kind?: ModelKind | undefined }) => (
  <span className="download-thumb" aria-hidden="true">
    {kind === 'video' ? <Film /> : <ModelIcon />}
  </span>
)

/** A file's words in the legend: its kind names it, unless another file shares the kind, which only its name tells apart. */
function legendOf(part: DownloadPart, parts: DownloadPart[]): string {
  const words = part.state === 'running' ? `${Math.floor(part.size ? (part.bytes / part.size) * 100 : 0)}%` : PART_WORDS[part.state]
  const kind = parts.filter((p) => p.kind === part.kind).length === 1 ? kindName(part.kind) : undefined
  return `${kind ?? part.name} ${words}`
}

const partTone = (part: DownloadPart): Tone =>
  part.state === 'failed'
    ? 'danger'
    : part.state === 'done' || part.state === 'running' || part.state === 'verifying'
      ? 'accent'
      : 'neutral'

/**
 * One download: what it is, how far each file is, its figures, and what can be done to it now. `machine` is the remote
 * machine it goes to, as far as the page has heard of it.
 */
export function DownloadRow({ g, machine }: { g: DownloadGroup; machine?: MachineInfo | undefined }) {
  const [cancelling, setCancelling] = useState(false)
  const { tone, label } = connecting(g) ? { tone: 'info' as const, label: '连接中' } : STATES[g.state]
  const kind = kindName(g.kind)
  const ended = g.state === 'done' || g.state === 'cancelled'
  // One to come keeps the places of its figures from the start, 「—」 until known, so the row does not jump as they come.
  const coming = moving(g) || g.state === 'queued'
  const actions: ReactNode[] = []
  const button = (name: string, glyph: ReactNode, run: () => unknown) => (
    <IconButton key={name} label={name} onClick={() => void run()}>
      {glyph}
    </IconButton>
  )
  if (g.state === 'running' || g.state === 'queued') actions.push(button('暂停', <Play playing />, () => act.downloads.pause(g.id)))
  if (g.state === 'paused') actions.push(button('继续', <Play playing={false} />, () => act.downloads.resume(g.id)))
  if (g.state === 'queued' && (g.position ?? 1) > 1) actions.push(button('优先下载', <First />, () => act.downloads.first(g.id)))
  if (g.state === 'failed')
    actions.push(
      <button key="retry" className="pill primary download-retry" onClick={() => void act.downloads.resume(g.id)}>
        <Again />
        换源重试
      </button>,
    )
  if (g.state === 'done' && g.path) actions.push(<Reveal key="reveal" path={g.path} />)
  if (!ended) actions.push(button('取消', <Close size={16} />, () => setCancelling(true)))
  // Asked in place of the row's actions, as two buttons that each say what they do: a lone 确认取消 read as undoing the cancel.
  const confirm = cancelling && !ended && (
    <>
      <button className="pill danger" onClick={() => void act.downloads.cancel(g.id).then(() => setCancelling(false))}>
        取消下载
      </button>
      <button className="pill" onClick={() => setCancelling(false)}>
        {/* One that is not coming in now is kept as it is, not set going. */}
        {coming ? '继续下载' : '保留'}
      </button>
    </>
  )
  return (
    <li>
      <Card className={`download ${g.state}`}>
        <Thumb kind={g.kind} />
        <div className="download-main">
          <div className="download-name">
            <span>{g.name}</span>
            {kind && <Chip tone={g.kind === 'video' ? 'video' : 'neutral'}>{kind}</Chip>}
            {label && <Status tone={tone}>{label}</Status>}
            {g.state === 'queued' && g.position ? <CountBadge count={g.position} /> : null}
          </div>
          {!ended && (
            <SegmentedProgress
              label="下载进度"
              parts={g.parts.map((p) => ({
                key: p.id,
                size: p.size ?? 0,
                progress: p.state === 'done' ? 1 : p.size ? p.bytes / p.size : 0,
                legend: legendOf(p, g.parts),
                tone: partTone(p),
              }))}
            />
          )}
          {g.state === 'failed' && g.problem && <p className="download-problem">{g.problem}</p>}
        </div>
        <div className="download-facts">
          {g.bytes > 0 && !ended ? (
            <Stat label="已下载" mono>
              {amount(g.bytes, g.size)}
            </Stat>
          ) : (
            g.size !== undefined && (
              <Stat label="大小" mono>
                {bytes(g.size)}
              </Stat>
            )
          )}
          {coming && (
            <Stat label="剩余" mono>
              {moving(g) && g.etaSeconds !== undefined ? `约 ${timeLeft(g.etaSeconds)}` : '—'}
            </Stat>
          )}
          {coming && (
            <Stat label="速度" mono>
              {moving(g) && g.bytesPerSecond !== undefined ? `${bytes(g.bytesPerSecond)}/s` : '—'}
            </Stat>
          )}
          {g.source && (
            <Stat label="来源">
              <Chip icon={<Globe />}>{g.source}</Chip>
            </Stat>
          )}
          {g.machine !== undefined && <Stat label="下载到">{machine ? <MachineChip m={machine} /> : <Chip>远程机器</Chip>}</Stat>}
        </div>
        <div className="download-actions">{confirm || actions}</div>
      </Card>
    </li>
  )
}

/** The disk the library is on, read again as downloads finish or go, since that is when its free space moves. */
function useDisk(downloads: DownloadGroup[]): { free: number; total: number } | null {
  const [disk, setDisk] = useState<{ free: number; total: number } | null>(null)
  const states = downloads.map((g) => g.state).join()
  useEffect(() => {
    let current = true
    void act.downloads.disk().then((d) => current && setDisk(d))
    return () => {
      current = false
    }
  }, [states])
  return disk
}

/** All downloads at once: how fast they come in, what the disk keeps once they are done, and pausing all. */
function Overview({ downloads }: { downloads: DownloadGroup[] }) {
  const under = downloads.filter(moving)
  const waiting = downloads.filter((g) => moving(g) || g.state === 'queued' || g.state === 'paused')
  const speed = sum(under.map((g) => g.bytesPerSecond ?? 0))
  // Still at nothing, the figure says why when it can: a download stalled between samples does read 0.
  const still = under.some(connecting)
    ? '连接中'
    : under.length === 0 && waiting.every((g) => g.state === 'paused')
      ? '已暂停'
      : under.length > 0 && under.every((g) => g.state === 'verifying')
        ? '校验中'
        : undefined
  const speeds = Array.from({ length: 60 }, (_, i) => sum(under.map((g) => g.speeds?.[i] ?? 0)))
  // A size not known yet counts as nothing more to come, which the disk shows once the server says.
  const left = sum(waiting.map((g) => Math.max(0, (g.size ?? g.bytes) - g.bytes)))
  const disk = useDisk(downloads)
  const after = disk && disk.free - left
  const pausable = downloads.filter((g) => g.state === 'running' || g.state === 'queued')
  const paused = downloads.filter((g) => g.state === 'paused')
  return (
    <>
      {/* Kept while any is still to come, paused ones too, so the figures above the rows keep their place, and the rows theirs. */}
      {waiting.length > 0 && (
        <Stat label="总速度" mono>
          <span className="downloads-speed">
            {speed > 0 ? `${bytes(speed)}/s` : (still ?? '0 KB/s')}
            <Sparkline values={speeds} />
          </span>
        </Stat>
      )}
      {disk && after !== null && (
        <span className="downloads-disk">
          <Meter
            max={disk.total}
            label="磁盘"
            valueText={left === 0 ? `剩余 ${bytes(disk.free)}` : after >= 0 ? `下载后剩余 ${bytes(after)}` : `空间不足 ${bytes(-after)}`}
            segments={[
              { value: disk.total - disk.free, tone: 'neutral' },
              { value: Math.min(left, disk.free), tone: after >= 0 ? 'accent' : 'danger' },
            ]}
          />
          <span className="ui-legend">
            <span>
              <StatusDot tone="neutral" />
              已用 {bytes(disk.total - disk.free)}
            </span>
            {/* None with nothing to come, such as only a failed download waiting for a retry: 0 would read as 1 KB. */}
            {left > 0 && (
              <span>
                <StatusDot tone={after >= 0 ? 'accent' : 'danger'} />
                待下载 {bytes(left)}
              </span>
            )}
            <span>共 {bytes(disk.total)}</span>
          </span>
        </span>
      )}
      {pausable.length > 0 ? (
        <IconButton label="全部暂停" onClick={() => pausable.forEach((g) => void act.downloads.pause(g.id))}>
          <Play playing />
        </IconButton>
      ) : (
        paused.length > 0 && (
          <IconButton label="全部继续" onClick={() => paused.forEach((g) => void act.downloads.resume(g.id))}>
            <Play playing={false} />
          </IconButton>
        )
      )}
    </>
  )
}

/** The fold's words: most downloads finished today, so 今天完成 N 个 while they all did; else how many in all. */
function doneLabel(done: DownloadGroup[], now: Date): string {
  const today = (at: number | undefined) => at !== undefined && new Date(at).toDateString() === now.toDateString()
  return done.every((g) => today(g.ended)) ? `今天完成 ${done.length} 个` : `已完成 ${done.length} 个`
}

/** A download's row, with the remote machine it goes to among `machines`. */
const rowOf = (g: DownloadGroup, machines: readonly MachineInfo[]) => (
  <DownloadRow key={g.id} g={g} machine={machines.find((m) => m.id === g.machine)} />
)

/** The finished downloads, folded into one line until asked for. */
function Finished({ done, machines }: { done: DownloadGroup[]; machines: readonly MachineInfo[] }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="downloads-done">
      <div className="downloads-done-head">
        <StatusDot tone="ok" />
        <span>{doneLabel(done, new Date())}</span>
        <button className="link quiet-link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开'}
        </button>
      </div>
      {open && <ul className="downloads">{done.map((g) => rowOf(g, machines))}</ul>}
    </div>
  )
}

/** One of the server's downloads: what it is, how far, and whose; nothing to do to it here. */
function ServerDownloadRow({ d }: { d: ServerDownload }) {
  const { tone, label } = STATES[d.state]
  const ended = d.state === 'done' || d.state === 'cancelled'
  return (
    <li>
      <Card className={`download ${d.state}`}>
        <Thumb />
        <div className="download-main">
          <div className="download-name">
            <span>{d.name}</span>
            {label && <Status tone={tone}>{label}</Status>}
          </div>
          {!ended && d.size !== undefined && (
            <Meter max={d.size} label="下载进度" valueText={amount(d.received, d.size)} value={d.received} />
          )}
        </div>
        <div className="download-facts">
          {ended && d.size !== undefined && (
            <Stat label="大小" mono>
              {bytes(d.size)}
            </Stat>
          )}
          {!ended && d.size === undefined && (
            <Stat label="已下载" mono>
              {bytes(d.received)}
            </Stat>
          )}
          {d.account && (
            <Stat label="请求者">
              <Chip>{d.account}</Chip>
            </Stat>
          )}
        </div>
      </Card>
    </li>
  )
}

/**
 * The downloads the page's person asked the server's owner for: waiting for approval, or declined, which the server
 * keeps showing for a week. One approved is among the server's downloads.
 */
function Requested({ server, account }: { server: ServerInfo; account: string | undefined }) {
  const mine = (server.view?.requests ?? []).filter((r) => r.account.id === account)
  if (!mine.length) return null
  return (
    <section className="downloads-queue" aria-label="下载请求">
      <ul className="downloads">
        {mine.map((r) => (
          <li key={r.id}>
            <Card className="download">
              <Thumb />
              <div className="download-main">
                <div className="download-name">
                  <span>{r.name}</span>
                  {r.declinedAt === undefined ? <Status tone="warn">等待批准</Status> : <Status tone="danger">已拒绝</Status>}
                </div>
              </div>
              <div className="download-facts">
                {r.size !== undefined && (
                  <Stat label="大小" mono>
                    {bytes(r.size)}
                  </Stat>
                )}
              </div>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** The server's downloads, as everyone using it sees them. */
function ServerDownloads({ server }: { server: ServerInfo }) {
  const listed = (server.view?.downloads ?? []).filter((d) => d.state !== 'cancelled').sort((a, b) => RANK[a.state] - RANK[b.state])
  return (
    <section className="downloads-queue" aria-label="服务器的下载">
      {listed.length === 0 ? (
        <p className="quiet">服务器上没有下载任务</p>
      ) : (
        <ul className="downloads">
          {listed.map((d, i) => (
            <ServerDownloadRow key={i} d={d} />
          ))}
        </ul>
      )}
    </section>
  )
}

/** The download queue; how downloads reach the network is 网络's, in settings. */
export function DownloadList({ store }: { store: Store }) {
  const server = useStore(store, (s) => s.serverState)
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  const account = useStore(store, (s) => s.principal.account)
  const downloads = useStore(store, (s) => s.downloads.downloads)
  // A cancelled download is gone for the user; the list keeps it only until it is cleared.
  const listed = downloads.filter((g) => g.state !== 'cancelled')
  const rows = listed
    .filter((g) => g.state !== 'done')
    .sort((a, b) => RANK[a.state] - RANK[b.state] || (a.position ?? 0) - (b.position ?? 0))
  const done = listed.filter((g) => g.state === 'done')
  // Cancelled ones are cleared too, but are not listed, so alone they offer nothing to clear.
  const ended = listed.some((g) => g.state === 'done' || g.state === 'failed')
  const machines =
    useMachines(
      store,
      downloads.some((g) => g.machine !== undefined),
    ).machines?.machines ?? []
  if (server && !mayAdmin)
    return (
      <>
        <Requested server={server} account={account} />
        <ServerDownloads server={server} />
      </>
    )
  return (
    <>
      {server && <ServerDownloads server={server} />}
      {/* Each download is a card of its own, so the queue sits on the page rather than in a group's card. */}
      <section className="downloads-queue" aria-label="下载队列">
        {listed.length > 0 && (
          <div className="downloads-head">
            <Overview downloads={listed} />
          </div>
        )}
        {listed.length === 0 ? (
          <Empty title="没有下载任务" text="模型与引擎的下载在这里排队，重启后自动继续。">
            <button className="pill" onClick={() => store.set({ place: OFFERED })}>
              浏览推荐模型
            </button>
          </Empty>
        ) : (
          <>
            <ul className="downloads">{rows.map((g) => rowOf(g, machines))}</ul>
            {done.length > 0 && <Finished done={done} machines={machines} />}
          </>
        )}
      </section>
      <Foot text="下载请求附带的登录凭据仅保存在本机，不写入日志，也不在界面中显示。">
        <button className="link" onClick={() => store.set({ place: placeAt('network') })}>
          网络设置
        </button>
        {ended && (
          <button className="link" onClick={() => void act.downloads.clear()}>
            清除已结束
          </button>
        )}
      </Foot>
    </>
  )
}
