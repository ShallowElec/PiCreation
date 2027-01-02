import { canMergeShots } from '@picreation/kernel/shared/joinShots'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { useRef, useState, type DragEvent, type KeyboardEvent, type Ref } from 'react'
import { AgentMark } from '../agent/AgentMark'
import { filmPiece } from '../agent/marks'
import { MenuAction } from '../canvas/controls'
import * as icon from '../icons'
import { held } from '../modal'
import { place, Popover } from '../popover'
import type { BoardAccess, BoardRow, boardRows, ShotActions } from './boardRows'
import { ShotCell, type MakeWays } from './ShotMake'
import type { ShotMake } from './shotMakes'
import { resolveShotMedia, ShotThumbImage } from './shotPresentation'
import { ShotState } from './ShotState'

type Board = ReturnType<typeof boardRows>

interface MenuProps {
  access: BoardAccess
  board: Board
  actions: ShotActions
  canReorder: boolean
  open(id: string, focus?: 'duration' | 'words'): void
}

/** The wall and the single shot act on the same episode positions, never on positions within the filter. */
export function ShotMenu({
  row: { shot, index, linkedId },
  board: { rows },
  access: { mayEdit, editable },
  canReorder,
  actions,
  open,
  close,
  caret,
}: MenuProps & { row: BoardRow; close(): void; caret?: number }) {
  const pick = (run: () => void) => () => {
    close()
    run()
  }
  const next = rows[index + 1]
  const merge = next ? canMergeShots(shot, next.shot) : { ok: false, reason: '没有下一镜可合并' }
  const locked = editable ? undefined : '正在更新分镜'
  const unsplit = !shot.action.trim()
    ? '还没有画面描述'
    : caret !== undefined && (caret <= 0 || caret >= shot.action.length)
      ? '先把光标放到要拆分的位置'
      : locked
  const order = canReorder ? undefined : (locked ?? '清除筛选后调整顺序')
  const before = order ?? (index === 0 ? '已经是第一镜' : undefined)
  const after = order ?? (!next ? '已经是最后一镜' : undefined)
  const unmerged = merge.ok ? locked : merge.reason
  return (
    <>
      {caret === undefined && <MenuAction label="打开单镜" onPick={pick(() => open(shot.id))} />}
      {linkedId && (
        <MenuAction
          label="在画布中查看"
          onPick={pick(() => {
            actions.onSelectDetail(shot.id)
            actions.onLocateCanvas(linkedId)
          })}
        />
      )}
      {(shot.source.trim() || shot.anchor) && <MenuAction label="定位原文" onPick={pick(() => actions.onLocateScript(shot.id))} />}
      {mayEdit && (
        <>
          <MenuAction
            label="拆分"
            {...(unsplit && { disabled: unsplit })}
            onPick={pick(() => (caret === undefined ? open(shot.id, 'words') : actions.onSplitShot(shot.id, caret)))}
          />
          <MenuAction label="合并下一镜" {...(unmerged && { disabled: unmerged })} onPick={pick(() => actions.onMergeShot(shot.id))} />
          <MenuAction label="在下方插入镜头" {...(locked && { disabled: locked })} onPick={pick(() => actions.onAddShot(index))} />
          <MenuAction label="前移镜头" {...(before && { disabled: before })} onPick={pick(() => actions.onMoveShot(index, -1))} />
          <MenuAction label="后移镜头" {...(after && { disabled: after })} onPick={pick(() => actions.onMoveShot(index, 1))} />
          <MenuAction label="删除镜头" {...(locked && { disabled: locked })} onPick={pick(() => actions.onRemoveShot(shot, index))} />
        </>
      )}
    </>
  )
}

interface Props extends MenuProps {
  episode: string
  makes: readonly ShotMake[]
  ways: MakeWays
  choices: readonly { id: string; name: string }[]
  hideStills: boolean
  hideNotes: boolean
  selectedRef: Ref<HTMLElement>
  buttonRef: Ref<HTMLButtonElement>
  move(id: string): void
}

/** A press on the menu of a different shot does not select it. The keyboard and pointer open the very same actions. */
function Cell({
  row,
  props,
  make,
  tabStop,
  drag,
}: {
  row: BoardRow
  props: Props
  make: ShotMake | undefined
  tabStop: boolean
  drag: {
    className: string
    onDragStart(event: DragEvent): void
    onDragOver(event: DragEvent): void
    onDrop(event: DragEvent): void
    onDragEnd(): void
  }
}) {
  const { shot, num, linkedId, length, refStatus } = row
  const { board, access, hideNotes, hideStills, episode, ways, choices, open, actions, canReorder } = props
  const { doc, store, editable } = access
  const selected = board.detail === row
  const anchor = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState<{ x: number; y: number } | 'button' | null>(null)
  const media = hideStills ? null : resolveShotMedia(doc, shot, linkedId)
  const clock = `${editable && length.clips <= 1 ? '编辑' : '查看'}镜头 ${num} 时长`
  const text = shot.action.trim() || shot.sound.trim()
  const notes = !hideNotes && [shot.size, shot.camera, shot.people, shot.scene, shot.action.trim() && shot.sound].filter(Boolean)
  const issue = [refStatus.label, refStatus.unsupported && '不支持参考图'].filter(Boolean).join('，')
  const more = `镜头 ${num} 更多操作`
  const { className, ...events } = drag
  return (
    <article
      ref={selected ? props.selectedRef : undefined}
      className={`story-shot board-cell${selected ? ' selected' : ''}${className}`}
      draggable={canReorder}
      {...events}
      onContextMenu={(event) => {
        event.preventDefault()
        setMenu({ x: event.clientX, y: event.clientY })
      }}
    >
      <AgentMark store={store} place={filmPiece(shot.id)} />
      <div className={media ? 'still-box' : 'wall-meta'}>
        {media && (
          <>
            {media.url ? (
              <ShotThumbImage key={media.url} src={media.url} alt={`镜头 ${num}`} fallback="暂无画面" />
            ) : (
              <span className="story-thumb-empty">暂无画面</span>
            )}
            <ShotCell store={store} episode={episode} shot={shot.id} make={make} ways={ways} choices={choices} />
          </>
        )}
        <span className="wall-notices">
          {media?.kind === 'ref' && <span>参考图</span>}
          {issue && (
            <button type="button" className="shot-gap-action" data-tip={issue} onClick={() => ways.details(shot.id)}>
              <icon.Alert />
              <span>{issue}</span>
            </button>
          )}
          {length.unread && !length.inCut && <span className="warn">时长无法识别</span>}
          <ShotState store={store} shot={shot.id} className="still-corner-tag" />
        </span>
        <span className="board-num mono">{num}</span>
        <button type="button" className="wall-clock mono" aria-label={clock} data-tip={clock} onClick={() => open(shot.id, 'duration')}>
          {lengthText(length.seconds)}
        </button>
        <span className="wall-more" ref={anchor}>
          <button
            ref={button}
            type="button"
            className="icon-button small"
            aria-label={more}
            aria-expanded={!!menu}
            aria-haspopup="menu"
            data-tip={more}
            onClick={() => setMenu(menu ? null : 'button')}
          >
            <icon.More />
          </button>
          {menu && (
            <Popover
              anchor={anchor}
              role="menu"
              className="menu board-shot-menu"
              where={(at, size, screen) => {
                const point = menu === 'button' ? at : { left: menu.x, right: menu.x, top: menu.y, bottom: menu.y }
                return place(point, size, screen, 'below', 'start', 4)
              }}
              close={() => setMenu(null)}
            >
              <ShotMenu {...props} row={row} close={() => setMenu(null)} />
            </Popover>
          )}
        </span>
      </div>
      <button
        type="button"
        ref={selected ? props.buttonRef : undefined}
        className="wall-select"
        tabIndex={tabStop ? 0 : -1}
        aria-label={`镜头 ${num}`}
        aria-pressed={selected}
        aria-description={text || '暂无画面描述'}
        onClick={() => actions.onSelectDetail(shot.id)}
        onDoubleClick={() => open(shot.id)}
        onKeyDown={(event) => {
          if (held() || event.defaultPrevented || event.nativeEvent.isComposing) return
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault()
            button.current?.focus()
            setMenu('button')
          } else if (event.key === 'Enter') {
            event.preventDefault()
            open(shot.id)
          }
        }}
      >
        <span className="shot-description">{text || '暂无画面描述'}</span>
        {notes && notes.length > 0 && <span className="wall-notes">{notes.join('　')}</span>}
      </button>
    </article>
  )
}

export function BoardWall(props: Props) {
  const {
    access,
    board: { rows, visible, detail },
    canReorder,
    actions,
    makes,
    hideStills,
  } = props
  const [dragging, setDragging] = useState<string>()
  const [target, setTarget] = useState<{ id: string; after: boolean }>()
  const end = () => {
    setDragging(undefined)
    setTarget(undefined)
  }
  const start = (event: DragEvent, id: string) => {
    if (!canReorder) return
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', id)
    setDragging(id)
  }
  const after = (event: DragEvent) => {
    const box = event.currentTarget.getBoundingClientRect()
    return event.clientX > box.left + box.width / 2
  }
  const over = (event: DragEvent, id: string) => {
    if (!canReorder || !dragging || dragging === id) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const right = after(event)
    if (target?.id !== id || target.after !== right) setTarget({ id, after: right })
  }
  const drop = (event: DragEvent, row: BoardRow) => {
    if (!canReorder || !dragging) return
    event.preventDefault()
    const from = rows.findIndex(({ shot }) => shot.id === dragging)
    const insert = row.index + Number(after(event))
    const to = insert - Number(from < insert)
    if (from >= 0 && from !== to) actions.onReorderShot(from, to)
    end()
  }
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || held()) return
    const { key } = event
    const vertical = key === 'ArrowDown' || key === 'ArrowUp'
    if (!vertical && key !== 'ArrowLeft' && key !== 'ArrowRight') return
    const at = detail ? visible.indexOf(detail) : -1
    // Read the grid once on a vertical key, never the geometry of every picture as the wall scrolls.
    const stride = vertical ? Number(getComputedStyle(event.currentTarget).getPropertyValue('--board-columns')) : 1
    const to = at < 0 ? 0 : at + (key === 'ArrowRight' || key === 'ArrowDown' ? stride : -stride)
    event.preventDefault()
    if (visible[to]) props.move(visible[to].shot.id)
  }
  const byShot = new Map(makes.map((make) => [make.shot, make]))
  const tabStop = detail && visible.includes(detail) ? detail : visible[0]
  return (
    <div className={`board-wall${hideStills ? ' text-only' : ''}`} aria-label="分镜列表" onKeyDown={keys}>
      {visible.map((row) => {
        const id = row.shot.id
        return (
          <Cell
            key={id}
            props={props}
            row={row}
            make={byShot.get(id)}
            tabStop={tabStop === row}
            drag={{
              className: dragging === id ? ' dragging' : target?.id === id ? (target.after ? ' drop-after' : ' drop-before') : '',
              onDragStart: (event) => start(event, id),
              onDragOver: (event) => over(event, id),
              onDrop: (event) => drop(event, row),
              onDragEnd: end,
            }}
          />
        )
      })}
      {access.mayEdit && (
        <button type="button" className="board-wall-add" onClick={() => actions.onAddShot()}>
          <icon.Plus />
          添加镜头
        </button>
      )}
    </div>
  )
}
