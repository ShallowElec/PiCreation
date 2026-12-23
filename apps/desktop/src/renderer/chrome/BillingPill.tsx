/**
 * While a remote machine paid for by the time is billing (`billingNow`), a pill beside ✦ for it, so what it costs is
 * never out of sight: a dot that pulses while the machine is connected, its name under how its connection stands, the
 * countdown to the next try of a lost one, this session's cost, and the idle countdown, 生成中 while a job holds it,
 * with 保持开机 +15 分钟 beside it. Google Colab has one too, first in line, while a task holds its GPU, or an ended task's
 * was not seen to be given back or cannot be told of. Two pills at most, then how many more. A pill takes the page to its
 * machine's card in 引擎与平台. In a browser, leaving the page while a machine would go on billing with nothing to shut it
 * down asks first; the desktop app asks natively as it quits (main/quitGuard.ts).
 */
import { useEffect } from 'react'
import type { ColabHeld, ColabStatus } from '@picreation/kernel/shared/calls/colab'
import { billingNow, staysBilling, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { api } from '../bridge'
import { Clock, IconButton, Power } from '../icons'
import { jump, placeAt } from '../places/places'
import { shell } from '../shell'
import { isReloading, useStore, type Store } from '../store'
import { Chip, CountBadge, Stat, StatusDot } from '../ui/labels'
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

/**
 * Google Colab's pill: for the GPU a task holds, `gpu`, or else for those not seen to be given back, which it gives back,
 * or for there being no telling, where its card names the way out.
 */
function ColabPill({ colab, gpu, now, store }: { colab: ColabStatus; gpu?: ColabHeld; now: number; store: Store }) {
  const unreleased = colab.unread === undefined ? 'GPU 未释放' : '无法读取任务记录'
  const label = !gpu ? unreleased : gpu.confirming ? '正在确认释放' : gpu.releasing ? '释放中' : '占用中'
  return (
    <div className="billing-pill" role="group" aria-label={`${colab.name} ${label}`}>
      <button
        className="billing-pill-main"
        data-tip="在「引擎与平台」查看"
        onClick={() => jump(store, { ...placeAt('engine'), setting: REMOTE_MACHINES })}
      >
        <StatusDot tone={gpu ? 'ok' : 'warn'} />
        <Stat label={label}>{colab.name}</Stat>
        {gpu?.since !== undefined && (
          <Stat label="已运行" mono>
            {timeLeft((now - gpu.since) / 1000)}
          </Stat>
        )}
      </button>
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
 * none at all for a page that never had a click. The desktop app's window has its quit asked natively instead, and
 * Electron would quietly keep a window open that asked here.
 */
function useLeaveWarning(billing: boolean) {
  useEffect(() => {
    if (shell || !billing) return
    const warn = (e: BeforeUnloadEvent) => {
      if (!isReloading()) e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [billing])
}
