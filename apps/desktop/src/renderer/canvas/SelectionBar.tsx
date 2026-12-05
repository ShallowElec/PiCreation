/**
 * The bar under several selected pictures: what can be done to all of them at once, each as one undoable step, as far
 * as the page's token allows.
 */
import type { ReactNode } from 'react'
import * as act from '../actions'
import { openDelivery } from '../chrome/ExportCard'
import * as icon from '../icons'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { IconMenu, MenuAction } from './controls'
import { aligned, distributed, type Alignment } from './geometry'
import type { Rect } from './camera'

const ALIGNMENTS: { how: Alignment; name: string }[] = [
  { how: 'left', name: '左对齐' },
  { how: 'center', name: '水平居中' },
  { how: 'right', name: '右对齐' },
  { how: 'top', name: '顶部对齐' },
  { how: 'middle', name: '垂直居中' },
  { how: 'bottom', name: '底部对齐' },
]

export function SelectionBar({
  store,
  items,
  onGroup,
  onCompare,
  onTidy,
  toolbar,
}: {
  store: Store
  items: { id: string; rect: Rect }[]
  onGroup(): void
  onCompare(): void
  onTidy(): void
  /** In the 2D canvas's selection toolbar: `more` ends it, and the inspector holds the run button. */
  toolbar?: { more: ReactNode }
}) {
  const ids = items.map((i) => i.id)
  const move = (moves: { id: string; position: { x: number; y: number } }[]) => moves.length && void act.move(moves)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const mayShare = useStore(store, (s) => holds(s, 'own'))
  const key = useKeyOf(store)
  return (
    <div className="bar selection-bar">
      <span className="bar-status">已选 {items.length} 张</span>
      <div className="bar-actions">
        <icon.IconButton label={`并排对比 ${key('compare')}`} onClick={onCompare}>
          <icon.Compare />
        </icon.IconButton>
        {mayEdit && (
          <icon.IconButton label={`全部喜欢 ${key('like')}`} onClick={() => void act.like(store, ids, true)}>
            <icon.Heart />
          </icon.IconButton>
        )}
        {mayEdit && (
          <IconMenu label="排列" icon={<icon.Align how="left" />}>
            {(close) => (
              <>
                {ALIGNMENTS.map(({ how, name }) => (
                  <MenuAction
                    key={how}
                    icon={<icon.Align how={how} />}
                    label={name}
                    onPick={() => {
                      move(aligned(items, how))
                      close()
                    }}
                  />
                ))}
                {items.length >= 3 && (
                  <>
                    <MenuAction
                      icon={<icon.Distribute axis="x" />}
                      label="横向等距"
                      onPick={() => {
                        move(distributed(items, 'x'))
                        close()
                      }}
                    />
                    <MenuAction
                      icon={<icon.Distribute axis="y" />}
                      label="纵向等距"
                      onPick={() => {
                        move(distributed(items, 'y'))
                        close()
                      }}
                    />
                  </>
                )}
              </>
            )}
          </IconMenu>
        )}
        {mayEdit && (
          <icon.IconButton label="整理 ⇧T" onClick={onTidy}>
            <icon.Tidy />
          </icon.IconButton>
        )}
        {mayEdit && (
          <icon.IconButton label={`编组 ${key('group')}`} onClick={onGroup}>
            <icon.Frame />
          </icon.IconButton>
        )}
        <IconMenu label="交付" icon={<icon.Export />}>
          {(close, anchor) => (
            <>
              <MenuAction
                icon={<icon.Export />}
                label="导出"
                hint={key('export')}
                onPick={() => {
                  close()
                  openDelivery(store, 'export', ids, anchor)
                }}
              />
              <MenuAction
                icon={<icon.Sheet />}
                label="预览拼图"
                onPick={() => {
                  close()
                  openDelivery(store, 'sheet', ids, anchor)
                }}
              />
              {mayShare && (
                <MenuAction
                  icon={<icon.Share />}
                  label="分享"
                  onPick={() => {
                    close()
                    openDelivery(store, 'share', ids, anchor)
                  }}
                />
              )}
              <MenuAction
                icon={<icon.Recipe />}
                label="导出配方"
                onPick={() => {
                  close()
                  act.exportRecipeFile(store, ids)
                }}
              />
            </>
          )}
        </IconMenu>
        {mayEdit && (
          <icon.IconButton label="删除 Delete" onClick={() => void act.remove(ids)}>
            <icon.Trash />
          </icon.IconButton>
        )}
        {toolbar?.more}
        {mayRun && !toolbar && (
          <icon.IconButton label={`全部生成 ${key('run')}`} primary onClick={() => void act.run(store, ids)}>
            <icon.Generate />
          </icon.IconButton>
        )}
      </div>
    </div>
  )
}
