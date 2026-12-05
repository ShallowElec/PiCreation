/**
 * The 2D canvas's selection toolbar: a pill above what is selected, in screen space, with what can be done to it. What
 * is set on it is the inspector's (Inspector.tsx), and so is the run button where its card has none. One picture gets
 * 变体, 喜欢, 聚焦 and 编辑, and ⋯ with the rest; several get the selection bar's actions, a frame the frame bar's. Each
 * ⋯ ends with what plugins place in its menu: `node.bar`, `selection.bar` or `frame.bar`.
 */
import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { readImage, shownResult } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { openDelivery } from '../chrome/ExportCard'
import * as icon from '../icons'
import { useKeyOf, useMenu } from '../registry'
import { shell } from '../shell'
import { holds, useStore, type Store } from '../store'
import { toScreen, type Rect } from './camera'
import { IconMenu, MenuAction } from './controls'
import type { View } from './view'

/**
 * Holds `children` centred above `box()`, a world box, at their size on screen at any zoom: out of the world, it follows
 * the camera by one transform for each of its moves, reading the box then, as a card's tier may have changed it.
 */
export function SelectionToolbar({ view, box, children }: { view: View; box: () => Rect | null; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const place = () => {
      const b = box()
      const at = b && toScreen(view.camera, { x: b.x + b.w / 2, y: b.y })
      if (at && ref.current) ref.current.style.transform = `translate(${at.x}px, ${at.y}px)`
    }
    place()
    return view.subscribe(place)
  })
  return (
    <div ref={ref} className="toolbar2d">
      <div className="toolbar2d-pill">{children}</div>
    </div>
  )
}

/** ⋯ with `children` and then the commands plugins place in `menu`; nothing when it would be empty. */
export function MoreMenu({
  store,
  menu,
  children,
}: {
  store: Store
  menu: string
  children?: (close: () => void, anchor: HTMLElement | null) => ReactNode
}) {
  const entries = useMenu(store, menu)
  if (!children && !entries.length) return null
  return (
    <IconMenu label="更多" icon={<icon.More />}>
      {(close, anchor) => (
        <>
          {children?.(close, anchor)}
          {entries.map((command) => (
            <MenuAction
              key={contributionId(command)}
              icon={<icon.Plugin />}
              label={command.data.title}
              onPick={() => {
                close()
                act.runPluginCommand(contributionId(command))
              }}
            />
          ))}
        </>
      )}
    </IconMenu>
  )
}

/** What the toolbar of the one picture selected does, as the canvas knows how. */
export interface PictureVerbs {
  variant(): void
  /** Opens the picture in depth; absent where the depth view is off. */
  focus?: () => void
  /** Opens it to edit; absent when no step can. */
  edit?: () => void
  /** Starts a new picture from it. */
  draw(): void
}

/** The one picture selected: 变体, 喜欢, 聚焦, 编辑, and ⋯ with 导出, 下载 in a browser, 用它画一张新图 and 删除. */
export function PictureTools({ store, id, verbs }: { store: Store; id: string; verbs: PictureVerbs }) {
  const node = useStore(store, (s) => s.doc.nodes[id])
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const key = useKeyOf(store)
  const p = useMemo(() => readImage(node), [node])
  if (!p) return null
  const result = p.results[p.current]
  const shown = shownResult(p)
  const liked = !!result?.liked
  return (
    <div className="bar">
      {mayEdit && mayRun && p.recipe && (
        <icon.IconButton label={`变体：同样的配方换个种子 ${key('variant')}`} onClick={verbs.variant}>
          <icon.Variant />
        </icon.IconButton>
      )}
      {mayEdit && result && (
        <icon.IconButton label={`${liked ? '取消喜欢' : '喜欢'} ${key('like')}`} onClick={() => void act.like(store, [id], !liked)}>
          <icon.Heart filled={liked} />
        </icon.IconButton>
      )}
      {verbs.focus && (
        <icon.IconButton label={`聚焦：输入、历史和细节 ${key('openDepth')}`} onClick={verbs.focus}>
          <icon.Layers />
        </icon.IconButton>
      )}
      {mayEdit && verbs.edit && (
        <icon.IconButton label={`编辑：加步骤修改这张图 ${key('editPicture')}`} onClick={verbs.edit}>
          <icon.Pencil />
        </icon.IconButton>
      )}
      <MoreMenu store={store} menu="node.bar">
        {(close, anchor) => (
          <>
            <MenuAction
              icon={<icon.Export />}
              label="导出"
              hint={key('export')}
              onPick={() => {
                close()
                openDelivery(store, 'export', [id], anchor)
              }}
            />
            {/* The desktop app drags a picture out with Alt; a browser saves it instead. */}
            {!shell && shown && (
              <MenuAction
                icon={<icon.Download />}
                label="下载"
                onPick={() => {
                  close()
                  act.download(assetUrl(shown.asset), `${p.name}${shown.asset.slice(shown.asset.lastIndexOf('.'))}`)
                }}
              />
            )}
            {mayEdit && (
              <MenuAction
                icon={<icon.Variant />}
                label="用它画一张新图"
                onPick={() => {
                  close()
                  verbs.draw()
                }}
              />
            )}
            {mayEdit && (
              <MenuAction
                icon={<icon.Trash />}
                label="删除"
                hint="Delete"
                onPick={() => {
                  close()
                  void act.remove([id])
                }}
              />
            )}
          </>
        )}
      </MoreMenu>
    </div>
  )
}
