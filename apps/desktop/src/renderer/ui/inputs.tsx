/**
 * The kit's controls: an on/off switch, a search field, a field for a secret and tabs. A choice of two to four is `Choice` in
 * canvas/controls.tsx, and an icon button is `IconButton` in icons.tsx.
 */
import type { ComponentProps, KeyboardEvent, Ref } from 'react'
import { Search } from '../icons'
import { CountBadge } from './labels'

/**
 * Something that is on or off. It is a button, so Space and Enter flip it as a click does and it takes the focus in
 * the tab order; `role=switch` has it read out as on or off rather than as pressed.
 */
export const Switch = ({
  checked,
  label,
  tip,
  disabled,
  onChange,
}: {
  checked: boolean
  label: string
  tip?: string | undefined
  disabled?: boolean
  onChange(checked: boolean): void
}) => (
  <button
    type="button"
    className="ui-switch"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    data-tip={tip}
    aria-description={tip}
    disabled={disabled}
    onClick={() => onChange(!checked)}
  >
    <span className="ui-switch-thumb" />
  </button>
)

/**
 * A field that narrows a list as it is typed in; `label` names it for screen readers, the grey hint says what it matches.
 * `ref` is its text field, for a page that hands it the keyboard.
 */
export const SearchField = ({
  value,
  label,
  placeholder,
  onChange,
  ref,
}: {
  value: string
  label: string
  placeholder?: string
  onChange(value: string): void
  ref?: Ref<HTMLInputElement>
}) => (
  <label className="ui-search">
    <Search />
    <input ref={ref} type="search" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
  </label>
)

/**
 * A field for a key, a token or a password, which is not the browser's to keep: a text field masked by its look rather
 * than a password field, as browsers offer to save a password field's value whatever its `autocomplete` says, and the
 * marks ask the common password managers to leave it alone as well. As from a password field, its value is not copied
 * out. `masked={false}` is the same field for a credential that is no secret, such as an account's name.
 */
export const SecretInput = ({ masked = true, ...field }: Omit<ComponentProps<'input'>, 'type' | 'className'> & { masked?: boolean }) => {
  const refuse = masked ? (e: { preventDefault(): void }) => e.preventDefault() : undefined
  return (
    <input
      {...field}
      type="text"
      className={masked ? 'ui-secret' : undefined}
      autoComplete="off"
      autoCapitalize="off"
      spellCheck={false}
      data-1p-ignore=""
      data-lpignore="true"
      data-bwignore=""
      onCopy={refuse}
      onCut={refuse}
    />
  )
}

export interface Tab {
  value: string
  label: string
  /** A badge on the tab's corner. */
  count?: number
  countTone?: 'neutral' | 'accent' | 'danger'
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
          {t.count !== undefined && <CountBadge count={t.count} tone={t.countTone} />}
        </button>
      ))}
    </div>
  )
}
