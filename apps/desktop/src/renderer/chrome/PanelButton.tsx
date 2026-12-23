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

/** Puts the keyboard on the button that opened the panel at `side`, which a key is about to close. */
export const focusOpener = (side: Side): void => openers.findLast((opener) => opener.side === side)?.button?.focus({ preventScroll: true })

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
      onClick={() => set(!open)}
      onKeyDown={open ? closesOnEscape(() => set(false)) : undefined}
    />
  )
}
