/**
 * A page, a place or a panel, whose errors as it is drawn stay its own: the notice stands in for it, while the header with
 * the pages' tabs, and the way back, go on working. What was typed is with the page's store and its writers, which no
 * part's fall touches.
 */
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Boundary } from '../canvas/Mount'
import { Back } from '../icons'
import { Said } from '../said'
import { SidePanel } from './SidePanel'
import './part.css'

interface Props {
  /** What the log calls it. */
  id: string
  /** What it shows, such as which shot: with another, it is drawn anew. */
  at?: unknown
  children: ReactNode
}

function Failed({
  what,
  error,
  again,
  leave,
}: {
  what: '页面' | '面板'
  error: string
  again(): void
  leave?: { to: string; go(): void } | undefined
}) {
  return (
    <div className="part-failed" role="alert">
      {leave && (
        <button type="button" className="part-back" aria-label={`回到${leave.to}`} onClick={() => leave.go()}>
          <Back />
          {leave.to}
        </button>
      )}
      <p>这个{what}出错了</p>
      <button type="button" className="pill" onClick={again}>
        重新打开
      </button>
      <Said text={error} />
    </div>
  )
}

export function Part({
  leave,
  tray,
  children,
  ...part
}: Props & {
  /** The way back, for one that takes the header's or the page's own over. */
  leave?: { to: string; go(): void }
  /** Where the notice goes instead of in place, which moves with the camera. */
  tray?: HTMLElement | null
}) {
  const failed = (error: string, again: () => void) => {
    const notice = <Failed what="页面" error={error} again={again} leave={leave} />
    return tray ? createPortal(notice, tray) : notice
  }
  return (
    <Boundary {...part} failed={failed}>
      {children}
    </Boundary>
  )
}

/** Has `draw` called as a part of its own, not of the page that writes it, so that what it throws is not the page's. */
const Drawn = ({ draw }: { draw(): ReactNode }) => draw()

/** A panel beside a page, in whose place one of its name stays, to be closed with ×. A page that writes it itself gives a function. */
export function SidePart({
  label,
  close,
  children,
  ...part
}: Omit<Props, 'children'> & { label: string; close?: () => void; children: ReactNode | (() => ReactNode) }) {
  return (
    <Boundary
      {...part}
      failed={(error, again) => (
        <SidePanel label={label} name={label} {...(close && { close })}>
          <Failed what="面板" error={error} again={again} />
        </SidePanel>
      )}
    >
      {typeof children === 'function' ? <Drawn draw={children} /> : children}
    </Boundary>
  )
}
