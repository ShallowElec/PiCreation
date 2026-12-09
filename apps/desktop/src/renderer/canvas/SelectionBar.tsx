/**
 * The bar of several selected cards: what can be done to all of them at once, each as one undoable step, as far as the
 * page's token allows. 排列, 编组 and 删除 take every card, texts as much as pictures, as the keys do; 对比, 喜欢, 导出
 * and 生成 only the pictures among them. 对比, 编组, 导出's rows and 删除 are the ones their right-click menu lists
 * (cardActions.tsx).
 */
import type { ReactNode } from 'react'
import { readImage } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import * as icon from '../icons'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import type { Rect } from './camera'
import { cardActions, type SelectionVerbs } from './cardActions'
import { IconMenu, MenuAction } from './controls'
import { aligned, distributed, type Alignment } from './geometry'
import { ActionButton, ActionRow } from './SelectionToolbar'

const ALIGNMENTS: { how: Alignment; name: string }[] = [
  { how: 'left', name: '左对齐' },
  { how: 'center', name: '水平居中' },
  { how: 'right', name: '右对齐' },
  { how: 'top', name: '顶部对齐' },
  { how: 'middle', name: '垂直居中' },
  { how: 'bottom', name: '底部对齐' },
]

/** The actions of several pictures that 导出 holds. */
const DELIVERY = new Set(['export', 'sheet', 'share', 'exportRecipes'])

export function SelectionBar({
  store,
  ids,
  items,
  label,
  several,
  onTidy,
  toolbar,
}: {
  store: Store
  /** Everything selected, which the actions take. */
  ids: string[]
  /** The cards among `ids` that 排列 lines up, with where they are. */
  items: { id: string; rect: Rect }[]
  /** What is selected, counted. */
  label: string
  several: SelectionVerbs
  onTidy(): void
  /** In the selection toolbar: `more` ends it, and the inspector holds the run button. */
  toolbar?: { more: ReactNode }
}) {
  const move = (moves: { id: string; position: { x: number; y: number } }[]) => moves.length && void act.move(moves)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  // The actions read the page's token when listed; this draws them again as 分享's scope changes.
  useStore(store, (s) => holds(s, 'own'))
  const nodes = useStore(store, (s) => s.doc.nodes)
  const pictures = ids.filter((id) => readImage(nodes[id]))
  const key = useKeyOf(store)
  const actions = cardActions(store, ids, null, key, several)
  const action = (id: string) => {
    const a = actions.find((x) => x.id === id)
    return a && <ActionButton action={a} />
  }
  const delivery = actions.filter((a) => DELIVERY.has(a.id))
  return (
    <div className="bar selection-bar">
      <span className="bar-status">{label}</span>
      <div className="bar-actions">
        {action('compare')}
        {mayEdit && pictures.length > 0 && (
          <icon.IconButton label={`全部喜欢 ${key('like')}`} onClick={() => void act.like(store, pictures, true)}>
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
          <icon.IconButton label={`整理 ${key('tidy')}`} onClick={onTidy}>
            <icon.Tidy />
          </icon.IconButton>
        )}
        {action('group')}
        {delivery.length > 0 && (
          <IconMenu label="导出" icon={<icon.Export />}>
            {(close, anchor) => delivery.map((a) => <ActionRow key={a.id} action={a} close={close} anchor={anchor} />)}
          </IconMenu>
        )}
        {action('remove')}
        {toolbar?.more}
        {mayRun && !toolbar && pictures.length > 0 && (
          <icon.IconButton label={`全部生成 ${key('run')}`} primary onClick={() => void act.run(store, pictures)}>
            <icon.Generate />
          </icon.IconButton>
        )}
      </div>
    </div>
  )
}
