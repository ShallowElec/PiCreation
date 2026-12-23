/**
 * Amounts as bars: one value or the parts of a whole (Meter), a download in parts, each filling at its own pace
 * (SegmentedProgress), a rate over time as a line (Sparkline), and what is left of a span of time as a ring (Ring).
 * Figures come from separate looks and can run past their whole, so every width is cut to fit.
 */
import type { ReactNode } from 'react'
import { StatusDot, type Tone } from './labels'

const clamp = (n: number, max: number) => Math.min(Math.max(Number.isFinite(n) ? n : 0, 0), max)

/** Each part's share of `max`, in order, cut where their running total reaches it. */
function shares(values: readonly number[], max: number): number[] {
  let left = max > 0 ? max : 0
  return values.map((v) => {
    const taken = clamp(v, left)
    left -= taken
    return max > 0 ? taken / max : 0
  })
}

const percent = (share: number) => `${share * 100}%`

/**
 * `value` out of `max`, or `segments` that add up to it, with an optional row above: `label` at the left, `valueText`
 * at the right. `progress` is for something under way, read out as a progress bar rather than a measure.
 */
export function Meter({
  value,
  segments,
  max = 1,
  label,
  valueText,
  progress,
}: {
  value?: number
  segments?: readonly { value: number; tone?: Tone }[]
  max?: number
  label?: string
  valueText?: ReactNode
  progress?: boolean
}) {
  const parts = segments ?? [{ value: value ?? 0 }]
  const widths = shares(
    parts.map((p) => p.value),
    max,
  )
  const total = widths.reduce((sum, w) => sum + w, 0)
  const bar = (
    <span
      className="ui-meter-track"
      role={progress ? 'progressbar' : 'meter'}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(total * 100)}
    >
      {parts.map((p, i) => (
        <span key={i} className={`ui-meter-fill ui-${p.tone ?? 'accent'}`} style={{ width: percent(widths[i] ?? 0) }} />
      ))}
    </span>
  )
  if (label === undefined && valueText === undefined) return <span className="ui-meter">{bar}</span>
  return (
    <span className="ui-meter">
      <span className="ui-meter-head">
        <span>{label}</span>
        <span className="ui-digits">{valueText}</span>
      </span>
      {bar}
    </span>
  )
}

/** One part of a download: its size, how far it is (0 to 1), and its words in the legend, such as 「文本编码器 46%」. */
export interface ProgressPart {
  key: string
  size: number
  progress: number
  legend: ReactNode
  tone?: Tone
}

/**
 * A whole in parts, each as wide as its share of the total size and filled by its own progress, with a legend of
 * dots under it. While no part's size is known yet, the parts share the bar equally, so that each still shows.
 */
export function SegmentedProgress({ parts, label }: { parts: readonly ProgressPart[]; label?: string }) {
  const sizes = parts.map((p) => clamp(p.size, Infinity))
  const total = sizes.reduce((sum, s) => sum + s, 0)
  const share = (i: number) => (total > 0 ? (sizes[i] ?? 0) / total : 1 / parts.length)
  const done = parts.reduce((sum, p, i) => sum + share(i) * clamp(p.progress, 1), 0)
  return (
    <span className="ui-progress">
      <span
        className="ui-progress-bar"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(done * 100)}
      >
        {parts.map((p, i) => (
          <span key={p.key} className="ui-progress-part" style={{ flexGrow: share(i) }}>
            <span className={`ui-meter-fill ui-${p.tone ?? 'accent'}`} style={{ width: percent(clamp(p.progress, 1)) }} />
          </span>
        ))}
      </span>
      {/* The legend tells parts apart; the bar of a whole in one piece says all there is. */}
      {parts.length > 1 && (
        <span className="ui-legend">
          {parts.map((p) => (
            <span key={p.key}>
              <StatusDot tone={p.tone ?? 'accent'} />
              {p.legend}
            </span>
          ))}
        </span>
      )}
    </span>
  )
}

/**
 * Values over time, oldest first, as a line scaled to its highest, such as a minute of download speeds. It shows the
 * trend of a figure printed beside it, so screen readers skip it.
 */
export function Sparkline({ values, width = 80, height = 22 }: { values: readonly number[]; width?: number; height?: number }) {
  const ys = values.map((v) => clamp(v, Infinity))
  const top = Math.max(0, ...ys)
  // A pixel in from each edge, so the stroke is not cut off at the highest and the lowest value.
  const y = (v: number) => height - 1 - (top > 0 ? (v / top) * (height - 2) : 0)
  const step = ys.length > 1 ? width / (ys.length - 1) : 0
  const d = ys.map((v, i) => `${i ? 'L' : 'M'}${+(i * step).toFixed(1)} ${+y(v).toFixed(1)}`).join(' ')
  return (
    <svg className="ui-sparkline" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

/**
 * `value` out of `max` as a ring filled from the top clockwise, such as the minutes left before a machine shuts down.
 * It shows a figure printed beside it, so screen readers skip it.
 */
export function Ring({ value, max, size = 26 }: { value: number; max: number; size?: number }) {
  const r = size / 2 - 3
  const around = 2 * Math.PI * r
  const filled = max > 0 ? (clamp(value, max) / max) * around : 0
  const c = size / 2
  return (
    <svg className="ui-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle className="ui-ring-track" cx={c} cy={c} r={r} />
      <circle
        className="ui-ring-fill"
        cx={c}
        cy={c}
        r={r}
        strokeDasharray={`${+filled.toFixed(2)} ${+around.toFixed(2)}`}
        transform={`rotate(-90 ${c} ${c})`}
      />
    </svg>
  )
}
