/**
 * A button that opens what stands beside a page, on every page the same: it stays where it is and looks pressed while
 * that shows, and closes it then, by a second press or by Escape, as the focus is still on it. A key that closes the
 * panel from inside it gives the focus back to the button.
 */
import { useEffect, useRef, type ComponentProps } from 'react'
import { closesOnEscape } from '../modal'
import type { Side } from '../panels'
import './panelButton.css'

interface Props extends Omit<ComponentProps<'button'>, 'type' | 'ref' | 'onClick' | 'onKeyDown'> {
  /** Where its panel opens; left out for what opens in the page itself. */
  side?: Side
  open: boolean
  set(open: boolean): void
}

/** The buttons of the panels open now. */
const openers: { side: Side; button: HTMLButtonElement | null }[] = []

/** The one of them, and of those since closed, that was pressed last. */
let pressed: HTMLButtonElement | null = null

/**
 * Puts the keyboard on the button that opened the panel at `side`, which a key is about to close. When none was pressed,
 * on the first, which is in the page's head: another can be in a list, far out of the window.
 */
export function focusOpener(side: Side): void {
  const open = openers.filter((opener) => opener.side === side)
  const { button } = open.find((opener) => opener.button === pressed) ?? open[0] ?? {}
  button?.focus({ preventScroll: true })
}

export function PanelButton({ side, open, set, className, ...button }: Props) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open || !side) return
    const opener = { side, button: ref.current }
    openers.push(opener)
    return () => void openers.splice(openers.indexOf(opener), 1)
  }, [open, side])
  return (
    <button
      {...button}
      ref={ref}
      type="button"
      className={`${className} panel-button`}
      aria-expanded={open}
      onClick={() => {
        pressed = ref.current
        set(!open)
      }}
      onKeyDown={open ? closesOnEscape(() => set(false)) : undefined}
    />
  )
}
