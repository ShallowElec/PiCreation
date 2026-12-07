/**
 * 在文件夹中显示: a file or folder on the kernel's machine, shown in the system's file manager. Only the desktop app's
 * shell on its own kernel has one to open; a page in a browser shows the control marked as the desktop app's, and a
 * desktop window on a server marks it as on the server, which this computer's file manager cannot show.
 */
import type { ReactNode } from 'react'
import * as act from '../actions'
import { Folder, IconButton } from '../icons'
import { serverShell, shell } from '../shell'
import { Unavailable, type UnavailableReason } from '../ui/labels'

/** Why the control cannot be used here. */
const MARKED: { reason: UnavailableReason; why: string } = serverShell
  ? { reason: 'server', why: '文件在服务器上' }
  : { reason: 'desktop', why: '浏览器无法打开文件夹' }

export function Reveal({
  path,
  label = '在文件夹中显示',
  tip,
  link,
  small,
  icon = <Folder />,
}: {
  path: string
  label?: string
  /**
   * The accessible label of an icon button instead of `label`, such as where the file is, for one that tells where
   * before it shows it; in a browser its visible tip adds why it cannot be shown there.
   */
  tip?: string
  /** The class of the text link it is drawn as (`link`, `link quiet-link`); without one it is an icon button. */
  link?: string
  small?: boolean
  icon?: ReactNode
}) {
  const look = link ?? `icon-button${small ? ' small' : ''}`
  const name = tip ?? label
  if (!shell) {
    return link ? (
      <Unavailable look={look} {...MARKED}>
        {label}
      </Unavailable>
    ) : (
      <Unavailable look={look} label={name} {...MARKED} {...(tip ? { lead: tip } : {})}>
        {icon}
      </Unavailable>
    )
  }
  const { reveal } = shell
  const show = () => void reveal(path).catch(act.failed)
  return link ? (
    <button className={look} onClick={show}>
      {label}
    </button>
  ) : (
    <IconButton label={name} small={small} onClick={show}>
      {icon}
    </IconButton>
  )
}
