/**
 * What can be done with the picture whose page is open: a rail of tools at its left, each an icon with its name under it,
 * grouped and in the order their plugins say (editPage.ts). What does not fit in the window's height is in 更多 at its
 * end; undo and redo stand at its foot. A tool can always be taken in hand: its panel says what keeps it from running.
 */
import { createElement, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { isStepIcon } from '@picreation/plugin-api'
import { pluginIconUrl } from '@picreation/kernel/shared/api'
import * as act from '../actions'
import { IconButton, More, Plugin, PluginImage, Redo, STEP_ICON, Undo } from '../icons'
import { place, Popover } from '../popover'
import { useKeyOf } from '../registry'
import { useStore, type Store } from '../store'
import { MenuAction } from './controls'
import { mediaOf, type StepKinds } from './EditLayer'
import { fitRail, kindName, railOf, sheetHeight, type StepDef } from './editPage'
import type { EditPage } from './hooks/useEditPage'

/** The icon edit step `c` names, or a plugin's for one that names none. */
export const stepIcon = ({ plugin, data: { icon } }: StepDef): ReactNode =>
  icon === undefined ? <Plugin /> : isStepIcon(icon) ? createElement(STEP_ICON[icon]) : <PluginImage src={pluginIconUrl(plugin, icon)} />

const resized = (listener: () => void) => {
  addEventListener('resize', listener)
  return () => removeEventListener('resize', listener)
}

export function EditRail({ store, page, kinds }: { store: Store; page: EditPage; kinds: StepKinds }) {
  const folded = useStore(store, (s) => s.inspectorFolded)
  const height = useSyncExternalStore(resized, () => innerHeight - sheetHeight({ w: innerWidth, h: innerHeight }, !folded))
  const { groups, more } = fitRail(railOf(kinds, mediaOf(page.doc)), height)
  return (
    <nav className="edit-rail" aria-label="编辑工具">
      {groups.map((group) => (
        <div key={kindName(group[0]!)} role="group">
          {group.map((c) => (
            <Cell
              key={kindName(c)}
              icon={stepIcon(c)}
              name={c.data.name}
              tip={c.data.description}
              on={page.at.cell === kindName(c)}
              onClick={() => page.do.take(kindName(c))}
            />
          ))}
        </div>
      ))}
      {more.length > 0 && <MoreTools tools={more} page={page} />}
      <UndoRedo store={store} />
    </nav>
  )
}

function Cell({ icon, name, tip, on, onClick }: { icon: ReactNode; name: string; tip: string | undefined; on: boolean; onClick(): void }) {
  return (
    <button className={on ? 'on' : undefined} aria-pressed={on} data-tip={tip} aria-description={tip} onClick={onClick}>
      {icon}
      <span>{name}</span>
    </button>
  )
}

/** 更多: the tools the window has no height for, and those that name no group. Lit while one of them is in hand. */
function MoreTools({ tools, page }: { tools: StepDef[]; page: EditPage }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const close = () => setOpen(false)
  return (
    <div ref={root}>
      <button
        className={tools.some((c) => page.at.cell === kindName(c)) ? 'on' : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen(!open)}
      >
        <More />
        <span>更多</span>
      </button>
      {open && (
        <Popover
          anchor={root}
          where={(at, menu, screen) => place(at, menu, screen, 'right', 'center', 12)}
          className="menu up"
          role="menu"
          close={close}
        >
          {tools.map((c) => (
            <MenuAction
              key={kindName(c)}
              icon={stepIcon(c)}
              label={c.data.name}
              onPick={() => {
                close()
                page.do.take(kindName(c))
              }}
            />
          ))}
        </Popover>
      )}
    </div>
  )
}

function UndoRedo({ store }: { store: Store }) {
  const history = useStore(store, (s) => s.history)
  const keyOf = useKeyOf(store)
  return (
    <div className="edit-rail-foot">
      <IconButton
        small
        label={history.undo ? `撤销「${history.undo}」 ${keyOf('undo')}` : '撤销'}
        disabled={!history.undo}
        onClick={() => void act.undo(store)}
      >
        <Undo />
      </IconButton>
      <IconButton
        small
        label={history.redo ? `重做「${history.redo}」 ${keyOf('redo')}` : '重做'}
        disabled={!history.redo}
        onClick={() => void act.redo(store)}
      >
        <Redo />
      </IconButton>
    </div>
  )
}
