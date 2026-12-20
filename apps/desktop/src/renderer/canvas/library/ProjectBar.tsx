/**
 * The bar under the selected island, as the recipe bar is under a selected picture: what can be done to that project
 * without opening it, each one step. Cleaning up files is the open project's only, since only its session knows every
 * file it uses, and is for a page that may change it. On a server, a project another person shared is marked with their name, and renaming, deleting and
 * sharing it are theirs; the open project of one's own is shared from here.
 */
import { useCallback, useContext, useEffect, useState } from 'react'
import type { ProjectSummary } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { api } from '../../bridge'
import { bytes } from '../../chrome/settings/primitives'
import * as icon from '../../icons'
import { Reveal } from '../../chrome/Reveal'
import { Chip, OnServer, Unavailable } from '../../ui/labels'
import type { Point, Rect } from '../camera'
import type { Island } from './layout'
import type { LibraryState } from './Library'

/** Where the bar goes from its island's bottom-left corner on screen: below the island's name, lined up with it. */
const UNDER = { x: -12, y: 52 }

/**
 * Where the bar, `size` on screen, goes for an island drawn at `island` on screen: under its name, and moved only as far
 * as it takes to stay inside `room`, so its actions stay in reach wherever the camera has the island. Its top-left.
 */
export function projectBarSpot(island: Rect, size: { w: number; h: number }, room: Rect): Point {
  const within = (v: number, from: number, to: number) => Math.max(from, Math.min(v, to))
  return {
    x: within(island.x + UNDER.x, room.x, room.x + room.w - size.w),
    y: within(island.y + island.h + UNDER.y, room.y, room.y + room.h - size.h),
  }
}

/**
 * How many pictures project `p` holds: by 张, by 段 when all are videos, by 项 when it holds some of each, as the canvas
 * counts a selection.
 */
export const howManyIn = ({ pictures, videos }: Pick<ProjectSummary, 'pictures' | 'videos'>): string =>
  `${pictures} ${!videos ? '张' : videos === pictures ? '段' : '项'}`

/**
 * A project another person shared, as its island and its bar mark it: whose it is, and whether the person may change
 * it or only look, so two projects of one name tell apart at rest.
 */
export function Shared({ project: { owner, role } }: { project: Pick<ProjectSummary, 'owner' | 'role'> }) {
  if (!owner) return null
  return (
    <>
      <Chip icon={<icon.People size={12} />} tip={`由 ${owner} 共享`}>
        {owner}
      </Chip>
      {role && <Chip>{role === 'edit' ? '可编辑' : '仅查看'}</Chip>}
    </>
  )
}

/** Why a page that may only look at the open project cannot clean its files up. */
export const VIEW_ONLY = '不能清理这个项目的文件'

export function ProjectBar({ island, library }: { island: Island; library: LibraryState }) {
  const p = island.project
  const server = useContext(OnServer)
  const theirs = p.owner && `由 ${p.owner} 共享`
  const [unused, setUnused] = useState<{ count: number; bytes: number } | null>(null)
  const count = useCallback(() => void api.unusedFiles().then(setUnused, act.failed), [])
  const cleans = p.open && library.editable
  useEffect(() => {
    if (cleans) count()
  }, [cleans, count])
  const cleanLabel = !unused
    ? '清理未使用的文件'
    : unused.count
      ? `清理未使用的文件：${unused.count} 个（${bytes(unused.bytes)}）`
      : '清理未使用的文件'
  return (
    <div className="bar selection-bar project-bar">
      <span className="bar-status">
        <Shared project={p} />
        <Chip>{howManyIn(p)}</Chip>
        <Chip>{bytes(p.bytes)}</Chip>
      </span>
      <div className="bar-actions">
        <icon.IconButton label="打开" onClick={() => library.open(island)}>
          <icon.FolderOpen />
        </icon.IconButton>
        {theirs ? (
          <Unavailable look="icon-button" reason="owner" label="重命名" why={theirs}>
            <icon.Pencil />
          </Unavailable>
        ) : (
          <icon.IconButton label="重命名" onClick={() => library.rename(p.dir)}>
            <icon.Pencil />
          </icon.IconButton>
        )}
        {theirs ? (
          <Unavailable look="icon-button" reason="owner" label="共享" why={theirs}>
            <icon.People />
          </Unavailable>
        ) : (
          server &&
          p.open && (
            <icon.IconButton label="共享给成员" onClick={(e) => library.share(e.currentTarget)}>
              <icon.People />
            </icon.IconButton>
          )
        )}
        <icon.IconButton label="导出项目" onClick={() => void act.projects.export(p).catch(act.failed)}>
          <icon.Export />
        </icon.IconButton>
        {cleans ? (
          <icon.IconButton
            label={cleanLabel}
            disabled={unused?.count === 0}
            onClick={() => void act.projects.clean(count).catch(act.failed)}
          >
            <icon.Sweep />
          </icon.IconButton>
        ) : (
          p.open && (
            <Unavailable look="icon-button" reason="viewer" label="清理未使用的文件" why={VIEW_ONLY}>
              <icon.Sweep />
            </Unavailable>
          )
        )}
        <Reveal path={p.dir} />
        {theirs ? (
          <Unavailable look="icon-button" reason="owner" label="删除" why={theirs}>
            <icon.Trash />
          </Unavailable>
        ) : p.elsewhere ? (
          // The folder is the user's own, so the library only stops listing it.
          <icon.IconButton label={p.open ? '从列表移除：先打开其他项目' : '从列表移除'} disabled={p.open} onClick={() => library.forget(p)}>
            <icon.Close />
          </icon.IconButton>
        ) : (
          <icon.IconButton
            label={p.open ? '删除：先打开其他项目' : '删除'}
            disabled={p.open}
            onClick={() => void act.projects.trash(p, library.refresh).catch(act.failed)}
          >
            <icon.Trash />
          </icon.IconButton>
        )}
      </div>
    </div>
  )
}
