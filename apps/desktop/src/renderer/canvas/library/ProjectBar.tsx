/**
 * The bar under the selected island, as the recipe bar is under a selected picture: what can be done to that project
 * without opening it, each one step. Cleaning up files is the open project's only, since only its session knows every
 * file it uses, and is for a page that may change it. On a server, a project another person shared is marked with their name, and renaming, deleting and
 * sharing it are theirs; the open project of one's own is shared from here.
 */
import { useCallback, useContext, useEffect, useState } from 'react'
import * as act from '../../actions'
import { api } from '../../bridge'
import { bytes } from '../../chrome/settings/primitives'
import * as icon from '../../icons'
import { Reveal } from '../../chrome/Reveal'
import { Chip, OnServer, Unavailable } from '../../ui/labels'
import type { Island } from './layout'
import type { LibraryState } from './Library'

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
        {p.owner && <Chip icon={<icon.People size={12} />}>{p.owner}</Chip>}
        <Chip>{p.pictures} 张</Chip>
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
            <icon.IconButton label="共享给成员" onClick={library.share}>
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
          <icon.IconButton
            label={p.open ? '从列表移除：先打开其他项目' : '从列表移除'}
            disabled={p.open}
            onClick={() => library.forget(p.dir)}
          >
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
