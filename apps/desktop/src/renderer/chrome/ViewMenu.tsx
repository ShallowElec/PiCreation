/**
 * Where the camera is and where it can go: the view menu (zoom, fitting, the groups in turn, back and forward, the saved
 * views, tidying), which the zoom pill in the bottom-right corner opens, and the pill itself.
 */
import { useCallback, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { readFrame } from '@picreation/kernel/shared/frame'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { savedViews } from '@picreation/kernel/shared/savedView'
import { tidyMoves } from '@picreation/kernel/shared/tidy'
import * as act from '../actions'
import { zoomAt } from '../canvas/camera'
import { useNavigation, type Navigation } from '../canvas/navigation'
import { useView, type View } from '../canvas/view'
import * as icon from '../icons'
import { isEnter } from '../keys'
import { chordText } from '../keymap'
import { MOD } from '../labels'
import { useKeymap, useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Flyout } from './Flyout'

/** A row of a menu: what it does, and its key at the right. */
export function Item({
  children,
  hint,
  onClick,
  disabled,
  tip,
}: {
  children: ReactNode
  hint?: string
  onClick: (e: MouseEvent<HTMLButtonElement>) => void
  disabled?: boolean
  /** Why it cannot be used now, shown while the pointer rests on it. */
  tip?: string | undefined
}) {
  return (
    <button className="item" onClick={onClick} disabled={disabled} data-tip={tip}>
      <span>{children}</span>
      {hint && <kbd>{hint}</kbd>}
    </button>
  )
}

/** The camera's zoom in percent, read on its own so that a zoom renders only what shows it. */
export function Zoomed({ view, children }: { view: View; children: (percent: number) => ReactNode }) {
  return children(useView(view, (v) => Math.round(v.camera.z * 100)))
}

/**
 * Where the camera is and where it can go: zoom, fitting, the groups in turn, back and forward, the saved views; and
 * tidying the canvas.
 */
function ViewMenu({ store, view, navigation, close }: { store: Store; view: View; navigation: Navigation; close: () => void }) {
  const selection = useStore(store, (s) => s.focus.selection)
  const groups = useStore(store, (s) => Object.values(s.doc.nodes).some((n) => readFrame(n)))
  const canBack = useNavigation(navigation, (n) => n.canBack)
  const canForward = useNavigation(navigation, (n) => n.canForward)
  const keyOf = useKeyOf(store)
  const middle = () => ({ x: view.viewport.w / 2, y: view.viewport.h / 2 })
  const noGroups = groups ? undefined : '没有画框'
  const doc = useStore(store, (s) => s.doc)
  const tidied = useMemo(() => tidyMoves(doc, 'canvas')?.length === 0, [doc])
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  // What the mouse wheel does is a setting, which the note at the menu's foot follows.
  const wheel = useStore(store, (s) => s.preferences.wheel)
  // A choice is made once, as in any menu: what it does shows on the canvas, which the menu would stand over.
  const pick = (go: () => void) => () => {
    close()
    go()
  }
  return (
    <Flyout close={close}>
      <h3>
        <Zoomed view={view}>{(percent) => `缩放 ${percent}%`}</Zoomed>
      </h3>
      <Item hint={keyOf('zoomIn')} onClick={pick(() => view.glide(zoomAt(view.heading, middle(), 1.5), 200))}>
        放大
      </Item>
      <Item hint={keyOf('zoomOut')} onClick={pick(() => view.glide(zoomAt(view.heading, middle(), 1 / 1.5), 200))}>
        缩小
      </Item>
      <Item hint={keyOf('zoomReset')} onClick={pick(() => view.glide(zoomAt(view.heading, middle(), 1 / view.heading.z)))}>
        100%
      </Item>
      <hr />
      <Item hint={keyOf('fitAll')} onClick={pick(() => navigation.fitAll())}>
        显示全部
      </Item>
      <Item
        hint={keyOf('fitSelection')}
        onClick={pick(() => navigation.fitSelection())}
        disabled={!selection}
        tip={selection ? undefined : '没有选中的'}
      >
        显示所选
      </Item>
      <hr />
      <Item hint={keyOf('previousGroup')} onClick={pick(() => navigation.group(-1))} disabled={!groups} tip={noGroups}>
        上一个画框
      </Item>
      <Item hint={keyOf('nextGroup')} onClick={pick(() => navigation.group(1))} disabled={!groups} tip={noGroups}>
        下一个画框
      </Item>
      <hr />
      <Item hint={keyOf('back')} onClick={pick(() => navigation.back())} disabled={!canBack} tip={canBack ? undefined : '没有可后退的'}>
        后退
      </Item>
      <Item
        hint={keyOf('forward')}
        onClick={pick(() => navigation.forward())}
        disabled={!canForward}
        tip={canForward ? undefined : '没有可前进的'}
      >
        前进
      </Item>
      {mayEdit && (
        <>
          <hr />
          <Item
            hint={keyOf('tidy')}
            onClick={pick(() => void act.tidy(store, 'canvas'))}
            disabled={tidied}
            tip={tidied ? '已经整理好了' : undefined}
          >
            整理画布
          </Item>
        </>
      )}
      <SavedViews store={store} navigation={navigation} pick={pick} />
      <p className="quiet">{wheel === 'pan' ? `鼠标滚轮平移，${MOD}滚轮或双指捏合缩放` : '鼠标滚轮或双指捏合缩放'}，鼠标侧键后退和前进</p>
    </Flyout>
  )
}

/**
 * The project's saved views: saving what the window shows, and each view to go back to (⌥1–⌥9 for the first nine),
 * rename in place or delete. Each change is a command, so undo takes it back.
 */
function SavedViews({
  store,
  navigation,
  pick,
}: {
  store: Store
  navigation: Navigation
  /** Does what a choice of the menu does and closes it. */
  pick: (go: () => void) => () => void
}) {
  const doc = useStore(store, (s) => s.doc)
  const views = useMemo(() => savedViews(doc), [doc])
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const chords = useKeymap(store).find((b) => b.plugin === APP && b.command === 'savedView')?.keys ?? []
  const [renaming, setRenaming] = useState<string | null>(null)
  if (!mayEdit && views.length === 0) return null
  return (
    <>
      <hr />
      {mayEdit && <Item onClick={() => void act.saveView(store, navigation.here())}>保存当前视图</Item>}
      {views.map((v, i) => {
        const chord = chords[i]
        return (
          <div key={v.id} className="saved-view">
            {renaming === v.id ? (
              <RenameField
                name={v.name}
                label="视图名称"
                done={(name) => {
                  setRenaming(null)
                  if (name && name !== v.name) act.rename(store, v.id, name)
                }}
              />
            ) : (
              <Item hint={chord ? chordText(chord) : ''} onClick={pick(() => navigation.show(v.rect))}>
                {v.name}
              </Item>
            )}
            {mayEdit && (
              <>
                <icon.IconButton small label="重命名" onClick={() => setRenaming(v.id)}>
                  <icon.Pencil />
                </icon.IconButton>
                <icon.IconButton small label="删除视图" onClick={() => void act.remove(store, [v.id])}>
                  <icon.Trash />
                </icon.IconButton>
              </>
            )}
          </div>
        )
      })}
    </>
  )
}

/**
 * A name being edited: Enter or leaving the field keeps it, Esc puts the old one back and keeps the panel open. `done`
 * also hears whether one of these keys ended it: the keyboard's focus is then nowhere until someone puts it somewhere.
 */
export function RenameField({
  name,
  label,
  maxLength,
  done,
}: {
  name: string
  label: string
  maxLength?: number
  done: (name: string, keyed: boolean) => void
}) {
  const keyed = useRef(false)
  const end = (field: HTMLInputElement) => {
    keyed.current = true
    field.blur()
  }
  return (
    <input
      className="rename"
      aria-label={label}
      defaultValue={name}
      maxLength={maxLength}
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => done(e.currentTarget.value.trim(), keyed.current)}
      onKeyDown={(e) => {
        if (isEnter(e)) {
          // The rest of the key press goes to what has the focus by then, and would press it.
          e.preventDefault()
          end(e.currentTarget)
        }
        if (e.key === 'Escape') {
          // Esc here only ends the edit: the panel and the canvas, which take it from the window too, must not see it.
          e.stopPropagation()
          e.currentTarget.value = name
          end(e.currentTarget)
        }
      }}
    />
  )
}

/**
 * The zoom pill under the minimap: the minimap's toggle while there is a map
 * (`map` says whether it shows), zoom out, the zoom itself, which opens the view menu above the pill, zoom in, and fit
 * everything.
 */
export function ZoomCluster({ store, view, navigation, map }: { store: Store; view: View; navigation: Navigation; map: boolean | null }) {
  const [menu, setMenu] = useState(false)
  const close = useCallback(() => setMenu(false), [])
  const keyOf = useKeyOf(store)
  const zoom = (by: number) => view.glide(zoomAt(view.heading, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, by), 200)
  const mapLabel = `${map ? '收起小地图' : '展开小地图'} ${keyOf('minimap')}`
  return (
    <div className="zoom-cluster cluster">
      {map !== null && (
        <button
          className={`icon-button small${map ? ' on' : ''}`}
          aria-label={mapLabel}
          data-tip={mapLabel}
          aria-pressed={map}
          onClick={() => act.savePreferences(store, { minimap: map ? 'hidden' : 'shown' })}
        >
          <icon.Minimap />
        </button>
      )}
      <icon.IconButton small label={`缩小 ${keyOf('zoomOut')}`} onClick={() => zoom(1 / 1.5)}>
        <icon.Minus />
      </icon.IconButton>
      <Zoomed view={view}>
        {(percent) => (
          <button className="zoom-percent" aria-label={`缩放 ${percent}%`} aria-expanded={menu} onClick={() => setMenu(!menu)}>
            {percent}%
            <icon.ChevronDown />
          </button>
        )}
      </Zoomed>
      <icon.IconButton small label={`放大 ${keyOf('zoomIn')}`} onClick={() => zoom(1.5)}>
        <icon.Plus />
      </icon.IconButton>
      <icon.IconButton small label={`显示全部 ${keyOf('fitAll')}`} onClick={() => navigation.fitAll()}>
        <icon.Viewfinder />
      </icon.IconButton>
      {menu && <ViewMenu store={store} view={view} navigation={navigation} close={close} />}
    </div>
  )
}
