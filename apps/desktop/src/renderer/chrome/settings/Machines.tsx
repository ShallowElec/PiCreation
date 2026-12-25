/**
 * 远程机器 in 引擎与平台: a card for each machine whose GPU runs pictures through its worker, with where the connection
 * stands, what the machine has, what it costs and how it is billed (MachineBilling.tsx), and what can be done with it,
 * and the tile that starts adding one (AddMachine.tsx); one added over SSH can be opened to several people (MachineServer.tsx).
 * The kernel tells the machines on the channel `machines`; a part that shows them asks once when the page has none yet
 * (`useMachines`), as 运行于, the model library and a run on a machine do too. A kernel on a server has one machine, the
 * server, which every page sees read-only from the channel `server` (`ServerCard`).
 */
import { useEffect, useState, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import type { GpuState, ServerInfo } from '@picreation/kernel/shared/api'
import { COLAB_URL, type ColabPending, type ColabStatus } from '@picreation/kernel/shared/calls/colab'
import type { KeyProtection, MachineInfo, MachineState } from '@picreation/kernel/shared/calls/machines'
import { gb } from '@picreation/kernel/shared/gpu'
import { money } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import * as act from '../../actions'
import { api } from '../../bridge'
import { RESTART, RESTART_TIP } from '../../canvas/CardControls'
import { UNANSWERED } from '../../canvas/RecipeBar'
import {
  Again,
  Clock,
  Engine as EngineIcon,
  Folder,
  IconButton,
  Link,
  Machine as MachineIcon,
  Plus,
  Power,
  Terminal,
  Trash,
  Unlink,
} from '../../icons'
import { isEnter } from '../../keys'
import { OWN_MACHINE } from '../../labels'
import { Said } from '../../said'
import { holds, useStore, type Store } from '../../store'
import { Card, Chip, CountBadge, Stat, Status, StatusDot, type Tone } from '../../ui/labels'
import { Meter } from '../../ui/meters'
import { BillingChips, BillingSettings, MachineSession } from './MachineBilling'
import { MachineServer, ServerChips } from './MachineServer'
import { bytes } from './primitives'

/** How a machine's state shows: the tone of its dot and its words. A lost connection's next try is a badge (`NextTry`). */
export function machineLook(state: MachineState): { tone: Tone; label: string } {
  switch (state.state) {
    case 'connecting':
      return { tone: 'info', label: '连接中' }
    case 'connected':
      return { tone: 'ok', label: '已连接' }
    case 'disconnected':
      return { tone: 'neutral', label: '已断开' }
    case 'stopped':
      return { tone: 'neutral', label: '已关机' }
    case 'failed':
      return { tone: 'danger', label: '连接失败' }
    case 'lost':
      return { tone: 'warn', label: '连接中断' }
  }
}

/** A lost connection's next try at `now` as a countdown badge, with the tries so far in its tip; nothing in another state. */
export function NextTry({ state, now }: { state: MachineState; now: number }) {
  if (state.state !== 'lost') return null
  const seconds = Math.ceil((state.retryAt - now) / 1000)
  return (
    <span className="machine-tip" data-tip={state.retries > 0 ? `下次重连，已重试 ${state.retries} 次` : '下次重连'}>
      <Chip tone="warn" icon={<Clock />}>
        <span className="ui-digits">{seconds > 0 ? `${seconds} 秒` : '重连中'}</span>
      </Chip>
    </span>
  )
}

/** Beside a part of a machine's card that shows what was last heard, as it is not connected now. */
const LastSeen = () => (
  <span className="machine-tip" data-tip="上次连接时的数据">
    <Chip>离线</Chip>
  </span>
)

/** A machine's name with its state's dot, as the places that name one show it. */
export const MachineChip = ({ m }: { m: MachineInfo }) => <Chip icon={<StatusDot tone={machineLook(m.state).tone} />}>{m.name}</Chip>

/** What an hour of a machine costs, when the person entered it; a machine without a rate shows no money. */
export const RateChip = ({ m }: { m: MachineInfo }) => (m.rate ? <Chip tone="warn">{money(m.rate)}/时</Chip> : null)

/** Why a machine that is not connected runs nothing now, in words. */
export const awayReason = (m: MachineInfo) => (m.state.state === 'failed' ? `连接失败：${m.state.reason}` : machineLook(m.state).label)

/**
 * A machine's GPUs as chips: the first one's name and memory, CUDA when known, and how many there are past one. Memory is
 * in the binary gigabytes cards are sold by, so a 24 GB card reads 24.0 GB.
 */
export function GpuChips({ gpus, cuda }: { gpus: readonly { name: string; bytes: number }[]; cuda?: string | null }) {
  const [first] = gpus
  if (!first) return null
  return (
    <>
      <Chip tone="ok" icon={<EngineIcon />}>
        {first.name}
      </Chip>
      <Chip>{gb(first.bytes)}</Chip>
      {cuda && <Chip>CUDA {cuda}</Chip>}
      {gpus.length > 1 && <Chip>共 {gpus.length} 块显卡</Chip>}
    </>
  )
}

/**
 * An error in the kernel's words, which can hold a path or a loader's message with no place to break: it breaks anywhere
 * and shows a few lines, selectable to copy. Only when those lines cut it does its tip hold the whole of it, so a short
 * one is not said twice. What the system said of it is behind 「详情」.
 */
export function Problem({ why }: { why: Worded | string | null | undefined }) {
  const [cut, setCut] = useState(false)
  if (!why) return null
  const { message: text, detail } = typeof why === 'string' ? { message: why } : why
  return (
    <>
      <p
        className="engine-problem bad machine-problem"
        {...(cut ? { 'data-tip': text, 'aria-description': text } : {})}
        // Measured as the pointer comes over it, at the width the tip is for. The window's tips find their control by its
        // `data-tip` as this same event reaches the document (popover.tsx `Tips`), so the tip must be there by then.
        onPointerOver={(e) => {
          const over = e.currentTarget.scrollHeight > e.currentTarget.clientHeight
          if (over !== cut) flushSync(() => setCut(over))
        }}
      >
        {text}
      </p>
      <Said text={detail} />
    </>
  )
}

/** The time, again each second while `ticking`, so a countdown moves. */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}

/** The machines, asked for once while the page has none, `wanted` them and may administer them (a viewer is refused), and again after a failed ask on request. */
export function useMachines(store: Store, wanted = true) {
  const machines = useStore(store, (s) => s.machines)
  const [error, setError] = useState<Worded | null>(null)
  const [asked, setAsked] = useState(0)
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  useEffect(() => {
    if (machines !== null || !wanted || !mayAdmin) return
    let gone = false
    setError(null)
    api.machinesList().then(
      // The channel may have told a newer list meanwhile, which stays.
      (list) => !gone && store.state.machines === null && store.set({ machines: list }),
      (error: unknown) => !gone && setError(act.wordsOf(error)),
    )
    return () => {
      gone = true
    }
  }, [machines, store, asked, wanted, mayAdmin])
  return { machines, error, again: () => setAsked(asked + 1) }
}

/**
 * Google Colab as the kernel answers its owner's own page (`colabStatus`), with the CLI checked when `probe`d: asked for
 * as a part of the page shows it, after each change the kernel tells of, and once a lost connection is back. What it said
 * last stays until it answers again, so a GPU that is held never drops out of sight.
 */
export function useColab(store: Store, probe = false) {
  const wanted = useStore(store, (s) => s.online && s.serverState === undefined && holds(s, 'own') && holds(s, 'admin'))
  const [colab, setColab] = useState<ColabStatus | null>(null)
  const [error, setError] = useState<Worded | null>(null)
  const [asked, setAsked] = useState(0)
  useEffect(() => api.on('colab', () => setAsked((n) => n + 1)), [])
  useEffect(() => {
    if (!wanted) return
    let late = false
    setError(null)
    api.colabStatus(probe).then(
      (next) => !late && setColab(next),
      (reason: unknown) => !late && setError(act.wordsOf(reason)),
    )
    return () => {
      late = true
    }
  }, [asked, probe, wanted])
  return { colab, setColab, error, again: () => setAsked((n) => n + 1) }
}

/** The remote machines' part of 引擎与平台, which 添加机器 opened by a link goes back to (`Where.setting`). */
export const REMOTE_MACHINES = 'machines'

/** 添加机器's page, which a place that leads to adding a machine opens at once (`Where.setting`). */
export const ADD_MACHINE = 'add-machine'

/** Why the app's SSH key is not in the system keychain, wherever a chip says so. */
export const NO_KEYCHAIN = '系统钥匙串不可用，密钥存于数据文件夹'

export function RemoteMachines({ store, onAdd }: { store: Store; onAdd(): void }) {
  const server = useStore(store, (s) => s.serverState)
  // The heading already says 服务器: the card is named as the server's owner named it, as its join page is.
  const name = useStore(store, (s) => s.server?.name)
  const account = useStore(store, (s) => s.principal.account)
  // The owner alone decides the downloads members ask for and the workflows they drop, so theirs alone is the card that
  // counts them.
  const waiting = useStore(store, (s) => (holds(s, 'admin') ? (s.serverState?.view?.waiting ?? 0) : 0))
  const remoteMachines = useStore(store, (s) => s.preferences.remoteMachines)
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  const own = useStore(store, (s) => holds(s, 'own'))
  const { machines, error, again } = useMachines(store, server === undefined)
  // A countdown to the next try, or a session whose time and cost go on.
  const now = useNow(machines?.machines.some((m) => m.state.state === 'lost' || (m.billed && m.session)) ?? false)
  const list = machines?.machines ?? []
  if (server)
    return (
      <section className="engines-part" aria-label="服务器">
        <h3 className="machines-title">服务器</h3>
        <div className="engine-grid">
          <ServerCard server={server} name={name || OWN_MACHINE.server.name} account={account} waiting={waiting} />
        </div>
      </section>
    )
  return (
    <section className="engines-part" aria-label="远程机器" data-setting={REMOTE_MACHINES}>
      <h3 className="machines-title">
        远程机器
        {list.length > 0 && <CountBadge count={list.length} />}
      </h3>
      {/* A list the kernel told since the ask failed is newer than the failure. */}
      {machines === null && error ? (
        <>
          <p className="engine-problem bad machines-error">
            无法读取远程机器：{error.message}
            <button className="link" onClick={again}>
              重试
            </button>
          </p>
          <Said text={error.detail} />
        </>
      ) : machines === null ? (
        <p className="quiet">正在读取远程机器…</p>
      ) : (
        <div className="engine-grid">
          {list.map((m) => (
            <MachineCard key={m.id} m={m} keyProtection={machines.keyProtection} now={now} store={store} />
          ))}
          {remoteMachines && mayAdmin && own && <ColabCard store={store} />}
          <button className="machine-add" onClick={onAdd}>
            <Plus />
            <span>添加机器</span>
            {list.length === 0 && <small>用你自己的或租用的 Linux 机器的显卡生成，通过 SSH 连接。</small>}
            <Chip icon={<Terminal />}>ssh</Chip>
          </button>
        </div>
      )}
    </section>
  )
}

/** The personal Colab CLI is local-only: it is deliberately absent from shared servers and members' settings. */
function ColabCard({ store }: { store: Store }) {
  const { colab: status, setColab: setStatus, error: unread, again } = useColab(store, true)
  const [name, setName] = useState('Google Colab')
  const [busy, setBusy] = useState(false)
  const [failed, setError] = useState<Worded | null>(null)
  const error = failed ?? unread
  const refresh = () => {
    setError(null)
    again()
  }
  const change = (next: string | null) => {
    setBusy(true)
    setError(null)
    void api
      .colabConfigure(next)
      .then(
        (updated) => {
          setStatus(updated)
          setName(updated.name)
        },
        (reason: unknown) => setError(act.wordsOf(reason)),
      )
      .finally(() => setBusy(false))
  }
  const cli = status?.cli
  const ready = cli === 'ready' || cli === 'unknown'
  return (
    <Card className="machine-card">
      <header className="engine-card-head">
        <span className="machine-title">
          <span className="machine-name">
            <EngineIcon />
            {status?.name ?? 'Google Colab'}
          </span>
        </span>
        <Status tone={status?.added ? 'ok' : 'neutral'}>{status?.added ? '已添加' : '未添加'}</Status>
      </header>
      <span className="engine-chips">
        <Chip tone="info">T4</Chip>
        <Chip>按任务</Chip>
        {status?.busy && (
          <Chip tone="info">
            {status.held.some((gpu) => gpu.confirming) ? '正在确认释放' : status.held.some((gpu) => gpu.releasing) ? '释放中' : '生成中'}
          </Chip>
        )}
        {status?.pending.length ? <Chip tone="warn">GPU 未释放</Chip> : null}
      </span>
      {cli === 'missing' || cli === 'unsupported' ? (
        <>
          <p className="engine-problem bad">
            {status?.message ?? '请先安装 Google Colab CLI'}
            <br />
            <code>uv tool install google-colab-cli==0.8.1</code>
          </p>
          <Said text={status?.detail} />
        </>
      ) : null}
      {!status?.added && cli !== 'missing' && cli !== 'unsupported' && (
        <p className="quiet">
          在终端运行 <code>colab sessions</code>，按官方提示登录。
        </p>
      )}
      <Problem why={error} />
      <Problem why={status?.unread} />
      {status?.pending.map((gpu) => (
        <ColabLeft key={gpu.id} gpu={gpu} onStatus={setStatus} />
      ))}
      {!status?.added ? (
        <div className="machine-remove">
          <input
            className="machine-name-field"
            aria-label="Colab 名称"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
          />
          <button className="link" disabled={!ready || busy || !name.trim()} onClick={() => change(name.trim())}>
            添加 Colab
          </button>
          <button className="link" disabled={busy} onClick={refresh}>
            检查
          </button>
        </div>
      ) : (
        <div className="machine-remove">
          <button
            className="link"
            disabled={busy || !!status.unread || status.held.length + status.pending.length > 0}
            onClick={() => change(null)}
          >
            移除
          </button>
          <button className="link" disabled={busy} onClick={refresh}>
            检查
          </button>
        </div>
      )}
    </Card>
  )
}

/**
 * A GPU that an ended task of Google Colab left: giving it back, and once a try could not tell what came of it, ending it
 * in Colab by hand and saying so.
 */
export function ColabLeft({ gpu, onStatus }: { gpu: ColabPending; onStatus(status: ColabStatus): void }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<Worded | null>(null)
  const call = (answer: Promise<ColabStatus>) => {
    setBusy(true)
    setFailed(null)
    void answer.then(onStatus, (reason: unknown) => setFailed(act.wordsOf(reason))).finally(() => setBusy(false))
  }
  return (
    <div className="machine-remove">
      <p>{failed?.message ?? gpu.error ?? '上次任务的 GPU 未释放。'}</p>
      <button className="link" disabled={busy} onClick={() => call(api.colabRelease(gpu.id))}>
        释放
      </button>
      {gpu.error && (
        <>
          <a className="link" href={COLAB_URL} target="_blank" rel="noreferrer">
            打开 Colab
          </a>
          <button className="link" disabled={busy} onClick={() => call(api.colabEnded(gpu.id))}>
            已终止
          </button>
        </>
      )}
      <Said text={failed?.detail} />
    </div>
  )
}

/**
 * The server, as everyone using it sees it: whether it is reached, its GPUs, whether it generates now, its queue with
 * where the person's own jobs wait, and its disk; for its owner, how many requests members made, downloads and dropped
 * workflows, are `waiting`.
 * Read-only: its owner sets it up.
 */
function ServerCard({
  server: { online, view, closing },
  name,
  account,
  waiting,
}: {
  server: ServerInfo
  name: string
  account: string | undefined
  waiting: number
}) {
  const look = online
    ? machineLook({ state: 'connected' })
    : view
      ? machineLook({ state: 'lost', retries: 0, retryAt: 0 })
      : machineLook({ state: 'connecting' })
  const mine = view?.positions.filter((p) => p.account === account).map((p) => p.position) ?? []
  return (
    <Card className="machine-card">
      <header className="engine-card-head">
        <span className="machine-title">
          <span className="machine-name">
            <MachineIcon />
            {name}
          </span>
        </span>
        <span className="machine-state">
          <Status tone={look.tone}>{look.label}</Status>
        </span>
      </header>
      {closing && <p className="engine-problem bad">已达所有者设的花费上限，服务器即将关闭</p>}
      {view && (
        <>
          <span className="engine-chips">
            {view.gpus.length ? (
              view.gpus.map((name, i) => (
                <Chip key={i} tone="ok" icon={<EngineIcon />}>
                  {name}
                </Chip>
              ))
            ) : (
              <Chip tone="warn">无显卡</Chip>
            )}
            <Chip icon={<StatusDot tone={view.busy ? 'accent' : 'neutral'} />}>{view.busy ? '生成中' : '空闲'}</Chip>
            {online && view.unanswered && <Chip tone="warn">{UNANSWERED}</Chip>}
          </span>
          <span className="machine-part">
            <span className="machine-label">
              排队
              <CountBadge count={view.queued} />
              {!online && <LastSeen />}
            </span>
            {mine.length > 0 && (
              <span className="engine-chips" aria-label="我的任务">
                {mine.map((position, i) => (
                  <Chip key={i} tone="info">
                    排队中
                    <CountBadge count={position} />
                  </Chip>
                ))}
              </span>
            )}
          </span>
          {waiting > 0 && (
            <span className="machine-part">
              <span className="machine-label">
                请求
                <CountBadge count={waiting} />
              </span>
            </span>
          )}
          {view.disk.size > 0 && <Disk disk={view.disk} />}
        </>
      )}
    </Card>
  )
}

/** Where a machine is reached, as its card names it. */
const hostOf = (t: MachineInfo['transport']) => (t.kind === 'ssh' ? t.host : new URL(t.url).host)

/** What the card asks before doing: removing the machine, or shutting it down with the jobs that run and wait there. */
type Asking = 'remove' | { running: number; queued: number } | null

function MachineCard({ m, keyProtection, now, store }: { m: MachineInfo; keyProtection: KeyProtection; now: number; store: Store }) {
  const [asking, setAsking] = useState<Asking>(null)
  const look = machineLook(m.state)
  const connected = m.state.state === 'connected'
  const gpu = m.gpus?.[0]
  return (
    <Card className={`machine-card ${m.state.state}`}>
      {/* Where the billing pill and a fix take the page (`machineCard`). */}
      <header className="engine-card-head" data-setting={m.id}>
        <span className="machine-title">
          <MachineName m={m} />
          <span className="machine-host ui-mono">
            <Terminal />
            {hostOf(m.transport)}
          </span>
        </span>
        <span className="machine-state">
          <Status tone={look.tone}>{look.label}</Status>
          <NextTry state={m.state} now={now} />
        </span>
      </header>
      {m.state.state === 'failed' && <Problem why={m.state.reason} />}
      <span className="engine-chips">
        {m.update && (
          <span
            className="machine-tip"
            data-tip={m.update === 'waiting' ? '远程程序版本不同，任务结束后自动更新' : '远程程序更新中，新任务稍后运行'}
          >
            <Chip tone="info">{m.update === 'waiting' ? '待更新' : '更新中'}</Chip>
          </span>
        )}
        {m.gpus &&
          (m.gpus.length ? (
            <GpuChips gpus={m.gpus.map((g) => ({ name: g.name, bytes: g.totalBytes }))} />
          ) : (
            <Chip tone="warn">无显卡</Chip>
          ))}
        <ServerChips m={m} />
        <RateChip m={m} />
        {m.cap && <Chip>上限 {'hours' in m.cap ? `${m.cap.hours} 小时` : money(m.cap)}</Chip>}
        <BillingChips m={m} />
        {keyProtection === 'vault' && (
          <span className="machine-tip" data-tip={NO_KEYCHAIN}>
            <Chip tone="warn">未入钥匙串</Chip>
          </span>
        )}
      </span>
      <Problem why={m.idle?.shutdown?.failed && `关机失败：${m.idle.shutdown.failed}`} />
      {m.unanswered && (
        <div className="machine-remove">
          <p>{UNANSWERED}</p>
          <button className="pill" data-tip={RESTART_TIP} onClick={() => void api.machineRestartEngine(m.id).catch(act.failed)}>
            {RESTART}
          </button>
        </div>
      )}
      <MachineSession m={m} now={now} />
      {gpu && <Vram gpu={gpu} connected={connected} />}
      {m.engines.length > 0 && (
        <span className="machine-part">
          <span className="machine-label">
            引擎
            {!connected && <LastSeen />}
          </span>
          <span className="engine-chips">
            {m.engines.map((e) => (
              <Chip key={e.id} icon={<StatusDot tone={e.ready ? 'ok' : connected && e.problem ? 'warn' : 'neutral'} />}>
                {e.name}
              </Chip>
            ))}
          </span>
        </span>
      )}
      <span className="machine-part">
        <span className="machine-label">
          模型
          <CountBadge count={m.models} />
          {!connected && <LastSeen />}
        </span>
        {m.disk && m.disk.size > 0 && <Disk disk={m.disk} />}
      </span>
      <BillingSettings m={m} store={store} />
      {m.transport.kind === 'ssh' && (
        <Stat label="数据文件夹" code>
          <span className="machine-folder">
            <Folder />
            {m.transport.dataDir}
          </span>
        </Stat>
      )}
      <MachineServer m={m} />
      {asking === 'remove' ? (
        <Ask
          text="移除后，在这台机器上运行的任务会被取消，这台电脑不再连接它。"
          action="移除"
          onYes={() => void api.machinesRemove(m.id).catch(act.failed)}
          onNo={() => setAsking(null)}
        />
      ) : asking ? (
        <Ask
          text={shutdownText(asking)}
          action="关机"
          onYes={() => void api.machineShutdown(m.id).then(() => setAsking(null), act.failed)}
          onNo={() => setAsking(null)}
        />
      ) : (
        <div className="engine-actions">
          <ConnectButton m={m} />
          {/* Only a connected worker can turn its machine off; it waits for the jobs there to end. */}
          {connected && (
            <IconButton label="关机" onClick={() => void api.machineJobs(m.id).then(setAsking, act.failed)}>
              <Power />
            </IconButton>
          )}
          <IconButton label="移除" onClick={() => setAsking('remove')}>
            <Trash />
          </IconButton>
        </div>
      )}
    </Card>
  )
}

/** What shutting a machine down cuts short: its jobs, everyone's, which it waits for, or nothing. */
const shutdownText = ({ running, queued }: { running: number; queued: number }) =>
  running || queued
    ? `等 ${[running ? `${running} 个运行中` : '', queued ? `${queued} 个排队中` : ''].filter(Boolean).join('、')}的任务结束后关机，停止计费。`
    : '没有运行中或排队的任务，现在关机，停止计费。'

/** A question on the card, in place of its actions: what doing `action` means, and whether to. */
function Ask({ text, action, onYes, onNo }: { text: string; action: string; onYes(): void; onNo(): void }) {
  return (
    <div className="machine-remove">
      <p>{text}</p>
      <button className="pill danger" onClick={onYes}>
        {action}
      </button>
      <button className="pill" onClick={onNo}>
        取消
      </button>
    </div>
  )
}

/**
 * The disk of the machine's data folder: a bar of what is used out of its size, with 已用 and 剩余 under it, in the
 * decimal gigabytes disks are sold by, as 检查 shows them.
 */
function Disk({ disk }: { disk: { free: number; size: number } }) {
  const used = disk.size - disk.free
  return (
    <>
      <Meter max={disk.size} label="磁盘" valueText={bytes(disk.size)} segments={[{ value: used }]} />
      <span className="machine-stats">
        <Stat label="已用" mono>
          {bytes(used)}
        </Stat>
        <Stat label="剩余" mono>
          {bytes(disk.free)}
        </Stat>
      </span>
    </>
  )
}

/** The machine's first GPU's memory: only its size while it is not connected, as what is used then is not known. */
function Vram({ gpu, connected }: { gpu: GpuState['devices'][number]; connected: boolean }) {
  if (gpu.usedBytes === undefined || !connected) return <Meter max={gpu.totalBytes} label="显存" valueText={gb(gpu.totalBytes)} value={0} />
  return <Meter max={gpu.totalBytes} label="显存" valueText={`${gb(gpu.usedBytes)} / ${gb(gpu.totalBytes)}`} value={gpu.usedBytes} />
}

/** What connecting to the machine needs now: connect, try again, or stop; a machine turned off is connected to again once it is on. */
function ConnectButton({ m }: { m: MachineInfo }) {
  const connect = () => void api.machinesConnect(m.id).catch(act.failed)
  switch (m.state.state) {
    case 'disconnected':
    case 'stopped':
      return (
        <IconButton label="连接" onClick={() => connect()}>
          <Link />
        </IconButton>
      )
    case 'failed':
      return (
        <IconButton label="重试" onClick={() => connect()}>
          <Again />
        </IconButton>
      )
    case 'connected':
    case 'connecting':
    case 'lost':
      return (
        <IconButton label="断开" onClick={() => void api.machinesDisconnect(m.id).catch(act.failed)}>
          <Unlink />
        </IconButton>
      )
  }
}

/** The machine's name, which a click turns into a field: Enter or leaving it saves, Escape keeps the name. */
function MachineName({ m }: { m: MachineInfo }) {
  const [editing, setEditing] = useState(false)
  if (!editing)
    return (
      <button className="machine-name" aria-label={`重命名 ${m.name}`} data-tip="重命名" onClick={() => setEditing(true)}>
        <MachineIcon />
        {m.name}
      </button>
    )
  const save = (name: string) => {
    setEditing(false)
    if (name.trim() && name.trim() !== m.name) void api.machinesRename(m.id, name.trim()).catch(act.failed)
  }
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isEnter(e)) e.currentTarget.blur()
    if (e.key !== 'Escape') return
    // The name, not the place, takes this Escape.
    e.stopPropagation()
    setEditing(false)
  }
  return (
    <input
      className="machine-name-field"
      aria-label="机器名称"
      defaultValue={m.name}
      maxLength={80}
      autoFocus
      onKeyDown={key}
      onBlur={(e) => editing && save(e.currentTarget.value)}
    />
  )
}
