/**
 * The kit's small labels: what a thing is (Chip), how many (CountBadge), how it stands (StatusDot, Status), a value
 * under its name (Stat), the surface they sit on (Card), and what a page with nothing on it yet says (Empty). Pages show information with these instead of joining
 * words with 「·」, and never restyle them locally.
 */
import type { ReactNode } from 'react'

/** The meaning a label's colour carries. `accent` is the star's own light: what is chosen or the app's own. */
export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'video' | 'accent'

/**
 * An icon and a label. With `onClick` it is a filter that is switched on and off, so it is a button that says
 * whether it is pressed.
 */
export function Chip({
  icon,
  tone = 'neutral',
  selected,
  onClick,
  children,
}: {
  icon?: ReactNode
  tone?: Tone
  selected?: boolean
  onClick?: () => void
  children: ReactNode
}) {
  const className = `ui-chip ui-${tone}`
  const content = (
    <>
      {icon}
      {children}
    </>
  )
  return onClick ? (
    <button type="button" className={className} aria-pressed={selected ?? false} onClick={onClick}>
      {content}
    </button>
  ) : (
    <span className={className}>{content}</span>
  )
}

/** A number on a tab or an icon: the active downloads in `accent`, failures in `danger`. */
export const CountBadge = ({ count, tone = 'neutral' }: { count: number; tone?: 'neutral' | 'accent' | 'danger' }) => (
  <span className={`ui-count ui-${tone}`}>{count}</span>
)

/**
 * A state as a dot. Beside words that say the state it is hidden from screen readers; alone it needs `label`, since
 * a colour is not read out.
 */
export const StatusDot = ({ tone, label }: { tone: Tone; label?: string }) =>
  label ? (
    <span className={`ui-dot ui-${tone}`} role="img" aria-label={label} />
  ) : (
    <span className={`ui-dot ui-${tone}`} aria-hidden="true" />
  )

/** A state in a pill: its dot and its word. */
export const Status = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <span className="ui-chip ui-status ui-neutral">
    <StatusDot tone={tone} />
    {children}
  </span>
)

/** A small name above its value; `mono` sets numbers in figures of one width, so that a changing one does not jump. */
export const Stat = ({ label, mono, children }: { label: string; mono?: boolean; children: ReactNode }) => (
  <span className="ui-stat">
    <span className="ui-stat-label">{label}</span>
    <span className={mono ? 'ui-stat-value ui-mono' : 'ui-stat-value'}>{children}</span>
  </span>
)

/** A surface told apart from the page by tone, never by a line. `className` lays it out; it does not restyle it. */
export const Card = ({ className, children }: { className?: string; children: ReactNode }) => (
  <div className={className ? `ui-card ${className}` : 'ui-card'}>{children}</div>
)

/**
 * A page or a part of one with nothing in it yet: what it is for, in a sentence, and the ways to fill it, its children,
 * each one step.
 */
export const Empty = ({ title, text, children }: { title: string; text: string; children: ReactNode }) => (
  <Card className="ui-empty">
    <h3>{title}</h3>
    <p>{text}</p>
    <div className="ui-empty-ways">{children}</div>
  </Card>
)
