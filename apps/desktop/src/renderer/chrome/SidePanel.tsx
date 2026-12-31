/**
 * The panel at a page's right: what is selected or in hand, by its name, in a body that scrolls between a head and a foot
 * that stay. It is the last in its page's row and takes its room from it, so it covers nothing; in a window too narrow
 * for both it is a sheet over the page's lower part (sidePanel.css).
 */
import type { ReactNode } from 'react'
import { IconMenu } from '../canvas/controls'
import { CancelButton, ChevronDown, IconButton, More } from '../icons'
import { closesOnEscape } from '../modal'
import { focusOpener } from './PanelButton'
import './sidePanel.css'

interface Props {
  /** What the panel is read out as. */
  label: string
  icon?: ReactNode
  name: ReactNode
  /** Beside the title when open, left out of the folded bar. */
  context?: ReactNode
  /** What its ⋯ lists; without it there is no ⋯. */
  menu?: ((close: () => void) => ReactNode) | undefined
  /**
   * How it folds to a bar at the page's top right, its name and its action, which leaves the page its room; `keys`
   * shows on the arrow. For a panel that always has something to show, in place of ×.
   */
  fold?: { folded: boolean; keys: string; set(folded: boolean): void }
  /** What × does, and Escape with the focus in the panel. */
  close?: () => void
  /** Out of sight while another panel has its place, with what goes on in it going on. */
  hidden?: boolean
  /** At the foot's left: what the action takes and costs. */
  foot?: ReactNode
  /** Its one bright button. */
  action?: ReactNode
  children: ReactNode
}

export function SidePanel({ label, icon, name, context, menu, fold, close, hidden, foot, action, children }: Props) {
  if (fold?.folded)
    return (
      <aside className="side-bar" aria-label={label}>
        <button className="side-unfold" data-tip={`展开${label} ${fold.keys}`} aria-expanded={false} onClick={() => fold.set(false)}>
          {icon}
          <b>{name}</b>
          <ChevronDown />
        </button>
        {action}
      </aside>
    )
  /** Closed by a key, it gives the focus back to its button; by the pointer, the page's keys go on. */
  const shut = (byKey: boolean) => {
    if (byKey) focusOpener('right')
    close?.()
  }
  return (
    <aside className="side-panel" aria-label={label} hidden={hidden} tabIndex={-1} onKeyDown={close && closesOnEscape(() => shut(true))}>
      <header>
        {icon}
        <h2>{name}</h2>
        {context}
        {menu && (
          <IconMenu label="更多" icon={<More />}>
            {menu}
          </IconMenu>
        )}
        {fold && (
          <IconButton small label={`收起${label} ${fold.keys}`} expanded onClick={() => fold.set(true)}>
            <ChevronDown />
          </IconButton>
        )}
        {/* A press by a key counts no clicks. */}
        {close && <CancelButton small label={`关闭${label}`} onClick={(e) => shut(e.detail === 0)} />}
      </header>
      <div className="side-body">{children}</div>
      {(foot || action) && (
        <footer>
          {foot}
          {action}
        </footer>
      )}
    </aside>
  )
}
