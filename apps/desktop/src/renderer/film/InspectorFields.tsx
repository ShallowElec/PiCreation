import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="film-inspector-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}

/**
 * A number. What is typed counts on Enter or on leaving the field, so that 96 over 120 is one edit and not also one to 9;
 * a step of the arrows counts at once. Escape puts the value back. With `why` it is greyed and says that, which `disabled`
 * would keep from the pointer and the keyboard.
 */
export function NumberField({
  label,
  name = label,
  value,
  min,
  max,
  step = 1,
  disabled,
  why,
  unit,
  onValue,
}: {
  label: string
  name?: string
  value: number
  min?: number
  max?: number
  step?: number
  disabled: boolean
  why?: string | undefined
  unit?: string
  onValue(value: number): void
}) {
  const [typed, setTyped] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  const latest = useRef<(text: string) => void>(undefined)
  latest.current = (text) => {
    setTyped(undefined)
    if (!disabled && !why && text.trim() && Number(text) !== value) onValue(Number(text))
  }
  // The browser's own `change` comes at just those times; React's `onChange` is its `input`, which comes with every digit.
  // A field that goes away, as when another clip is selected, is left as well: that is told here before it is taken from the
  // page, where Chromium would send a `change` too.
  useLayoutEffect(() => {
    const field = input.current!
    const send = () => latest.current?.(field.value)
    field.addEventListener('change', send)
    return () => {
      field.removeEventListener('change', send)
      send()
    }
  }, [])
  return (
    <Field label={label} hint={unit}>
      <input
        ref={input}
        type="number"
        aria-label={name}
        value={typed ?? value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        readOnly={!!why}
        aria-disabled={why ? 'true' : undefined}
        aria-description={why}
        data-tip={why}
        onChange={(event) => setTyped(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || typed === undefined) return
          event.stopPropagation()
          setTyped(undefined)
        }}
      />
    </Field>
  )
}

export function LaneField({
  label,
  lane,
  min = 0,
  disabled,
  change,
  fail,
}: {
  label: string
  lane: number | undefined
  min?: number
  disabled: boolean
  change(lane: number): void
  fail(message: string): void
}) {
  return (
    <NumberField
      label={label}
      value={lane ?? 0}
      unit={min ? undefined : label === '文字轨' ? '0 为字幕' : '0 为主轨'}
      min={min}
      max={999}
      disabled={disabled}
      onValue={(n) => (Number.isInteger(n) && n >= min && n <= 999 ? change(n) : fail(`轨道编号须为 ${min} 到 999 的整数`))}
    />
  )
}
