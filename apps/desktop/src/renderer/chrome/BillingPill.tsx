/**
 * While a remote machine paid for by the time is billing (`billingNow`), a pill beside ✦ for it, so what it costs is
 * never out of sight: a dot that pulses while the machine is connected, its name under how its connection stands, the
 * countdown to the next try of a lost one, this session's cost, and the idle countdown, 生成中 while a job holds it,
 * with 保持开机 +15 分钟 beside it. Two pills at most, then how many more. A pill takes the page to its machine's card
 * in 引擎与平台. In a browser, leaving the page while a machine would go on billing with nothing to shut it down asks
 * first; the desktop app asks natively as it quits (main/quitGuard.ts).
 */
import { useEffect } from 'react'
import { billingNow, staysBilling, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { api } from '../bridge'
import { Clock, IconButton } from '../icons'
import { placeAt } from '../places/places'
import { shell } from '../shell'
import { isReloading, useStore, type Store } from '../store'
import { Chip, CountBadge, Stat, StatusDot } from '../ui/labels'
import { idleLook, IdleCountdown, machineCard, sessionNow } from './settings/MachineBilling'
import { machineLook, NextTry, useMachines, useNow } from './settings/Machines'
import { timeLeft } from './settings/primitives'

/** Pills shown side by side; the rest are counted. */
const SHOWN = 2

/** How long 保持开机 keeps a machine on past its idle shutdown, in minutes. */
const KEEP_MINUTES = 15

export function BillingPills({ store }: { store: Store }) {
  const on = useStore(store, (s) => s.preferences.remoteMachines)
  const { machines } = useMachines(store, on)
  const billing = on ? (machines?.machines.filter(billingNow) ?? []) : []
  const now = useNow(billing.length > 0)
  useLeaveWarning(billing.some(staysBilling))
  if (!billing.length) return null
  const more = billing.length - SHOWN
  return (
    <div className="billing-pills">
      {billing.slice(0, SHOWN).map((m) => (
        <Pill key={m.id} m={m} now={now} store={store} />
      ))}
      {more > 0 && (
        <button
          className="billing-more"
          aria-label={`另有 ${more} 台机器在计费`}
          data-tip={`另有 ${more} 台机器在计费`}
          onClick={() => store.set({ place: placeAt('engine') })}
        >
          <CountBadge count={more} />
        </button>
      )}
    </div>
  )
}

function Pill({ m, now, store }: { m: MachineInfo; now: number; store: Store }) {
  const session = sessionNow(m, now)
  const idle = idleLook(m, now)
  const failed = m.idle?.shutdown?.failed
  // A machine the app lost goes on billing out of its reach, which the pill says instead of calling it running.
  const look = m.state.state === 'connected' ? { tone: 'ok' as const, label: '运行中' } : machineLook(m.state)
  return (
    <div className="billing-pill" role="group" aria-label={`${m.name} 计费中`}>
      <button className="billing-pill-main" data-tip="在引擎与平台中查看这台机器" onClick={() => store.set({ place: machineCard(m.id) })}>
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
