import { useCallback, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { place, Popover } from '../popover'

/** A button that opens a menu under it, their right edges in line, or their left ones with `align`; or at the window's right edge, whatever the button does. */
export function MenuButton({
  look,
  label,
  tip = true,
  description,
  menuClass,
  role,
  disabled,
  align = 'right',
  menu,
  children,
}: {
  look: string
  /** The name of a button that shows only an icon, or a mark beside its word. */
  label?: string
  /** Whether it shows only an icon now, so its name is its tip too. */
  tip?: boolean
  /** What stands beside its name, read out after it. */
  description?: string | undefined
  menuClass: string
  role?: string
  disabled?: boolean
  align?: 'left' | 'right' | 'window'
  menu(close: () => void, button: HTMLElement | null): ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  // At once, not together with what a row goes on to do: that may take this button away with its card, and the menu
  // gives the focus back to the button only while it is there.
  const close = useCallback(() => flushSync(() => setOpen(false)), [])
  return (
    <span className="home-menu-button" ref={root}>
      <button
        type="button"
        className={look}
        aria-label={label}
        aria-description={description}
        data-tip={open || !tip ? undefined : label}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {children}
      </button>
      {open && (
        <Popover
          anchor={root}
          close={close}
          className={menuClass}
          role={role}
          where={({ top, bottom, left, right }, size, screen) =>
            place(
              { top, bottom, right, left: align === 'left' ? left : align === 'window' ? screen.width : right - size.width },
              size,
              screen,
              'below',
              'start',
              6,
            )
          }
        >
          {menu(close, root.current)}
        </Popover>
      )}
    </span>
  )
}
