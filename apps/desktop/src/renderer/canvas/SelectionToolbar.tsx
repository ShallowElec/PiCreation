/**
 * The 2D canvas's selection toolbar: a pill above what is selected, in screen space, with what can be done to it. What
 * is set on it is the inspector's (Inspector.tsx), and so is the run button where its card has none. One picture gets
 * 变体, 喜欢, 聚焦 and 编辑, and ⋯ with the rest, as its right-click menu lists them too (cardActions.tsx); several get
 * the selection bar's actions, a frame the frame bar's. Each ⋯ ends with what plugins place in its menu: `node.bar`,
 * `selection.bar` or `frame.bar`.
 */
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { readImage } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import * as icon from '../icons'
import { useKeyOf, useMenu } from '../registry'
import { holds, useStore, type Store } from '../store'
import { toScreen, type Rect } from './camera'
import { cardActions, type PictureVerbs } from './cardActions'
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

/** The one picture selected: its actions (cardActions.tsx) on the toolbar, and in ⋯ the rest, then plugins' `node.bar`. */
export function PictureTools({ store, id, verbs }: { store: Store; id: string; verbs: PictureVerbs }) {
  // The actions read the picture and the page's token when listed; these draw them again as either changes.
  const node = useStore(store, (s) => s.doc.nodes[id])
  useStore(store, (s) => holds(s, 'edit'))
  useStore(store, (s) => holds(s, 'run'))
  const key = useKeyOf(store)
  if (!readImage(node)) return null
  const actions = cardActions(store, [id], verbs, key)
  return (
    <div className="bar">
      {actions
        .filter((a) => a.bar)
        .map((a) => (
          <icon.IconButton
            key={a.id}
            label={[a.about ? `${a.label}：${a.about}` : a.label, a.hint].filter(Boolean).join(' ')}
            onClick={() => a.run(null)}
          >
            {a.icon}
          </icon.IconButton>
        ))}
      <MoreMenu store={store} menu="node.bar">
        {(close, anchor) =>
          actions
            .filter((a) => !a.bar)
            .map((a) => (
              <MenuAction
                key={a.id}
                icon={a.icon}
                label={a.label}
                {...(a.hint ? { hint: a.hint } : {})}
                {...(a.disabled ? { disabled: a.disabled } : {})}
                onPick={() => {
                  close()
                  a.run(anchor)
                }}
              />
            ))
        }
      </MoreMenu>
    </div>
  )
}
