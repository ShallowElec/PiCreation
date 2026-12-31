/**
 * While a remote machine paid for by the time is billing (`billingNow`), a pill in the header for it, so what it costs is
 * never out of sight: a dot that pulses while the machine is connected, its name under how its connection stands, the
 * countdown to the next try of a lost one, this session's cost, and the idle countdown, 生成中 while a job holds it,
 * with 保持开机 +15 分钟 beside it. Google Colab has one too, first in line, while waiting for or holding a GPU, or when
 * its release cannot be confirmed. Two pills at most, then how many more. A pill takes the page to its
 * machine's card in 引擎与平台. In a browser, leaving the page while a machine would go on billing with nothing to shut it
 * down asks first; the desktop app asks natively as it quits (main/quitGuard.ts).
 */
import { useEffect, useRef, useState } from 'react'
import type { ColabHeld, ColabStatus } from '@picreation/kernel/shared/calls/colab'
import { billingNow, staysBilling, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { api } from '../bridge'
import { Clock, Close, IconButton, Power } from '../icons'
import { jump, placeAt } from '../places/places'
import { shell } from '../shell'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { Chip, CountBadge, Stat, StatusDot } from '../ui/labels'
import { register } from '../unsaved'
import { idleLook, idleWords, IdleCountdown, machineCard, sessionNow } from './settings/MachineBilling'
import { machineLook, NextTry, REMOTE_MACHINES, useColab, useMachines, useNow } from './settings/Machines'
import { timeLeft } from './settings/primitives'

/** Pills shown side by side; the rest are counted. */
const SHOWN = 2

/** How long 保持开机 keeps a machine on past its idle shutdown, in minutes. */
const KEEP_MINUTES = 15

export function BillingPills({ store }: { store: Store }) {
  const on = useStore(store, (s) => s.preferences.remoteMachines)
  const { machines } = useMachines(store, on)
  const { colab } = useColab(store)
  const billing = on ? (machines?.machines.filter(billingNow) ?? []) : []
  const now = useNow(billing.length > 0 || !!colab?.held.length)
  const left = !!colab && (colab.pending.length > 0 || colab.unread !== undefined)
  useLeaveWarning(billing.some(staysBilling) || left)
  const pills = [
    ...(left ? [<ColabPill key="unreleased" colab={colab} now={now} store={store} />] : []),
    ...(colab?.held.map((gpu) => <ColabPill key={gpu.id} colab={colab} gpu={gpu} now={now} store={store} />) ?? []),
    ...billing.map((m) => <Pill key={m.id} m={m} now={now} store={store} />),
  ]
  if (!pills.length) return null
  const more = (count: number, look: string) =>
    count > 0 && (
      <button
        className={`billing-more ${look}`}
        aria-label={`另有 ${count} 台机器在计费`}
        data-tip={`另有 ${count} 台机器在计费`}
        onClick={() => jump(store, placeAt('engine'))}
      >
        <CountBadge count={count} />
      </button>
    )
  return (
    <div className="billing-pills">
      {pills.slice(0, SHOWN)}
      {more(pills.length - SHOWN, 'past-shown')}
      {/* Where the header has room for the first pill alone (header.css). */}
      {more(pills.length - 1, 'past-first')}
    </div>
  )
}

function Pill({ m, now, store }: { m: MachineInfo; now: number; store: Store }) {
  const session = sessionNow(m, now)
  const idle = idleLook(m, now)
  const failed = m.idle?.shutdown?.failed
  // A machine the app lost goes on billing out of its reach, which the pill says instead of calling it running.
  const look = m.state.state === 'connected' ? { tone: 'ok' as const, label: '运行中' } : machineLook(m.state)
  // In a narrow header only the figures stay beside the dot.
  const tip = `${m.name}：${[look.label, idleWords(idle)].filter(Boolean).join('，')}。在「引擎与平台」查看`
  return (
    <div className="billing-pill" role="group" aria-label={`${m.name} 计费中`}>
      <button className="billing-pill-main" data-tip={tip} onClick={() => jump(store, machineCard(m.id))}>
        <StatusDot tone={look.tone} />
        <Stat label={look.label}>{m.name}</Stat>
        <NextTry state={m.state} now={now} />
        {session?.cost ? (
          <Stat label="本次花费" mono>
            {money(session.cost)}
          </Stat>
        ) : (
          session && (
            <Stat label="已运行" mono>
              {timeLeft(session.seconds)}
            </Stat>
          )
        )}
        {idle && idle.kind !== 'off' && (
          <Stat label="空闲关机">
            <IdleCountdown idle={idle} />
          </Stat>
        )}
        {failed && (
          <span className="machine-tip" data-tip={failed}>
            <Chip tone="danger">关机失败</Chip>
          </span>
        )}
      </button>
      {m.idleShutdown && m.state.state === 'connected' && (
        <IconButton label={`保持开机 +${KEEP_MINUTES} 分钟`} onClick={() => void api.machineKeep(m.id, KEEP_MINUTES).catch(act.failed)}>
          <Clock />
          <span className="ui-mono">+{KEEP_MINUTES}</span>
        </IconButton>
      )}
    </div>
  )
}

/** A wait and its allocation share a single held id. A wait has no billed time. */
function ColabPill({ colab, gpu, now, store }: { colab: ColabStatus; gpu?: ColabHeld; now: number; store: Store }) {
  const [cancelling, setCancelling] = useState(false)
  const wait = gpu?.waiting && !gpu.releasing ? colab.waiting : undefined
  const vm = gpu?.reserved && !gpu.releasing ? colab.vm : undefined
  // The narrow header may hide the label. Announce the transition, not every visit to a page holding the same GPU.
  const requested = useRef<typeof wait>(undefined)
  useEffect(() => {
    if (requested.current && gpu && !gpu.waiting && !gpu.releasing) toast(`Colab 已分配 ${requested.current.gpu}`)
    requested.current = wait
  }, [gpu, wait])
  const deadline = vm?.idleAt !== undefined && !gpu?.running ? Math.min(vm.idleAt, vm.expiresAt ?? Infinity) : vm?.expiresAt
  const state = () => {
    if (!gpu) return colab.unread === undefined ? 'GPU 未释放' : '无法读取任务记录'
    if (gpu.confirming) return '正在确认释放'
    if (gpu.releasing) return '释放中'
    if (wait) return cancelling ? '正在取消' : `${wait.nextAt === undefined ? '正在申请' : '等待'} ${wait.gpu}`
    if (vm) return `${gpu.running ? '生成中' : '已绑定'} ${vm.gpu}`
    return gpu.waiting ? '申请中' : '占用中'
  }
  const label = state()
  return (
    <div className="billing-pill" role="group" aria-label={`${colab.name} ${label}`}>
      <button
        className="billing-pill-main"
        data-tip={`${colab.name}：${label}。在「引擎与平台」查看`}
        onClick={() => jump(store, { ...placeAt('engine'), setting: REMOTE_MACHINES })}
      >
        <StatusDot tone={!gpu ? 'warn' : gpu.waiting ? 'info' : 'ok'} />
        <span role="status">
          <Stat label={label}>{colab.name}</Stat>
        </span>
        {wait?.nextAt !== undefined && (
          <Stat label={wait.attempt ? '下次尝试' : '开始申请'} mono>
            {wait.nextAt > now ? timeLeft((wait.nextAt - now) / 1000) : '即将开始'}
          </Stat>
        )}
        {deadline !== undefined ? (
          <Stat label="自动释放" mono>
            {deadline > now ? timeLeft((deadline - now) / 1000) : '已到期'}
          </Stat>
        ) : (
          gpu?.since !== undefined &&
          !gpu.waiting && (
            <Stat label="已运行" mono>
              {timeLeft((now - gpu.since) / 1000)}
            </Stat>
          )
        )}
      </button>
      {wait && (
        <IconButton
          label="取消等待"
          disabled={cancelling}
          onClick={() => {
            setCancelling(true)
            void api
              .colabRelease(wait.id)
              .catch(act.failed)
              .finally(() => setCancelling(false))
          }}
        >
          <Close />
        </IconButton>
      )}
      {!gpu && colab.pending.length > 0 && (
        <IconButton label="释放" name="释放" onClick={() => colab.pending.forEach(({ id }) => void api.colabRelease(id).catch(act.failed))}>
          <Power />
        </IconButton>
      )}
    </div>
  )
}

/**
 * Has a browser ask before the page is closed or left while `billing`: a browser shows its own words and buttons, and
 * none at all for a page that never had a click. The desktop app asks natively as it quits instead (`quitGuard.ts`).
 */
function useLeaveWarning(billing: boolean) {
  useEffect(
    () => (shell || !billing ? undefined : register({ isOfWindow: true, left: () => '仍有机器在计费', save: () => Promise.resolve(true) })),
    [billing],
  )
}
