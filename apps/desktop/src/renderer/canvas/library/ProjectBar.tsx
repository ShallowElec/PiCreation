/**
 * The bar under the selected island, as the recipe bar is under a selected picture: what can be done to that project
 * without opening it, each one step. Cleaning up files is the open project's only, since only its session knows every
 * file it uses.
 */
import { useCallback, useEffect, useState } from 'react'
import * as act from '../../actions'
import { api } from '../../bridge'
import { bytes } from '../../chrome/settings/primitives'
import * as icon from '../../icons'
import { shell } from '../../shell'
import type { Island } from './layout'
import type { LibraryState } from './Library'

export function ProjectBar({ island, library }: { island: Island; library: LibraryState }) {
  const p = island.project
  const [unused, setUnused] = useState<{ count: number; bytes: number } | null>(null)
  const count = useCallback(() => void api.unusedFiles().then(setUnused, act.failed), [])
  useEffect(() => {
    if (p.open) count()
  }, [p.open, count])
  const cleanLabel = !unused
    ? '清理未使用的文件'
    : unused.count
      ? `清理未使用的文件 · ${unused.count} 个，${bytes(unused.bytes)}`
      : '清理未使用的文件 · 没有未使用的文件'
  return (
    <div className="bar selection-bar project-bar">
      <span className="bar-status">
        {p.pictures} 张图 · {bytes(p.bytes)}
      </span>
      <div className="bar-actions">
        <icon.IconButton label="打开" onClick={() => library.open(island)}>
          <icon.FolderOpen />
        </icon.IconButton>
        <icon.IconButton label="重命名" onClick={() => library.rename(p.dir)}>
          <icon.Pencil />
        </icon.IconButton>
        <icon.IconButton label="导出为文件" onClick={() => void act.projects.export(p).catch(act.failed)}>
          <icon.Export />
        </icon.IconButton>
        {p.open && (
          <icon.IconButton
            label={cleanLabel}
            disabled={unused?.count === 0}
            onClick={() => void act.projects.clean(count).catch(act.failed)}
          >
            <icon.Sweep />
          </icon.IconButton>
        )}
        {shell && (
          <icon.IconButton label="在文件夹中显示" onClick={() => act.projects.reveal(p)}>
            <icon.Folder />
          </icon.IconButton>
        )}
        {p.elsewhere ? (
          // The folder is the user's own, so the library only stops listing it.
          <icon.IconButton
            label={p.open ? '从列表移除 · 先打开其他项目' : '从列表移除'}
            disabled={p.open}
            onClick={() => library.forget(p.dir)}
          >
            <icon.Close />
          </icon.IconButton>
        ) : (
          <icon.IconButton
            label={p.open ? '删除 · 先打开其他项目' : '删除'}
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
