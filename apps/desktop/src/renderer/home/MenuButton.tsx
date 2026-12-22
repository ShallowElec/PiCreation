import { useCallback, useRef, useState, type ReactNode } from 'react'
import { place, Popover } from '../popover'

/** A button of the project page that opens a menu under it, their right edges in line. */
export function MenuButton({
  look,
  label,
  menuClass,
  role,
  disabled,
  menu,
  children,
}: {
  look: string
  /** The name of a button that shows only an icon, and its tip. */
  label?: string
  menuClass: string
  role?: string
  disabled?: boolean
  menu(close: () => void, button: HTMLElement | null): ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const close = useCallback(() => setOpen(false), [])
  return (
    <span className="home-menu-button" ref={root}>
      <button
        type="button"
        className={look}
        aria-label={label}
        data-tip={open ? undefined : label}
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
          where={({ top, bottom, right }, size, screen) =>
            place({ top, bottom, right, left: right - size.width }, size, screen, 'below', 'start', 6)
          }
        >
          {menu(close, root.current)}
        </Popover>
      )}
    </span>
  )
}
