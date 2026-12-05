/**
 * 在文件夹中显示: a file or folder on the kernel's machine, shown in the system's file manager. Only the desktop app's
 * shell has one to open; a page in a browser shows the control marked as the desktop app's.
 */
import type { ReactNode } from 'react'
import * as act from '../actions'
import { Folder, IconButton } from '../icons'
import { shell } from '../shell'
import { Unavailable } from '../ui/labels'

const WHY = '浏览器不能打开本机文件夹'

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
   * before it shows it; in a browser its visible tip adds that showing it needs the desktop app.
   */
  tip?: string
  /** The class of the text link it is drawn as (`link`, `link quiet-link`); without one it is an icon button. */
  link?: string
  small?: boolean
  icon?: ReactNode
}) {
  const look = link ?? `icon-button${small ? ' small' : ''}`
  const name = tip ?? label
  if (!shell)
    return link ? (
      <Unavailable look={look} why={WHY}>
        {label}
      </Unavailable>
    ) : (
      <Unavailable look={look} label={name} why={WHY} {...(tip ? { lead: tip, tip: '需要桌面应用才能在文件夹中显示' } : {})}>
        {icon}
      </Unavailable>
    )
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
