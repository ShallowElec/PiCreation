import { canMergeShots, type MergeCheck } from '@picreation/kernel/shared/joinShots'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { useCallback, useState, type DragEvent, type Ref } from 'react'
import { AgentMark } from '../agent/AgentMark'
import { filmPiece } from '../agent/marks'
import { Flyout } from '../chrome/Flyout'
import { PanelButton } from '../chrome/PanelButton'
import { Item } from '../chrome/ViewMenu'
import * as icon from '../icons'
import { Chip } from '../ui/labels'
import type { BoardAccess, BoardRow, boardRows, ShotActions } from './boardRows'
import type { StoryShot } from './draft'
import { ShotCell, type MakeWays } from './ShotMake'
import type { ShotMake } from './shotMakes'
import { resolveShotMedia, ShotThumbImage } from './shotPresentation'
import { ShotState } from './ShotState'

export interface BoardView {
  layout: 'read' | 'grid' | 'strip'
  hideStills: boolean
  hideNotes: boolean
  detailOpen: boolean
  /** The empty shot the board was begun with: its words take the keys as it comes. */
  firstShotId?: string | undefined
}

export interface ListActions extends ShotActions {
  onAddShot(afterIndex?: number): void
  onMoveShot(index: number, direction: -1 | 1): void
  onReorderShot(from: number, to: number): void
  onSplitShot(id: string, at: number): void
  onMergeShot(id: string): void
}

const NO_NEXT: MergeCheck = { ok: false, reason: '没有下一镜可合并' }

export function BoardList({
  access: { store, doc, mayEdit, editable },
  episode,
  makes,
  ways,
  choices,
  board: { rows, visible, detail },
  view: { layout, hideStills, hideNotes, detailOpen, firstShotId },
  canReorder,
  selectedRef,
  showDetail,
  actions,
}: {
  access: BoardAccess
  episode: string
  makes: readonly ShotMake[]
  ways: MakeWays
  /** The stills of the project a shot can show. */
  choices: readonly { id: string; name: string }[]
  board: ReturnType<typeof boardRows>
  view: BoardView
  canReorder: boolean
  selectedRef: Ref<HTMLElement>
  showDetail(shotId: string, focus?: 'duration'): void
  actions: ListActions
}) {
  const [menuShotId, setMenuShotId] = useState<string | null>(null)
  const [caretByShot, setCaretByShot] = useState<Record<string, number>>({})
  const [draggedShotId, setDraggedShotId] = useState<string | null>(null)
  const [dropShotId, setDropShotId] = useState<string | null>(null)
  const closeShotMenu = useCallback(() => setMenuShotId(null), [])
  if (!visible.length) return null

  const { onSelectDetail, onDetail, onLocateCanvas, onLocateScript, onUpdateShot, onRemoveShot, onAddShot } = actions
  const { onMoveShot, onReorderShot, onSplitShot, onMergeShot } = actions
  const reading = layout === 'read'
  const strip = layout === 'strip'
  const gridCells = visible.length + (mayEdit ? 1 : 0)
  const gridBalance = gridCells <= 6 ? 'cells-few' : gridCells <= 8 ? 'cells-mid' : ''
  const listClass = reading ? `board-reading${hideStills ? ' narrow' : ''}` : strip ? 'board-strip-view' : `board-grid-view ${gridBalance}`
  const itemClass = reading ? 'board-row' : strip ? 'board-strip-card' : 'board-grid-card'
  const addClass = reading ? 'story-btn sm quiet board-read-add' : strip ? 'board-grid-add strip-add' : 'board-grid-add'

  const shotProps = (shot: StoryShot, index: number) => ({
    ref: shot.id === detail?.shot.id ? selectedRef : undefined,
    onClick: () => onSelectDetail(shot.id),
    draggable: canReorder,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      if ((event.target as Element).closest?.('textarea, input, select, button')) {
        event.preventDefault()
        return
      }
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', shot.id)
      setDraggedShotId(shot.id)
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!canReorder || !draggedShotId || draggedShotId === shot.id) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      setDropShotId(shot.id)
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!canReorder) return
      event.preventDefault()
      const id = event.dataTransfer.getData('text/plain') || draggedShotId
      const from = rows.findIndex((item) => item.shot.id === id)
      if (from < 0 || from === index) {
        setDropShotId(null)
        setDraggedShotId(null)
        return
      }
      const box = event.currentTarget.getBoundingClientRect()
      const after = layout === 'strip' ? event.clientX > box.left + box.width / 2 : event.clientY > box.top + box.height / 2
      let to = index + (after ? 1 : 0)
      if (from < to) to -= 1
      onReorderShot(from, Math.max(0, Math.min(rows.length - 1, to)))
      setDropShotId(null)
      setDraggedShotId(null)
    },
    onDragEnd: () => {
      setDropShotId(null)
      setDraggedShotId(null)
    },
  })

  const updateCaret = (shot: StoryShot, element: HTMLTextAreaElement) => {
    setCaretByShot((current) => (current[shot.id] === element.selectionStart ? current : { ...current, [shot.id]: element.selectionStart }))
  }

  const renderNotes = ({ shot, linkedId, refStatus }: BoardRow, showInlineGap: boolean) => {
    const noteChips = hideNotes
      ? []
      : [shot.size?.trim(), shot.camera?.trim(), shot.people.trim(), shot.scene.trim()].filter((v): v is string => Boolean(v))
    const showSound = Boolean(shot.sound.trim()) && (!hideNotes || !shot.action.trim())
    if (!showSound && noteChips.length === 0 && !showInlineGap && !linkedId) return null
    return (
      <div className="shot-meta">
        {showSound && (
          <div className="shot-sound-line">
            <icon.Sound on />
            <span>{shot.sound}</span>
          </div>
        )}
        <div className="shot-chips">
          {noteChips.map((text, idx) => (
            <Chip key={`${text}-${idx}`}>{text}</Chip>
          ))}
          {showInlineGap && (
            <button type="button" className="shot-gap-action" onClick={() => showDetail(shot.id)}>
              <icon.Alert />
              <span>{refStatus.label}</span>
            </button>
          )}
          {linkedId && (
            <button type="button" className="shot-link-action" onClick={() => onLocateCanvas(linkedId)}>
              <icon.Viewfinder />
              <span>在画布中查看</span>
            </button>
          )}
        </div>
      </div>
    )
  }

  const fromMenu = (run: () => void) => () => {
    closeShotMenu()
    run()
  }
  const renderMenu = ({ shot, index, linkedId, num }: BoardRow, at: number, splitDisabled: boolean, merge: MergeCheck) => {
    const isMenuOpen = menuShotId === shot.id
    return (
      // What is picked in the menu says what is selected then, not the row it stands in.
      <div className="shot-menu-wrap" onClick={(event) => event.stopPropagation()}>
        <button
          type="button"
          className="icon-button small"
          aria-label={`镜头 ${num} 更多操作`}
          aria-expanded={isMenuOpen}
          onClick={() => setMenuShotId(isMenuOpen ? null : shot.id)}
        >
          <icon.More />
        </button>
        {isMenuOpen && (
          <Flyout close={closeShotMenu}>
            <Item onClick={fromMenu(() => showDetail(shot.id))}>编辑详情</Item>
            {linkedId && <Item onClick={fromMenu(() => onLocateCanvas(linkedId))}>在画布中查看</Item>}
            {(shot.source.trim() || shot.anchor) && <Item onClick={fromMenu(() => onLocateScript(shot.id))}>定位原文</Item>}
            {mayEdit && (
              <>
                <Item disabled={splitDisabled} onClick={fromMenu(() => onSplitShot(shot.id, at))}>
                  按光标拆分
                </Item>
                <Item
                  disabled={!editable || !merge.ok}
                  tip={merge.ok ? undefined : merge.reason}
                  onClick={fromMenu(() => onMergeShot(shot.id))}
                >
                  合并下一镜
                </Item>
                <Item onClick={fromMenu(() => onAddShot(index))}>在下方插入镜头</Item>
                <hr />
                <Item onClick={fromMenu(() => onRemoveShot(shot, index))}>删除镜头</Item>
              </>
            )}
          </Flyout>
        )}
      </div>
    )
  }

  const renderShot = (row: BoardRow) => {
    const { shot, index, linkedId, refStatus, num, length } = row
    const selected = detail === row
    const { seconds, clips } = length
    const media = hideStills ? null : resolveShotMedia(doc, shot, linkedId)
    const make = makes.find((one) => one.shot === shot.id)
    const thumb = media && (
      <div className="board-still-col">
        <button
          type="button"
          className={`still-box${media.kind === 'ref' ? ' ref' : ''}${media.url ? '' : ` empty${refStatus.needsAttention ? ' missing' : ''}`}`}
          aria-label={linkedId ? `在画布中查看镜头 ${num}` : `查看镜头 ${num} 详情`}
          onClick={() => (linkedId ? onLocateCanvas(media.nodeId ?? linkedId) : showDetail(shot.id))}
        >
          {media.url ? (
            <ShotThumbImage key={media.url} src={media.url} alt={`镜头 ${num}`} fallback="暂无画面" />
          ) : make ? null : media.kind === 'linked-pending' ? (
            <ShotState store={store} shot={shot.id} className="story-thumb-empty" rest="暂无画面" />
          ) : refStatus.needsAttention ? (
            <span className="story-thumb-empty warn">
              <icon.Alert />
              <span>{refStatus.label}</span>
            </span>
          ) : (
            <span className="story-thumb-empty">暂无画面</span>
          )}
          {media.kind === 'ref' && <span className="still-top-tag">参考图</span>}
          {media.url && <ShotState store={store} shot={shot.id} className="still-corner-tag" />}
        </button>
        <ShotCell store={store} episode={episode} shot={shot.id} make={make} ways={ways} choices={choices} />
      </div>
    )
    // Show the missing/stale reference hint once per shot: in the empty thumbnail when visible, or as an independent
    // button below the prose when stills are hidden or the thumbnail is occupied by an image/pending canvas card.
    const showInlineGap = refStatus.needsAttention && (!media || !!make || Boolean(media.url) || media.kind === 'linked-pending')
    const at = caretByShot[shot.id] ?? -1
    const splitDisabled = !editable || !shot.action.trim() || at <= 0 || at >= shot.action.length
    const next = mayEdit && rows[index + 1]?.shot
    const merge = next ? canMergeShots(shot, next) : NO_NEXT
    const words = (
      <>
        <textarea
          className="shot-text-input"
          aria-label="画面"
          autoFocus={reading && shot.id === firstShotId && !shot.action}
          rows={reading ? 2 : 3}
          readOnly={!editable}
          value={shot.action}
          placeholder="填写画面描述"
          onChange={(event) => onUpdateShot(shot.id, { action: event.target.value })}
          onSelect={(event) => updateCaret(shot, event.currentTarget)}
          onMouseUp={(event) => updateCaret(shot, event.currentTarget)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key === 'Enter') {
              event.preventDefault()
              onSplitShot(shot.id, event.currentTarget.selectionStart)
            }
          }}
        />
        {mayEdit && (
          <div className="shot-edit-actions" aria-label={`镜头 ${num} 编辑操作`}>
            <button
              type="button"
              className="story-btn xs quiet"
              disabled={splitDisabled}
              aria-label="拆分"
              data-tip="在光标处拆分（Ctrl/⌘+Shift+Enter）"
              onClick={() => onSplitShot(shot.id, at)}
            >
              拆分
            </button>
            <button
              type="button"
              className="story-btn xs quiet"
              disabled={!editable || !merge.ok}
              aria-label="合并下一镜"
              data-tip={merge.ok ? undefined : merge.reason}
              onClick={() => onMergeShot(shot.id)}
            >
              合并下一镜
            </button>
          </div>
        )}
        {renderNotes(row, showInlineGap)}
      </>
    )
    const detailButton = (
      <PanelButton
        className="story-btn xs quiet"
        side="right"
        open={detailOpen && selected}
        set={(open) => (open ? showDetail(shot.id) : onDetail(false))}
      >
        详情
      </PanelButton>
    )
    const menu = renderMenu(row, at, splitDisabled, merge)
    const selectedClass = selected ? (reading ? ' selected' : ' expanded') : ''
    const dragClass = `${draggedShotId === shot.id ? ' dragging' : ''}${dropShotId === shot.id ? ' drop-target' : ''}`
    const label = `${editable && clips <= 1 ? '编辑' : '查看'}镜头 ${num} 时长`
    return (
      <article
        key={shot.id}
        className={`story-shot ${itemClass}${hideStills ? ' no-still' : ''}${selectedClass}${dragClass}`}
        {...shotProps(shot, index)}
      >
        <AgentMark store={store} place={filmPiece(shot.id)} />
        {reading ? (
          <div className="board-row-main">
            <div className="board-num-col">
              <span className="board-num mono">{num}</span>
              {mayEdit && (
                <div className="board-reorder">
                  <button
                    type="button"
                    aria-label="前移镜头"
                    data-tip={canReorder ? '上移' : '清除筛选后调整顺序'}
                    disabled={!canReorder || index === 0}
                    onClick={() => onMoveShot(index, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label="后移镜头"
                    data-tip={canReorder ? '下移' : '清除筛选后调整顺序'}
                    disabled={!canReorder || index === rows.length - 1}
                    onClick={() => onMoveShot(index, 1)}
                  >
                    ↓
                  </button>
                </div>
              )}
            </div>
            {thumb}
            <div className="board-words">{words}</div>
            <div className="board-row-end">
              <button
                type="button"
                className="sec-quiet mono"
                aria-label={label}
                data-tip={label}
                onMouseDown={(event) => {
                  if (event.button !== 0) return
                  // Don't start a row drag, but do commit a duration being typed in the cut.
                  event.preventDefault()
                  event.currentTarget.focus({ preventScroll: true })
                }}
                onClick={(event) => {
                  event.stopPropagation()
                  showDetail(shot.id, 'duration')
                }}
              >
                <icon.Clock />
                {lengthText(seconds)}
              </button>
              {detailButton}
              {menu}
            </div>
          </div>
        ) : (
          <>
            <header>
              <span className="board-num mono">{num}</span>
              <div className="story-inline-row">
                <span className="sec-quiet mono">{lengthText(seconds)}</span>
                {detailButton}
                {!strip && menu}
              </div>
            </header>
            {thumb}
            {words}
            {strip && (
              <footer>
                {mayEdit && (
                  <>
                    <button
                      type="button"
                      className="icon-button small"
                      aria-label="前移镜头"
                      data-tip={canReorder ? '前移' : '清除筛选后调整顺序'}
                      disabled={!canReorder || index === 0}
                      onClick={() => onMoveShot(index, -1)}
                    >
                      <icon.ArrowBack />
                    </button>
                    <button
                      type="button"
                      className="icon-button small"
                      aria-label="后移镜头"
                      data-tip={canReorder ? '后移' : '清除筛选后调整顺序'}
                      disabled={!canReorder || index === rows.length - 1}
                      onClick={() => onMoveShot(index, 1)}
                    >
                      <icon.ArrowForward />
                    </button>
                  </>
                )}
                {linkedId && (
                  <button type="button" className="story-btn xs quiet strip-locate" onClick={() => onLocateCanvas(linkedId)}>
                    画布
                  </button>
                )}
                {menu}
              </footer>
            )}
          </>
        )}
      </article>
    )
  }

  return (
    <div className={listClass} aria-label="分镜列表">
      {visible.map(renderShot)}
      {mayEdit && (
        <button type="button" className={addClass} onClick={() => onAddShot()}>
          <icon.Plus />
          <span>添加镜头</span>
        </button>
      )}
    </div>
  )
}
