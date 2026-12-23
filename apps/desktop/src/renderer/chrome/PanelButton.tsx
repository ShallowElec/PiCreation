/**
 * A button that opens what stands beside a page, on every page the same: it stays where it is and looks pressed while
 * that shows, and closes it then, by a second press or by Escape, as the focus is still on it.
 */
import type { ComponentProps } from 'react'
import { closesOnEscape } from '../modal'
import './panelButton.css'

interface Props extends Omit<ComponentProps<'button'>, 'type' | 'onClick' | 'onKeyDown'> {
  open: boolean
  set(open: boolean): void
}

export function PanelButton({ open, set, className, ...button }: Props) {
  return (
    <button
      {...button}
      type="button"
      className={`${className} panel-button`}
      aria-expanded={open}
      onClick={() => set(!open)}
      onKeyDown={open ? closesOnEscape(() => set(false)) : undefined}
    />
  )
}
