/** The pieces every settings section is built from, so the sections look and save alike. */
import type { ReactNode } from 'react'
import type { Preferences } from '@picreation/kernel/shared/api'
import { sizeText } from '@picreation/kernel/shared/size'
import * as act from '../../actions'
import { IconButton, Undo } from '../../icons'
import { isEnter } from '../../keys'
import { Said } from '../../said'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Card, Chip, Stat } from '../../ui/labels'
import { SETTINGS, type SettingDef, type SettingId } from './settingsIndex'

/** A titled group of settings or of list items, on one quiet field of tone. */
export function Group({ title, note, children }: { title?: ReactNode; note?: string | undefined; children: ReactNode }) {
  return (
    <section className="settings-group">
      {title && <h3>{title}</h3>}
      {note && <p>{note}</p>}
      <Card className="settings-group-body">{children}</Card>
    </section>
  )
}

/**
 * A row's place in the settings index: its id, which a search's result scrolls to; whether that result chose it, which
 * marks it; and, while it differs from its default, how it goes back, which marks it 已修改.
 */
export interface Mark {
  id: string
  found: boolean
  reset?: (() => void) | undefined
}

/**
 * One setting: its name and one sentence on what it does on the left, its control at the right edge. `detail` is a
 * value shown under the sentence, such as a path, that is too long to sit beside the control.
 */
export function Row({
  label,
  note,
  detail,
  className,
  mark,
  children,
}: {
  label: string
  note?: ReactNode
  detail?: ReactNode
  className?: string
  mark?: Mark
  children?: ReactNode
}) {
  return (
    <div
      className={className ? `pref ${className}` : 'pref'}
      data-setting={mark?.id}
      data-found={mark?.found || undefined}
      data-modified={mark?.reset ? true : undefined}
    >
      <div className="pref-label">
        <span className="pref-name">
          {label}
          {mark?.reset && (
            <>
              <Chip tone="accent">已修改</Chip>
              <IconButton label="恢复默认" small onClick={mark.reset}>
                <Undo />
              </IconButton>
            </>
          )}
        </span>
        {note && <small>{note}</small>}
        {detail && <div className="pref-detail">{detail}</div>}
      </div>
      {children !== undefined && <div className="pref-control">{children}</div>}
    </div>
  )
}

/** Where the index's setting `id` stands: whether a search chose it, and its reset while it differs from its default. */
export function useMark(store: Store, id: SettingId): Mark {
  const def: SettingDef = SETTINGS[id]
  const modified = useStore(store, (s) => def.modified?.(s) ?? false)
  const found = useStore(store, (s) => s.place.setting === id)
  return { id, found, reset: modified ? () => def.reset?.(store) : undefined }
}

/**
 * A setting of the index's, `id`, with its label and note from there; `label` and `note` replace them with ones that
 * depend on the state, the note with nothing when null.
 */
export function Setting({
  store,
  id,
  label,
  note,
  detail,
  className,
  children,
}: {
  store: Store
  id: SettingId
  label?: string
  note?: ReactNode
  detail?: ReactNode
  className?: string
  children: ReactNode
}) {
  const def: SettingDef = SETTINGS[id]
  return (
    <Row
      label={label ?? def.label}
      note={note === undefined ? def.note : note}
      detail={detail}
      {...(className && { className })}
      mark={useMark(store, id)}
    >
      {children}
    </Row>
  )
}

/** A line under the groups: when something was last checked, or why it failed, and the action that checks again. */
/** A line under a group, with its links; `detail` is what the system said of a failure it tells. */
export function Foot({
  text,
  detail,
  bad,
  children,
}: {
  text?: string | undefined
  detail?: string | undefined
  bad?: boolean
  children: ReactNode
}) {
  return (
    <div className="library-foot">
      <span className={bad ? 'bad' : ''}>{text}</span>
      <span className="links">{children}</span>
      <Said text={detail} />
    </div>
  )
}

/** The preferences, and how to change some of them: the change shows at once and is saved behind it. */
export function usePreferences(store: Store): [Preferences, (patch: Partial<Preferences>) => void] {
  const preferences = useStore(store, (s) => s.preferences)
  return [preferences, (patch) => act.savePreferences(store, patch)]
}

/**
 * An amount of money as typed: null when nothing is, undefined when it is not a number above zero. A Chinese input
 * method types full-width digits and full stops.
 */
export function typedAmount(typed: string): number | null | undefined {
  const text = typed
    .trim()
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/[。．]/g, '.')
  if (!text) return null
  const amount = Number(text)
  return Number.isFinite(amount) && amount > 0 ? amount : undefined
}

/** Time left in two units at most: 40 秒, 2 分 10 秒, 45 分, 1 小时 5 分. */
export function timeLeft(seconds: number): string {
  const s = Math.max(1, Math.round(seconds))
  if (s < 60) return `${s} 秒`
  if (s < 600) return s % 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s / 60} 分`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} 分`
  return m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m / 60} 小时`
}

/** Bytes in words: 1.2 GB, 340 MB. */
export const bytes = (n: number | undefined): string => (n === undefined ? '' : sizeText(n))

/** How long a download still takes and how fast it comes in, each 「—」 until it is known. */
export const Pace = ({ etaSeconds, bytesPerSecond }: { etaSeconds?: number | undefined; bytesPerSecond?: number | undefined }) => (
  <>
    <Stat label="剩余" mono>
      {etaSeconds === undefined ? '—' : `约 ${timeLeft(etaSeconds)}`}
    </Stat>
    <Stat label="速度" mono>
      {bytesPerSecond === undefined ? '—' : `${bytes(bytesPerSecond)}/s`}
    </Stat>
  </>
)

/**
 * Bytes so far out of the whole, the whole as every other place gives a size (`bytes`), so one file has one size
 * everywhere: 15.1 / 22.4 GB in one unit, as one figure, or 30 MB / 1.8 GB while the part done is in a smaller unit,
 * so the first tens of megabytes of a few gigabytes count up rather than stay at 0.0.
 */
export function amount(done: number, size: number | undefined): string {
  if (size === undefined) return bytes(done)
  if (done <= 0) return `0 / ${bytes(size)}`
  const [doneText, whole] = [bytes(done), bytes(size)]
  const unit = (text: string) => text.slice(text.lastIndexOf(' '))
  return unit(doneText) === unit(whole) ? `${doneText.slice(0, doneText.lastIndexOf(' '))} / ${whole}` : `${doneText} / ${whole}`
}

/**
 * A size a rule sets in whole gibibytes, such as the server's 2 GiB disk floor, as the rule says it, 2 GB, where `bytes`
 * would make an odd 2.1 GB of it; any other size as `bytes` says it.
 */
export const ruleBytes = (n: number): string => (n > 0 && n % 2 ** 30 === 0 ? `${n / 2 ** 30} GB` : bytes(n))

/** A port, taken on Enter or on leaving the field; one outside 1024 to 65535 goes back to `value`, with a toast. */
export function PortInput({ value, label, onChange }: { value: number; label: string; onChange(port: number): void }) {
  return (
    <input
      className="pref-input port-field"
      defaultValue={value}
      inputMode="numeric"
      aria-label={label}
      onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()}
      onBlur={(e) => {
        const port = Number(e.currentTarget.value.trim())
        if (port === value) return
        if (Number.isInteger(port) && port >= 1024 && port <= 65535) return onChange(port)
        e.currentTarget.value = String(value)
        toast('端口需为 1024–65535 的整数')
      }}
    />
  )
}
