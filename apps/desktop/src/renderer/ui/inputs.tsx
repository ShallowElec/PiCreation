/**
 * The kit's controls: an on/off switch, a search field and tabs. A choice of two to four is `Choice` in
 * canvas/controls.tsx, and an icon button is `IconButton` in icons.tsx.
 */
import type { KeyboardEvent } from 'react'
import { Search } from '../icons'
import { CountBadge } from './labels'

/**
 * Something that is on or off. It is a button, so Space and Enter flip it as a click does and it takes the focus in
 * the tab order; `role=switch` has it read out as on or off rather than as pressed.
 */
export const Switch = ({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean
  label: string
  disabled?: boolean
  onChange(checked: boolean): void
}) => (
  <button
    type="button"
    className="ui-switch"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
  >
    <span className="ui-switch-thumb" />
  </button>
)

/** A field that narrows a list as it is typed in; `label` names it for screen readers, the grey hint says what it matches. */
export const SearchField = ({
  value,
  label,
  placeholder,
  onChange,
}: {
  value: string
  label: string
  placeholder?: string
  onChange(value: string): void
}) => (
  <label className="ui-search">
    <Search />
    <input type="search" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
  </label>
)

export interface Tab {
  value: string
  label: string
  /** A badge after the label. */
  count?: number
  countTone?: 'neutral' | 'accent' | 'danger'
  /** Keeps a badge's room while there is no count, so a tab that counts does not push the others aside as it starts to. */
  room?: boolean
}

/**
 * Tabs above a page's panel. As the ARIA tabs pattern has it, only the chosen tab is in the tab order, and the arrow
 * keys, Home and End choose another and move the focus to it, so the row is one stop for the keyboard.
 */
export function Tabs({
  tabs,
  value,
  label,
  onChange,
}: {
  tabs: readonly Tab[]
  value: string
  label: string
  onChange(value: string): void
}) {
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.findIndex((t) => t.value === value)
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[e.key]
    if (next === undefined || !tabs.length) return
    e.preventDefault()
    const i = (next + tabs.length) % tabs.length
    const tab = tabs[i]
    if (!tab) return
    onChange(tab.value)
    ;(e.currentTarget.children[i] as HTMLElement | undefined)?.focus()
  }
  return (
    <div className="ui-tabs" role="tablist" aria-label={label} onKeyDown={key}>
      {tabs.map((t) => (
        <button
          key={t.value}
          type="button"
          role="tab"
          aria-selected={t.value === value}
          tabIndex={t.value === value ? 0 : -1}
          onClick={() => t.value !== value && onChange(t.value)}
        >
          {t.label}
          {t.count !== undefined ? (
            <CountBadge count={t.count} tone={t.countTone} />
          ) : (
            t.room && (
              <span className="ui-count-room" aria-hidden="true">
                <CountBadge count={0} />
              </span>
            )
          )}
        </button>
      ))}
    </div>
  )
}
