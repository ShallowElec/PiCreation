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
import {
  COLAB_GPUS,
  COLAB_MIN_RETRY_SECONDS,
  COLAB_URL,
  type ColabGpu,
  type ColabPending,
  type ColabPlan,
  type ColabStatus,
  type ColabVm,
  type ColabWait,
} from '@picreation/kernel/shared/calls/colab'
import { canConfirmStopped, type KeyProtection, type MachineInfo, type MachineState } from '@picreation/kernel/shared/calls/machines'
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
import { dateTime, OWN_MACHINE } from '../../labels'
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
  const owner = useStore(store, (s) => s.serverState === undefined && holds(s, 'own') && holds(s, 'admin'))
  const wanted = useStore(store, (s) => s.online) && owner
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
  return { colab: owner ? colab : null, setColab, error, again: () => setAsked((n) => n + 1) }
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
  const mayAdmin = useStore(store, (s) => holds(s, 'admin'))
  const own = useStore(store, (s) => holds(s, 'own'))
  const enabled = useStore(store, (s) => s.preferences.remoteMachines)
  const fromServers = useStore(store, (s) => s.place.from?.place === 'servers')
  const { machines: saved, error, again } = useMachines(store, enabled && server === undefined)
  const machines = enabled ? saved : null
  // A countdown to the next try, or a session whose time and cost go on.
  const now = useNow(machines?.machines.some((m) => m.state.state === 'lost' || (m.billed && m.session)) ?? false)
  const count = machines?.machines.length ?? 0
  const awaitingList = enabled && machines === null
  if (server)
    return (
      <section className="engines-part" aria-label="服务器">
        <h3 className="machines-title">服务器</h3>
        <div className="engine-grid">
          <ServerCard server={server} name={name || OWN_MACHINE.server.name} account={account} waiting={waiting} />
        </div>
      </section>
    )
  if (!mayAdmin) return null
  return (
    <section className="engines-part" aria-label="远程机器" data-setting={REMOTE_MACHINES}>
      <h3 className="machines-title">
        远程机器
        {count > 0 && <CountBadge count={count} />}
      </h3>
      {/* A list the kernel told since the ask failed is newer than the failure. */}
      {awaitingList && error ? (
        <>
          <p className="engine-problem bad machines-error">
            无法读取远程机器：{error.message}
            <button className="link" onClick={again}>
              重试
            </button>
          </p>
          <Said text={error.detail} />
        </>
      ) : awaitingList ? (
        <p className="quiet">正在读取远程机器…</p>
      ) : null}
      <div className="engine-grid">
        {machines?.machines.map((m) => (
          <MachineCard key={m.id} m={m} keyProtection={machines.keyProtection} now={now} store={store} />
        ))}
        {own && <ColabCard store={store} />}
        {(machines || (!enabled && fromServers)) && (
          <button className="machine-add" onClick={onAdd}>
            <Plus />
            <span>添加机器</span>
            {count === 0 && <small>用你自己的或租用的 Linux 机器的显卡生成，通过 SSH 连接。</small>}
            <Chip icon={<Terminal />}>ssh</Chip>
          </button>
        )}
      </div>
    </section>
  )
}

export function colabRetries({ retrySeconds }: ColabPlan) {
  const interval = retrySeconds === undefined ? '5 秒后重试，间隔逐步延长至 5 分钟' : `每 ${retrySeconds} 秒重试一次`
  return `申请被拒且没有活动会话时，${interval}。最多等待 24 小时，退出后不会自动恢复。`
}

/** datetime-local has no zone. Round-trip the choice so a missing hour at a clock change cannot silently move a booking. */
const localMinute = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)

/** An empty scheduled date is not permission to start now. The same choice survives going back from a picture's preview. */
export function useColabPlan(show: boolean, disabled: boolean) {
  const [gpu, setGpu] = useState<ColabGpu>('T4')
  const [when, setWhen] = useState<string | null>(null)
  // A number input can report an unfinished number as empty, which would silently select automatic retries.
  const [retry, setRetry] = useState('')
  if (!show) return { fields: null, plan: null }
  const startAt = when === null ? undefined : Date.parse(when)
  const now = Date.now()
  const latest = now + 24 * 60 * 60_000
  const valid = startAt === undefined || (startAt > now && startAt <= latest && localMinute(startAt) === when)
  const retrySeconds = retry === '' ? undefined : Number(retry)
  const validRetry =
    retrySeconds === undefined || (/^\d+$/.test(retry) && Number.isSafeInteger(retrySeconds) && retrySeconds >= COLAB_MIN_RETRY_SECONDS)
  const plan: ColabPlan | null = valid && validRetry ? { gpu } : null
  if (plan && startAt !== undefined) plan.startAt = startAt
  if (plan && retrySeconds !== undefined) plan.retrySeconds = retrySeconds
  const fields = (
    <>
      <div className="colab-plan">
        <select aria-label="Colab 显卡" disabled={disabled} value={gpu} onChange={(e) => setGpu(e.target.value as ColabGpu)}>
          {COLAB_GPUS.map((card) => (
            <option key={card} value={card}>
              {card}
            </option>
          ))}
        </select>
        <select
          aria-label="Colab 申请方式"
          disabled={disabled}
          value={when === null ? 'now' : 'later'}
          onChange={(e) => setWhen(e.target.value === 'now' ? null : '')}
        >
          <option value="now">立即申请</option>
          <option value="later">定时申请</option>
        </select>
        {when !== null && (
          <input
            type="datetime-local"
            aria-label="Colab 开始时间"
            min={localMinute(now + 60_000)}
            max={localMinute(latest)}
            aria-invalid={!!when && !valid}
            disabled={disabled}
            value={when}
            onChange={(e) => setWhen(e.target.value)}
          />
        )}
      </div>
      {when !== null && <p className={when && !valid ? 'engine-problem bad' : 'quiet'}>请选择未来 24 小时内的本地时间。</p>}
      <label className="machine-label colab-retry">
        重试间隔（秒）
        <input
          aria-label="Colab 重试间隔（秒）"
          inputMode="numeric"
          placeholder={`留空自动，最低 ${COLAB_MIN_RETRY_SECONDS} 秒`}
          aria-invalid={!validRetry}
          disabled={disabled}
          value={retry}
          onChange={(e) => setRetry(e.target.value)}
        />
      </label>
      {!validRetry && (
        <p className="engine-problem bad" role="alert">
          请输入不小于 {COLAB_MIN_RETRY_SECONDS} 的整数，或留空自动重试。
        </p>
      )}
    </>
  )
  return { fields, plan }
}

export function ColabWaiting({ wait }: { wait: ColabWait }) {
  return (
    <p className="engine-problem" role="status">
      {wait.kind === 'reserve' ? '预约' : '生成图片'}：{wait.gpu}。
      {wait.nextAt === undefined
        ? `正在第 ${wait.attempt} 次申请`
        : wait.attempt === 0
          ? `${dateTime(wait.nextAt)} 开始申请`
          : `已尝试 ${wait.attempt} 次，${dateTime(wait.nextAt)} 再试`}
      。最晚等到 {dateTime(wait.until)}。
    </p>
  )
}

export function ColabTarget({ vm }: { vm: ColabVm }) {
  return (
    <div className="machine-part">
      <Stat label="已绑定的虚拟机">
        {vm.name}（{vm.gpu}）
      </Stat>
      <p className="quiet">
        {vm.owned ? (
          <>
            {vm.idleAt !== undefined && vm.idleAt !== vm.expiresAt && `若持续空闲，${dateTime(vm.idleAt)} 释放。`}
            {vm.expiresAt !== undefined && `最晚 ${dateTime(vm.expiresAt)} 释放，届时会中断生成。`}
          </>
        ) : (
          '任务结束或解绑都不会关机，请在 Colab 中自行停止。'
        )}
      </p>
    </div>
  )
}

/** The personal Colab CLI is local-only: it is deliberately absent from shared servers and members' settings. */
function ColabCard({ store }: { store: Store }) {
  const { colab: status, setColab, error: unread, again } = useColab(store, true)
  const [working, setWorking] = useState('')
  const [failed, setError] = useState<Worded | null>(null)
  const [reserving, setReserving] = useState(false)
  const [release, setRelease] = useState<string | null>(null)
  const busy = !!working
  const { fields, plan } = useColabPlan(reserving, busy)
  const change = (label: string, reply: Promise<ColabStatus>) => {
    setWorking(label)
    setError(null)
    void reply
      .then(
        (updated) => {
          setColab(updated)
          setReserving(false)
          setRelease(null)
        },
        (reason: unknown) => setError(act.wordsOf(reason)),
      )
      .finally(() => setWorking(''))
  }
  // A link from the billing pill still needs to reach release and recovery when remote machines are hidden.
  if (status && !status.available && !status.vm && !status.held.length && !status.pending.length && !status.unread) return null
  const cli = status?.cli
  const missing = cli === 'missing' || cli === 'unsupported'
  const account = status?.account
  const vm = status?.vm
  const wait = status?.waiting
  const releasing = status?.held.some((gpu) => gpu.releasing)
  const acquiring = wait?.nextAt === undefined ? '申请中' : '等待申请'
  const active = status?.held.some((gpu) => gpu.confirming) ? '正在确认释放' : releasing ? '释放中' : wait ? acquiring : '生成中'
  const idle = status?.available && !status.busy && !missing
  const choose = idle && status.added && !status.blocked && !vm && account
  return (
    <Card className="machine-card">
      <header className="engine-card-head">
        <span className="machine-title">
          <span className="machine-name">
            <EngineIcon />
            {status?.name ?? 'Google Colab'}
          </span>
        </span>
        {status?.busy ? (
          <Status tone="info">{active}</Status>
        ) : (
          <Status tone={status?.added ? 'ok' : 'neutral'}>{vm ? '已绑定' : status?.added ? '已添加' : '未添加'}</Status>
        )}
      </header>
      {working && <span role="status">{working}</span>}
      {!status && !unread && <p className="quiet">正在检查 Colab…</p>}
      {missing && (
        <>
          <p className="engine-problem bad">
            {status?.message ?? '请先安装 Google Colab CLI'}
            <br />
            <code>uv tool install google-colab-cli==0.8.1</code>
          </p>
          <Said text={status?.detail} />
        </>
      )}
      <Problem why={failed ?? unread ?? status?.failure} />
      <Problem why={status?.unread} />
      {status?.pending.length ? <Chip tone="warn">GPU 未释放</Chip> : null}
      {status?.pending.map((gpu) => (
        <ColabLeft key={gpu.id} gpu={gpu} onStatus={setColab} />
      ))}
      {account && (
        <div className="machine-part">
          <span className="machine-host">{account.email}</span>
          <div className="engine-stats">
            {account.balance !== undefined && <Stat label="剩余">{account.balance} 计算单元</Stat>}
            {account.rate !== undefined && <Stat label="当前用量">{account.rate} 单元/时</Stat>}
          </div>
          {account.warning && <p className="engine-problem">{account.warning}</p>}
        </div>
      )}
      {wait && !releasing && (
        <div className="machine-remove">
          <ColabWaiting wait={wait} />
          <button className="link" disabled={busy} onClick={() => change('正在取消…', api.colabRelease(wait.id))}>
            取消等待
          </button>
        </div>
      )}
      {vm && !releasing && (
        <>
          <ColabTarget vm={vm} />
          {vm.owned && release === vm.id ? (
            <Ask
              text={`释放「${vm.name}」会关闭虚拟机并中断正在生成的任务。`}
              action="确认释放"
              onYes={() => {
                setRelease(null)
                change('正在释放…', api.colabRelease(vm.id))
              }}
              onNo={() => setRelease(null)}
            />
          ) : (
            <div className="machine-remove">
              {vm.owned ? (
                <button className="link" disabled={busy} onClick={() => setRelease(vm.id)}>
                  释放
                </button>
              ) : (
                <>
                  <button className="link" disabled={busy || status?.busy} onClick={() => change('正在解绑…', api.colabBind(null))}>
                    解绑
                  </button>
                  <a className="link" href={COLAB_URL} target="_blank" rel="noreferrer">
                    打开 Colab
                  </a>
                </>
              )}
            </div>
          )}
        </>
      )}
      {choose && reserving ? (
        <div className="machine-part">
          {fields}
          {plan && <p className="quiet">{colabRetries(plan)}</p>}
          <p className="quiet">分配后自动绑定并消耗计算单元。空闲 10 分钟或累计 60 分钟自动释放，即使正在生成也会中断。</p>
          <div className="machine-remove">
            <button className="link" disabled={busy} onClick={() => setReserving(false)}>
              返回
            </button>
            <button className="pill primary" disabled={busy || !plan} onClick={() => plan && change('正在预约…', api.colabReserve(plan))}>
              确认预约
            </button>
          </div>
        </div>
      ) : (
        <>
          {choose && (
            <div className="machine-part">
              {choose.sessions.length === 0 && <p className="quiet">暂无可绑定的虚拟机。生成图片时也可按次申请 GPU。</p>}
              {choose.sessions.map((session) => (
                <div className="machine-remove" key={session.id}>
                  <span className="machine-host">{session.name}</span>
                  <Chip>{session.gpu}</Chip>
                  <button
                    className="link"
                    aria-label={`绑定 ${session.name}`}
                    disabled={busy || session.busy}
                    onClick={() => change('正在绑定…', api.colabBind(session.id))}
                  >
                    {session.busy ? '忙碌中' : '绑定'}
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="engine-actions">
            {idle && !account && !vm && (
              <button className="pill primary" disabled={busy} onClick={() => change('等待 Google 授权…', api.colabLogin())}>
                登录 Google
              </button>
            )}
            {idle && account && !status.added && (
              <button className="pill primary" disabled={busy} onClick={() => change('正在添加…', api.colabConfigure('Google Colab'))}>
                添加 Colab
              </button>
            )}
            {choose && (
              <button className="pill" disabled={busy} onClick={() => setReserving(true)}>
                预约 GPU
              </button>
            )}
            {idle && (
              <button className="link" disabled={busy} onClick={() => change('正在刷新…', api.colabRefresh())}>
                刷新账号
              </button>
            )}
            {(missing || unread) && (
              <button
                className="link"
                disabled={busy}
                onClick={() => {
                  setError(null)
                  again()
                }}
              >
                检查
              </button>
            )}
            {status?.added && !vm && !status.busy && (
              <button
                className="link quiet-link"
                disabled={busy || !!status.unread || status.held.length + status.pending.length > 0}
                onClick={() => change('正在移除…', api.colabConfigure(null))}
              >
                移除
              </button>
            )}
          </div>
          {idle && !account && !vm && (
            <details className="quiet">
              <summary>已有 Colab CLI 账号？</summary>
              在终端运行 <code>colab sessions</code> 登录后，点「刷新账号」。
            </details>
          )}
        </>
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
  const localOwner = useStore(store, (s) => s.principal.kind === 'owner')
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
      <MachineSession m={m} now={now} localOwner={localOwner} />
      {/* A new session, even on the same machine, must never inherit the previous one's confirmation. */}
      {localOwner && canConfirmStopped(m) && <ConfirmStopped key={m.session.startedAt} id={m.id} startedAt={m.session.startedAt} />}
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

/** Only the machines channel can clear the session. Until then, keep its figures and prevent a second submission. */
function ConfirmStopped({ id, startedAt }: { id: string; startedAt: number }) {
  const [step, setStep] = useState<'asking' | 'saving' | Worded | null>(null)
  const confirm = () => {
    setStep('saving')
    void api.machineConfirmStopped(id, startedAt).catch((error: unknown) => setStep(act.wordsOf(error)))
  }
  if (step === 'saving') return <span role="status">正在结束本地计时…</span>
  return (
    <div className="machine-part">
      {step === 'asking' ? (
        <Ask
          text="请先在云平台核实这台机器已停机或释放。确认后仅结束本地计时并停止自动重连，不会操作云平台。"
          action="确认结束本地计时"
          onYes={confirm}
          onNo={() => setStep(null)}
        />
      ) : (
        <div className="machine-remove">
          {step && <Problem why={step} />}
          <button className="pill" onClick={() => setStep('asking')}>
            已在平台停机/释放
          </button>
        </div>
      )}
    </div>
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
