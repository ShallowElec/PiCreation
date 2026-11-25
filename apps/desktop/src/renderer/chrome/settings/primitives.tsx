/** The pieces every settings section is built from, so the sections look and save alike. */
import type { ReactNode } from 'react'
import type { Preferences } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { api } from '../../bridge'
import { useStore, type Store } from '../../store'

/** A titled group of settings or of list items, on one quiet field of tone. */
export function Group({ title, note, children }: { title?: string; note?: string | undefined; children: ReactNode }) {
  return (
    <section className="settings-group">
      {title && <h3>{title}</h3>}
      {note && <p>{note}</p>}
      <div className="settings-group-body">{children}</div>
    </section>
  )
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
  children,
}: {
  label: string
  note?: string | undefined
  detail?: ReactNode
  className?: string
  children?: ReactNode
}) {
  return (
    <div className={className ? `pref ${className}` : 'pref'}>
      <div className="pref-label">
        <span>{label}</span>
        {note && <small>{note}</small>}
        {detail && <div className="pref-detail">{detail}</div>}
      </div>
      {children !== undefined && <div className="pref-control">{children}</div>}
    </div>
  )
}

/** A line under the groups: when something was last checked, or why it failed, and the action that checks again. */
export function Foot({ text, bad, children }: { text?: string | undefined; bad?: boolean; children: ReactNode }) {
  return (
    <p className="library-foot">
      <span className={bad ? 'bad' : ''}>{text}</span>
      <span className="links">{children}</span>
    </p>
  )
}

/** The preferences, and how to change some of them: the change shows at once and is saved behind it. */
export function usePreferences(store: Store): [Preferences, (patch: Partial<Preferences>) => void] {
  const preferences = useStore(store, (s) => s.preferences)
  const save = (patch: Partial<Preferences>) => {
    const next = { ...preferences, ...patch }
    store.set({ preferences: next })
    void api.savePreferences(next).catch(act.failed)
  }
  return [preferences, save]
}

export const ON_OFF = [
  { value: 'on', label: '开' },
  { value: 'off', label: '关' },
]

export const SHOW_HIDE = [
  { value: 'on', label: '显示' },
  { value: 'off', label: '隐藏' },
]

/** Bytes in words: 1.2 GB, 340 MB. */
export function bytes(n: number | undefined): string {
  if (n === undefined) return ''
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`
  return `${Math.max(1, Math.round(n / 1e3))} KB`
}
