/**
 * What a remote machine paid for by the time costs, as its card in 引擎与平台 and the billing pill in the header show it:
 * this session's cost against its cap, how long it has run, the idle countdown, and on the card how it is billed and
 * shut down, changed in place (`machineSettings`). The kernel tells a session as it was when it last changed; while the
 * machine is connected its time and cost go on, so the page counts them on from the clock.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { Cost } from '@picreation/plugin-api'
import { billingNow, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { IconButton } from '../../icons'
import { isEnter } from '../../keys'
import { placeAt, type Where } from '../../places/places'
import { useStore, type Store } from '../../store'
import { Switch } from '../../ui/inputs'
import { Chip, Stat, StatusDot } from '../../ui/labels'
import { Meter, Ring } from '../../ui/meters'
import { timeLeft, typedAmount } from './primitives'

/** Machine `id`'s card in 引擎与平台, or its cap's field there, where a fix or a pill takes the page. */
export const machineCard = (id: string, field?: 'cap'): Where => ({ ...placeAt('engine'), setting: field ? `${id}.cap` : id })

/** How long machine `m`'s session has lasted and what it cost by `now`; null without a session. */
export function sessionNow(m: MachineInfo, now: number): { seconds: number; cost?: Cost } | null {
  const s = m.session
  if (!s) return null
  const told = s.runSeconds + s.standingSeconds
  // The kernel counts a connected machine on to now, and keeps what it counted once the connection goes.
  const seconds = m.state.state === 'connected' ? Math.max(told, (now - s.startedAt) / 1000) : told
  if (!s.cost) return { seconds }
  const going = m.rate?.currency === s.cost.currency ? (m.rate.amount * seconds) / 3600 : 0
  return { seconds, cost: { ...s.cost, amount: Math.max(s.cost.amount, going) } }
}

/**
 * Where machine `m`'s idle shutdown stands at `now`: off, held by a job, counting down `left` ms of `of`, or due; null
 * while it is not connected, as only a connected worker tells it.
 */
export type IdleLook = { kind: 'off' | 'busy' | 'due' } | { kind: 'counting'; left: number; of: number }

export function idleLook(m: MachineInfo, now: number): IdleLook | null {
  const idle = m.idle
  if (!idle) return null
  if (idle.since === null) return { kind: m.idleShutdown ? 'busy' : 'off' }
  if (idle.shutdownAt === null) return { kind: 'off' }
  const left = idle.shutdownAt - now
  return left > 0 ? { kind: 'counting', left, of: idle.shutdownAt - idle.since } : { kind: 'due' }
}

/** Minutes left as the countdown says them, the last one included: 12 分钟, then 1 分钟 down to the end. */
const minutesLeft = (ms: number) => `${Math.ceil(ms / 60_000)} 分钟`

/** The idle countdown in words, for a tip; empty with none. */
export function idleWords(idle: IdleLook | null): string {
  if (idle?.kind === 'counting') return `${minutesLeft(idle.left)}后空闲关机`
  return idle?.kind === 'busy' ? '生成中' : idle?.kind === 'due' ? '关机中' : ''
}

/** The idle countdown as a ring and the minutes left, 生成中 while a job holds it, or 关机中 once due. */
export function IdleCountdown({ idle, size }: { idle: IdleLook; size?: number }) {
  switch (idle.kind) {
    case 'off':
      return null
    case 'busy':
      return <Chip tone="accent">生成中</Chip>
    case 'due':
      return <Chip tone="warn">关机中</Chip>
    case 'counting':
      return (
        <span className="machine-idle">
          <Ring value={idle.left} max={idle.of} {...(size ? { size } : {})} />
          <span className="ui-digits">{minutesLeft(idle.left)}</span>
        </span>
      )
  }
}

/** The chips of a machine's billing: in a session, not counted toward the budget, a shutdown that failed and why. */
export function BillingChips({ m }: { m: MachineInfo }) {
  const failed = m.idle?.shutdown?.failed
  return (
    <>
      {billingNow(m) && <Chip icon={<StatusDot tone="warn" />}>{m.state.state === 'connected' ? '计费中' : '计费待确认'}</Chip>}
      {m.budgetCounted === false && (
        <span className="machine-tip" data-tip="币种与项目预算不同，不计入预算">
          <Chip tone="warn">不计预算</Chip>
        </span>
      )}
      {failed && (
        <span className="machine-tip" data-tip={failed}>
          <Chip tone="danger">关机失败</Chip>
        </span>
      )}
    </>
  )
}

/** A billed machine's session on its card: its cost against its cap, how long it has run, and the idle countdown. */
export function MachineSession({ m, now, localOwner }: { m: MachineInfo; now: number; localOwner: boolean }) {
  const session = m.billed ? sessionNow(m, now) : null
  if (!session) return null
  const { seconds, cost } = session
  const idle = idleLook(m, now)
  const cap = m.cap
  return (
    <span className="machine-part">
      {cap && 'hours' in cap ? (
        <Meter
          max={cap.hours}
          label="本次时长"
          valueText={`${timeLeft(seconds)} / ${cap.hours} 小时`}
          segments={[{ value: seconds / 3600, tone: 'warn' }]}
        />
      ) : cap && cost ? (
        <Meter
          max={cap.amount}
          label="本次花费"
          valueText={`${money(cost)} / ${money(cap)}`}
          segments={[{ value: cost.amount, tone: 'warn' }]}
        />
      ) : null}
      <span className="machine-stats">
        {cost && !cap && (
          <Stat label="本次花费" mono>
            {money(cost)}
          </Stat>
        )}
        <Stat label="已运行" mono>
          {timeLeft(seconds)}
        </Stat>
        {idle && idle.kind !== 'off' && (
          <Stat label="空闲关机">
            <IdleCountdown idle={idle} size={34} />
          </Stat>
        )}
      </span>
      {localOwner && m.state.state === 'connecting' && <span className="quiet">若已在平台停机或释放，请先点「断开」再确认。</span>}
    </span>
  )
}

const CURRENCIES = ['CNY', 'USD'].map((c) => ({ value: c, label: c }))

/**
 * How machine `m` is billed and shut down, changed in place: its rate and currency, its cap in the rate's currency, and
 * idle shutdown with its minutes. A fix that asks to raise the cap brings the page to the cap's field with the keys. On
 * a machine opened to several people they are as they were when it was opened, which its server shuts it down by.
 */
export function BillingSettings({ m, store }: { m: MachineInfo; store: Store }) {
  if (m.transport.kind === 'ssh' && m.transport.server) return <OpenedBilling m={m} />
  return <EditBilling m={m} store={store} />
}

/** The billing of a machine opened to several people, which its rate and cap chips show the rest of. */
function OpenedBilling({ m }: { m: MachineInfo }) {
  return (
    <div className="machine-billing">
      <span className="machine-label">计费与关机</span>
      <Stat label="空闲关机" mono>
        {m.idleShutdown ? `${m.idleMinutes ?? 15} 分钟` : '不关机'}
      </Stat>
      <p className="quiet">开放给多人使用时已定下，服务器按这些设置关机，之后不能再改。</p>
    </div>
  )
}

function EditBilling({ m, store }: { m: MachineInfo; store: Store }) {
  const save = (changes: Parameters<typeof api.machineSettings>[1]) => void api.machineSettings(m.id, changes).catch(act.failed)
  // The currency a rate is typed in before the machine has one.
  const [typedCurrency, setTypedCurrency] = useState('CNY')
  const currency = m.rate?.currency ?? typedCurrency
  const moneyCap = m.cap && 'amount' in m.cap ? m.cap : undefined
  const capAsked = useStore(store, (s) => s.place.setting === machineCard(m.id, 'cap').setting)
  const minutes = m.idleMinutes ?? 15
  return (
    <div className="machine-billing">
      <span className="machine-label">计费与关机</span>
      <div className="machine-billing-row">
        <AmountField
          label="每小时费用"
          placeholder="不计费"
          amount={m.rate?.amount}
          suffix="/时"
          // A cap belongs to a billed machine: taking the rate away takes it too.
          onSave={(amount) => save(amount === null ? { rate: null, cap: null } : { rate: { amount, currency } })}
        />
        <Choice
          value={currency}
          options={CURRENCIES}
          onChange={(c) =>
            m.rate
              ? save({ rate: { ...m.rate, currency: c }, ...(moneyCap && { cap: { ...moneyCap, currency: c } }) })
              : setTypedCurrency(c)
          }
        />
      </div>
      <div className="machine-billing-row">
        <AmountField
          label="花费上限"
          placeholder={m.cap && 'hours' in m.cap ? `${m.cap.hours} 小时` : '不限'}
          amount={moneyCap?.amount}
          setting={machineCard(m.id, 'cap').setting}
          focus={capAsked}
          disabled={!m.rate}
          onSave={(amount) => m.rate && save({ cap: amount === null ? null : { amount, currency: m.rate.currency } })}
        />
      </div>
      <IdleShutdown
        on={m.idleShutdown === true}
        minutes={minutes}
        onSwitch={(on) => save({ idleShutdown: on })}
        onMinutes={(idleMinutes) => save({ idleMinutes })}
      />
    </div>
  )
}

/** Idle shutdown's switch and its minutes, five at a time from 5 to 240, as adding a machine and its card show them. */
export function IdleShutdown({
  on,
  minutes,
  disabled = false,
  onSwitch,
  onMinutes,
}: {
  on: boolean
  minutes: number
  disabled?: boolean
  onSwitch(on: boolean): void
  onMinutes(minutes: number): void
}) {
  return (
    <div className="machine-billing-row">
      <span className="machine-label">空闲关机</span>
      <Switch label="空闲关机" checked={on} disabled={disabled} onChange={onSwitch} />
      <span className="add-stepper">
        <IconButton label="少 5 分钟" small disabled={disabled || minutes <= 5} onClick={() => onMinutes(minutes - 5)}>
          −
        </IconButton>
        <span className="ui-digits">{minutes} 分钟</span>
        <IconButton label="多 5 分钟" small disabled={disabled || minutes >= 240} onClick={() => onMinutes(minutes + 5)}>
          +
        </IconButton>
      </span>
    </div>
  )
}

/**
 * An amount typed in place: Enter or leaving the field saves it, an empty one as none (null), Escape puts the saved one
 * back. One that is not a positive number is not saved and marked. With `focus` it takes the keys once the page is in.
 * In a settings row, `inRow`, the row's label names it, so its own label is read out but not shown.
 */
export function AmountField({
  label,
  placeholder,
  amount,
  suffix,
  setting,
  focus,
  disabled,
  inRow,
  onSave,
}: {
  label: string
  placeholder: string
  amount: number | undefined
  suffix?: string
  setting?: string | undefined
  focus?: boolean
  disabled?: boolean
  inRow?: boolean
  onSave(amount: number | null): void
}) {
  const saved = amount === undefined ? '' : String(amount)
  const [text, setText] = useState(saved)
  const [bad, setBad] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  // What the kernel tells, after this save or another page's, replaces what was typed.
  useEffect(() => setText(saved), [saved])
  useEffect(() => {
    if (!focus) return
    // The place takes the keys as it arrives, after its parts do; the field takes them in the frame after.
    const frame = requestAnimationFrame(() => field.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [focus])
  const commit = () => {
    const typed = typedAmount(text)
    setBad(typed === undefined)
    if (typed === undefined || typed === (amount ?? null)) return
    onSave(typed)
  }
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isEnter(e)) commit()
    if (e.key !== 'Escape') return
    // The field, not the place, takes this Escape.
    e.stopPropagation()
    setText(saved)
    setBad(false)
  }
  return (
    <label className={`add-input machine-amount${bad ? ' bad' : ''}`} data-setting={setting}>
      {!inRow && <span className="add-field-label">{label}</span>}
      <span className="add-input-box">
        <input
          ref={field}
          aria-label={label}
          aria-invalid={bad || undefined}
          value={text}
          inputMode="decimal"
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={key}
          onBlur={commit}
        />
        {suffix && <span className="quiet">{suffix}</span>}
      </span>
    </label>
  )
}
