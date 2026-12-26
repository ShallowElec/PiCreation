/**
 * Storyboard workspace: three layouts (list default, balanced grid, horizontal strip with collapsible duration ruler),
 * merged view settings popover, direct prose editing without layout reflow, the selected shot's details at the right and real
 * canvas-linked thumbnails. Never requires shot numbers or optional fields.
 */
import type { ProjectDocument } from '@picreation/core'
import type { OpenFilm } from '@picreation/kernel/shared/film'
import type { ShotRuns } from '@picreation/kernel/shared/followCut'
import { canMergeShots } from '@picreation/kernel/shared/joinShots'
import { lengthText, type ShotLength } from '@picreation/kernel/shared/shotLength'
import { shotVersions, type Version } from '@picreation/kernel/shared/shots'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type Ref } from 'react'
import { AgentMark } from '../agent/AgentMark'
import { filmPiece } from '../agent/marks'
import { Flyout } from '../chrome/Flyout'
import { PanelButton } from '../chrome/PanelButton'
import { SidePart } from '../chrome/Part'
import { SidePanel } from '../chrome/SidePanel'
import { Item } from '../chrome/ViewMenu'
import { SettingPicture } from '../film/SettingPicture'
import { changeFilm } from '../film/project'
import { OlderElsewhere } from '../film/OlderElsewhere'
import { ScriptPeople } from '../film/ScriptPeople'
import { lacksPicture, withCurrent, withLatest } from '@picreation/kernel/shared/settingPictures'
import { givePicture } from '../film/settingPictures'
import * as icon from '../icons'
import { closesOnEscape } from '../modal'
import type { Store } from '../store'
import { Card, Chip, Status } from '../ui/labels'
import type { StoryDraft, StoryShot } from './draft'
import { ImportSummary } from './ImportSummary'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { resolveShotMedia, ShotThumbImage, stillUrl, type ShotRefStatus } from './StoryEditor'
import { ShotState } from './ShotState'
import { ShotSteps } from './ShotSteps'

export type BoardLayout = 'read' | 'grid' | 'strip'
export type BoardFilter = 'all' | 'missing' | 'linked'

const LAYOUT_LABEL: Record<BoardLayout, string> = { read: '列表', grid: '网格', strip: '横排' }
const SHOT_SIZES = ['大远景', '远景', '全景', '中远景', '中景', '中近景', '近景', '特写', '大特写']
const CAM_MOVES = ['固定', '缓慢推镜', '拉镜', '缓慢摇镜', '跟拍', '手持']

/**
 * How long a shot runs in a cut somebody has edited. Another length trims its clip there, so it is taken once it is entered
 * and not with every key. For several clips there is no one length to set.
 */
function CutLength({
  runs: { seconds, clips },
  inputRef,
  readOnly,
  onSet,
}: {
  runs: ShotRuns
  inputRef: Ref<HTMLInputElement>
  readOnly: boolean
  onSet(text: string): void
}) {
  const [typed, setTyped] = useState<string>()
  const severalId = useId()
  const shown = lengthText(seconds)
  const several = clips > 1
  return (
    <>
      <input
        ref={inputRef}
        aria-label="时长"
        aria-describedby={several ? severalId : undefined}
        readOnly={readOnly || several}
        value={typed ?? shown}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={() => {
          setTyped(undefined)
          if (typed !== undefined && typed.trim() !== shown) onSet(typed)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
        }}
      />
      {several && <span id={severalId}>{`剪辑中有 ${clips} 个片段，请在剪辑中调整`}</span>}
    </>
  )
}

export function BoardWorkspace({
  store,
  doc,
  film,
  plan,
  refOf,
  choices,
  validChoiceIds,
  mayEdit,
  applying,
  layout,
  hideStills,
  hideNotes,
  filter,
  detailShotId,
  detailOpen,
  firstShotId,
  rulerOpen,
  entry,
  entryText,
  linked,
  lengthOf,
  onChangeLayout,
  onToggleHideStills,
  onToggleHideNotes,
  onChangeFilter,
  onSelectDetail,
  onDetail,
  onToggleRuler,
  onEntry,
  onChangeEntry,
  onSubmitEntry,
  onAddShot,
  onUpdateShot,
  onSetLength,
  onMoveShot,
  onReorderShot,
  onSplitShot,
  onMergeShot,
  onRemoveShot,
  onUse,
  onApply,
  onLocateCanvas,
  onLocateAllCanvas,
  onLocateScript,
  onBackToScript,
}: {
  store: Store
  doc: ProjectDocument
  plan: StoryDraft
  film: OpenFilm
  /** What a shot's picture is made with, and what that lacks. */
  refOf(shot: StoryShot): ShotRefStatus
  choices: readonly { id: string; name: string }[]
  validChoiceIds: ReadonlySet<string>
  mayEdit: boolean
  applying: boolean
  layout: BoardLayout
  hideStills: boolean
  hideNotes: boolean
  filter: BoardFilter
  /** What stands before the page's one bright button. */
  /** The shot selected. */
  detailShotId: string | null
  /** Whether the panel at the right shows it. */
  detailOpen: boolean
  /** The empty shot the board was begun with: its words take the keys as it comes. */
  firstShotId?: string | undefined
  rulerOpen: boolean
  entry: 'table' | 'lines' | null
  entryText: string
  linked(shotId: string): string | undefined
  lengthOf(shot: StoryShot): ShotLength & ShotRuns
  onChangeLayout(layout: BoardLayout): void
  onToggleHideStills(): void
  onToggleHideNotes(): void
  onChangeFilter(filter: BoardFilter): void
  onSelectDetail(shotId: string): void
  onDetail(open: boolean): void
  onToggleRuler(): void
  onEntry(next: 'table' | 'lines' | null): void
  onChangeEntry(value: string): void
  onSubmitEntry(): void
  onAddShot(afterIndex?: number): void
  onUpdateShot(id: string, patch: Partial<StoryShot>): void
  /** `text` as typed; none has the shot be as long as its words again. */
  onSetLength(id: string, text: string): void
  onMoveShot(index: number, direction: -1 | 1): void
  onReorderShot(from: number, to: number): void
  onSplitShot(id: string, at: number): void
  onMergeShot(id: string): void
  onRemoveShot(shot: StoryShot, index: number): void
  onUse(shotId: string, version: Version): void
  onApply(): void
  onLocateCanvas(nodeId: string): void
  onLocateAllCanvas(): void
  onLocateScript(shotId: string): void
  onBackToScript(): void
}) {
  const importId = useId()
  const appending = entry === 'lines'
  const entryLabel = appending ? '拆分分镜' : '粘贴分镜表'
  const sizesId = useId()
  const movesId = useId()
  const unreadId = useId()
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  const [menuShotId, setMenuShotId] = useState<string | null>(null)
  const [caretByShot, setCaretByShot] = useState<Record<string, number>>({})
  const [draggedShotId, setDraggedShotId] = useState<string | null>(null)
  const [dropShotId, setDropShotId] = useState<string | null>(null)
  const selectedRef = useRef<HTMLElement>(null)
  const duration = useRef<HTMLInputElement>(null)
  const requestedTime = useRef<string | null>(null)
  const focusTime = () => {
    const field = duration.current
    field?.focus()
    if (field && !field.readOnly) field.select()
  }
  useLayoutEffect(() => {
    if (detailOpen && detailShotId && requestedTime.current === detailShotId) focusTime()
    requestedTime.current = null
  }, [detailOpen, detailShotId])
  useEffect(() => {
    if (!appending) selectedRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [detailShotId, appending])
  const closeViewMenu = useCallback(() => setViewMenuOpen(false), [])
  const closeShotMenu = useCallback(() => setMenuShotId(null), [])

  /** Without a shot the head has nothing to show, choose or put on the canvas, and the page's one bright button adds one. */
  const any = plan.shots.length > 0
  const editable = mayEdit && !applying
  const canReorder = editable && filter === 'all'
  const linkedCount = plan.shots.filter((shot) => Boolean(linked(shot.id))).length
  const unlinkedCount = plan.shots.length - linkedCount
  /** The settings of `shots` that have no picture, each once, with the ways to give it one. */
  const pictureless = (shots: readonly StoryShot[], named = true) =>
    mayEdit &&
    [...new Map(shots.flatMap((shot) => refOf(shot).missing).map((entity) => [entity.id, entity])).values()].map((entity) => (
      <div key={entity.id} className="board-lacking">
        {named && <b>{entity.name}</b>}
        {named && <Status tone="warn">缺图</Status>}
        {lacksPicture(entity) ? (
          <SettingPicture writes store={store} film={film} entity={entity} give={(source) => void givePicture(store, entity, source)} />
        ) : (
          <button type="button" className="story-btn xs" onClick={() => void changeFilm(store, (now) => withCurrent(now, entity.id))}>
            更新版本
          </button>
        )}
      </div>
    ))
  /** The settings `shots` have an older version of, each once, with the way on: for shot `only`, or for all the episode's. */
  const outdated = (shots: readonly StoryShot[], only?: string) =>
    mayEdit &&
    [...new Map(shots.flatMap((shot) => refOf(shot).older).map((entity) => [entity.id, entity])).values()].map((entity) => (
      <div key={entity.id} className="board-lacking">
        <b>{entity.name}</b>
        <Status tone="warn">旧版</Status>
        <button
          type="button"
          className="story-btn xs"
          aria-label={`更新「${entity.name}」`}
          onClick={() =>
            void changeFilm(store, (now) =>
              withLatest(now, entity.id, only === undefined ? { episodes: [film.activeEpisode] } : { shot: only }),
            )
          }
        >
          {only === undefined ? '全部更新' : '更新版本'}
        </button>
        {only === undefined && (
          <OlderElsewhere film={film} entity={entity} change={(next) => changeFilm(store, next)} className="story-btn xs" />
        )}
      </div>
    ))
  const missingCount = plan.shots.filter((shot) => refOf(shot).needsAttention).length
  const total = lengthText(plan.shots.reduce((sum, shot) => sum + lengthOf(shot).seconds, 0))

  const passes = (shot: StoryShot, by: BoardFilter) => {
    if (by === 'missing') return refOf(shot).needsAttention
    if (by === 'linked') return Boolean(linked(shot.id))
    return true
  }
  const filtered = filter === 'all' ? plan.shots : plan.shots.filter((shot) => passes(shot, filter))

  const detailIndex = detailShotId ? plan.shots.findIndex((shot) => shot.id === detailShotId) : -1
  const detailShot = detailIndex >= 0 ? (plan.shots[detailIndex] ?? null) : null
  /** Only as the filter is changed: a shot that no longer passes by what is set in its panel stays there. */
  const changeFilter = (next: BoardFilter) => {
    onChangeFilter(next)
    if (!detailShot || passes(detailShot, next)) return
    const first = plan.shots.find((shot) => passes(shot, next))
    if (first) onSelectDetail(first.id)
    else onDetail(false)
  }
  const viewDirty = hideStills || hideNotes || filter !== 'all'
  const gridCells = filtered.length + (mayEdit ? 1 : 0)
  const gridBalance = gridCells <= 6 ? 'cells-few' : gridCells <= 8 ? 'cells-mid' : ''

  const renderThumb = (shot: StoryShot, index: number) => {
    const linkedId = linked(shot.id)
    const media = resolveShotMedia(doc, shot, linkedId)
    const refStatus = refOf(shot)
    const num = shotDisplayNumber(shot, index)
    return (
      <div className="board-still-col">
        <button
          type="button"
          className={`still-box${media.kind === 'ref' ? ' ref' : ''}${media.url ? '' : refStatus.needsAttention ? ' missing' : ''}`}
          aria-label={linkedId ? `定位镜头 ${num} 到画布` : `查看镜头 ${num} 详情`}
          onClick={() => (linkedId ? onLocateCanvas(media.nodeId ?? linkedId) : showDetail(shot.id))}
        >
          {media.url ? (
            <ShotThumbImage key={media.url} src={media.url} alt={`镜头 ${num}`} fallback="暂无画面" />
          ) : media.kind === 'linked-pending' ? (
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
      </div>
    )
  }

  const renderShotNotes = (shot: StoryShot) => {
    const linkedId = linked(shot.id)
    const media = resolveShotMedia(doc, shot, linkedId)
    const refStatus = refOf(shot)
    // Show the missing/stale reference hint once per shot: in the empty thumbnail when visible, or as an independent
    // button below the prose when stills are hidden or the thumbnail is occupied by an image/pending canvas card.
    const thumbShowsGap = !hideStills && !media.url && media.kind !== 'linked-pending' && refStatus.needsAttention
    const showInlineGap = refStatus.needsAttention && !thumbShowsGap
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
              <span>定位到画布</span>
            </button>
          )}
        </div>
      </div>
    )
  }

  const renderShotMenu = (shot: StoryShot, index: number) => {
    const isMenuOpen = menuShotId === shot.id
    const linkedId = linked(shot.id)
    const num = shotDisplayNumber(shot, index)
    const caret = caretByShot[shot.id] ?? -1
    const next = plan.shots[index + 1]
    const merge = next ? canMergeShots(shot, next) : { ok: false as const, reason: '没有下一镜可合并' }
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
            <Item
              onClick={() => {
                closeShotMenu()
                showDetail(shot.id)
              }}
            >
              编辑详情
            </Item>
            {linkedId && (
              <Item
                onClick={() => {
                  closeShotMenu()
                  onLocateCanvas(linkedId)
                }}
              >
                定位到画布
              </Item>
            )}
            {(shot.source.trim() || shot.anchor) && (
              <Item
                onClick={() => {
                  closeShotMenu()
                  onLocateScript(shot.id)
                }}
              >
                定位原文
              </Item>
            )}
            {mayEdit && (
              <>
                <Item
                  disabled={!editable || !shot.action.trim() || !(caret > 0 && caret < shot.action.length)}
                  onClick={() => {
                    closeShotMenu()
                    onSplitShot(shot.id, caretByShot[shot.id] ?? -1)
                  }}
                >
                  按光标拆分
                </Item>
                <Item
                  disabled={!editable || !merge.ok}
                  tip={merge.ok ? undefined : merge.reason}
                  onClick={() => {
                    closeShotMenu()
                    onMergeShot(shot.id)
                  }}
                >
                  合并下一镜
                </Item>
                <Item
                  onClick={() => {
                    closeShotMenu()
                    onAddShot(index)
                  }}
                >
                  在下方插入镜头
                </Item>
                <hr />
                <Item
                  onClick={() => {
                    closeShotMenu()
                    onRemoveShot(shot, index)
                  }}
                >
                  删除镜头
                </Item>
              </>
            )}
          </Flyout>
        )}
      </div>
    )
  }

  const updateCaret = (shot: StoryShot, element: HTMLTextAreaElement) => {
    setCaretByShot((current) => (current[shot.id] === element.selectionStart ? current : { ...current, [shot.id]: element.selectionStart }))
  }

  const renderEditingActions = (shot: StoryShot, index: number) => {
    if (!mayEdit) return null
    const at = caretByShot[shot.id] ?? -1
    const next = plan.shots[index + 1]
    const merge = next ? canMergeShots(shot, next) : { ok: false as const, reason: '没有下一镜可合并' }
    return (
      <div className="shot-edit-actions" aria-label={`镜头 ${shotDisplayNumber(shot, index)} 编辑操作`}>
        <button
          type="button"
          className="story-btn xs quiet"
          disabled={!editable || !shot.action.trim() || at <= 0 || at >= shot.action.length}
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
    )
  }

  const showDetail = (shotId: string) => {
    onSelectDetail(shotId)
    onDetail(true)
  }

  const renderDetailButton = (shot: StoryShot) => (
    <PanelButton
      className="story-btn xs quiet"
      side="right"
      open={detailOpen && shot.id === detailShot?.id}
      set={(open) => (open ? showDetail(shot.id) : onDetail(false))}
    >
      详情
    </PanelButton>
  )

  const shotProps = (shot: StoryShot, index: number) => ({
    ref: shot.id === detailShotId ? selectedRef : undefined,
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
      const from = plan.shots.findIndex((item) => item.id === id)
      if (from < 0 || from === index) {
        setDropShotId(null)
        setDraggedShotId(null)
        return
      }
      const box = event.currentTarget.getBoundingClientRect()
      const after = layout === 'strip' ? event.clientX > box.left + box.width / 2 : event.clientY > box.top + box.height / 2
      let to = index + (after ? 1 : 0)
      if (from < to) to -= 1
      onReorderShot(from, Math.max(0, Math.min(plan.shots.length - 1, to)))
      setDropShotId(null)
      setDraggedShotId(null)
    },
    onDragEnd: () => {
      setDropShotId(null)
      setDraggedShotId(null)
    },
  })

  const renderReadRow = (shot: StoryShot, index: number) => {
    const num = shotDisplayNumber(shot, index)
    const selected = detailShot?.id === shot.id
    const { seconds, clips } = lengthOf(shot)
    const label = `${editable && clips <= 1 ? '编辑' : '查看'}镜头 ${num} 时长`
    return (
      <article
        key={shot.id}
        className={`story-shot board-row${hideStills ? ' no-still' : ''}${selected ? ' selected' : ''}${draggedShotId === shot.id ? ' dragging' : ''}${dropShotId === shot.id ? ' drop-target' : ''}`}
        {...shotProps(shot, index)}
      >
        <AgentMark store={store} place={filmPiece(shot.id)} />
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
                  disabled={!canReorder || index === plan.shots.length - 1}
                  onClick={() => onMoveShot(index, 1)}
                >
                  ↓
                </button>
              </div>
            )}
          </div>
          {!hideStills && renderThumb(shot, index)}
          <div className="board-words">
            <textarea
              className="shot-text-input"
              aria-label="画面"
              autoFocus={shot.id === firstShotId && !shot.action}
              rows={2}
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
            {renderEditingActions(shot, index)}
            {renderShotNotes(shot)}
          </div>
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
                if (selected && detailOpen) return focusTime()
                requestedTime.current = shot.id
                showDetail(shot.id)
              }}
            >
              <icon.Clock />
              {lengthText(seconds)}
            </button>
            {renderDetailButton(shot)}
            {renderShotMenu(shot, index)}
          </div>
        </div>
      </article>
    )
  }

  const renderGridCard = (shot: StoryShot, index: number) => {
    const num = shotDisplayNumber(shot, index)
    const selected = detailShot?.id === shot.id
    return (
      <article
        key={shot.id}
        className={`story-shot board-grid-card${hideStills ? ' no-still' : ''}${selected ? ' expanded' : ''}${draggedShotId === shot.id ? ' dragging' : ''}${dropShotId === shot.id ? ' drop-target' : ''}`}
        {...shotProps(shot, index)}
      >
        <AgentMark store={store} place={filmPiece(shot.id)} />
        <header>
          <span className="board-num mono">{num}</span>
          <div className="story-inline-row">
            <span className="sec-quiet mono">{lengthText(lengthOf(shot).seconds)}</span>
            {renderDetailButton(shot)}
            {renderShotMenu(shot, index)}
          </div>
        </header>
        {!hideStills && renderThumb(shot, index)}
        <textarea
          className="shot-text-input"
          aria-label="画面"
          rows={3}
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
        {renderEditingActions(shot, index)}
        {renderShotNotes(shot)}
      </article>
    )
  }

  const renderStripCard = (shot: StoryShot, index: number) => {
    const num = shotDisplayNumber(shot, index)
    const selected = detailShot?.id === shot.id
    const linkedId = linked(shot.id)
    return (
      <article
        key={shot.id}
        className={`story-shot board-strip-card${hideStills ? ' no-still' : ''}${selected ? ' expanded' : ''}${draggedShotId === shot.id ? ' dragging' : ''}${dropShotId === shot.id ? ' drop-target' : ''}`}
        {...shotProps(shot, index)}
      >
        <AgentMark store={store} place={filmPiece(shot.id)} />
        <header>
          <span className="board-num mono">{num}</span>
          <div className="story-inline-row">
            <span className="sec-quiet mono">{lengthText(lengthOf(shot).seconds)}</span>
            {renderDetailButton(shot)}
          </div>
        </header>
        {!hideStills && renderThumb(shot, index)}
        <textarea
          className="shot-text-input"
          aria-label="画面"
          rows={3}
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
        {renderEditingActions(shot, index)}
        {renderShotNotes(shot)}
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
                disabled={!canReorder || index === plan.shots.length - 1}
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
          {renderShotMenu(shot, index)}
        </footer>
      </article>
    )
  }

  const closeDetail = () => onDetail(false)
  const renderDetailPanel = () => {
    if (!detailShot)
      return (
        <SidePanel label="镜头详情" name="镜头详情" close={closeDetail}>
          <span className="detail-muted">未选择镜头</span>
        </SidePanel>
      )
    const num = shotDisplayNumber(detailShot, detailIndex)
    const linkedId = linked(detailShot.id)
    const versions = shotVersions(doc, detailShot.id)
    const length = lengthOf(detailShot)
    const selectedRefs = new Set(detailShot.imageIds)
    const refStatus = refOf(detailShot)

    return (
      <SidePanel
        label="镜头详情"
        name={`镜头 ${num}`}
        icon={<ShotSteps board shots={filtered} index={filtered.indexOf(detailShot)} onStep={(shot) => onSelectDetail(shot.id)} />}
        close={closeDetail}
      >
        <div className="detail-grid-2">
          <h3 className="detail-group">拍摄参数</h3>
          <label className="detail-field">
            <span>镜号</span>
            <input
              aria-label="镜号"
              placeholder="默认按顺序"
              readOnly={!mayEdit}
              value={detailShot.number}
              onChange={(event) => onUpdateShot(detailShot.id, { number: event.target.value })}
            />
          </label>
          <label className="detail-field">
            <span>时长</span>
            {length.inCut ? (
              <CutLength
                key={detailShot.id}
                inputRef={duration}
                runs={length}
                readOnly={!mayEdit}
                onSet={(text) => onSetLength(detailShot.id, text)}
              />
            ) : (
              <input
                ref={duration}
                aria-label="时长"
                aria-invalid={length.unread || undefined}
                aria-describedby={length.unread ? unreadId : undefined}
                placeholder={lengthText(length.seconds)}
                readOnly={!mayEdit}
                value={length.held || length.unread ? detailShot.duration : ''}
                onChange={(event) => onSetLength(detailShot.id, event.target.value)}
              />
            )}
            {length.unread && !length.inCut && <span id={unreadId}>{`无法识别，按 ${lengthText(length.seconds)} 计算`}</span>}
          </label>
          <label className="detail-field">
            <span>景别</span>
            <input
              aria-label="景别"
              placeholder="选填"
              readOnly={!mayEdit}
              list={sizesId}
              value={detailShot.size ?? ''}
              onChange={(event) => onUpdateShot(detailShot.id, { size: event.target.value })}
            />
            <datalist id={sizesId}>
              {SHOT_SIZES.map((option) => (
                <option key={option} value={option} />
              ))}
            </datalist>
          </label>
          <label className="detail-field">
            <span>运镜</span>
            <input
              aria-label="运镜"
              placeholder="选填"
              readOnly={!mayEdit}
              list={movesId}
              value={detailShot.camera ?? ''}
              onChange={(event) => onUpdateShot(detailShot.id, { camera: event.target.value })}
            />
            <datalist id={movesId}>
              {CAM_MOVES.map((option) => (
                <option key={option} value={option} />
              ))}
            </datalist>
          </label>
          <h3 className="detail-group">画面与声音</h3>
          <label className="detail-field">
            <span>角色</span>
            <input
              aria-label="角色"
              placeholder="选填"
              readOnly={!mayEdit}
              value={detailShot.people}
              onChange={(event) => onUpdateShot(detailShot.id, { people: event.target.value })}
            />
          </label>
          <label className="detail-field">
            <span>场景</span>
            <input
              aria-label="场景"
              placeholder="选填"
              readOnly={!mayEdit}
              value={detailShot.scene}
              onChange={(event) => onUpdateShot(detailShot.id, { scene: event.target.value })}
            />
          </label>
          <label className="detail-field full">
            <span>声音</span>
            <input
              aria-label="声音"
              placeholder="对白、旁白或环境音"
              readOnly={!mayEdit}
              value={detailShot.sound}
              onChange={(event) => onUpdateShot(detailShot.id, { sound: event.target.value })}
            />
          </label>
          <h3 className="detail-group">参考素材</h3>
          <label className="detail-field full">
            <span>参考说明</span>
            <input
              aria-label="参考说明"
              placeholder="选填"
              readOnly={!mayEdit}
              value={detailShot.references}
              onChange={(event) => onUpdateShot(detailShot.id, { references: event.target.value })}
            />
          </label>
        </div>

        <section className="detail-section" aria-label="参考图">
          <div className="detail-sec-head">
            <span>参考图</span>
            {refStatus.staleIds.length > 0 ? (
              <div className="story-inline-row">
                <Status tone="warn">参考图已失效</Status>
                {editable && (
                  <button
                    type="button"
                    className="story-btn xs warn"
                    onClick={() => onUpdateShot(detailShot.id, { imageIds: detailShot.imageIds.filter((id) => validChoiceIds.has(id)) })}
                  >
                    移除失效参考图
                  </button>
                )}
              </div>
            ) : refStatus.needsAttention ? (
              <Status tone="warn">{refStatus.label}</Status>
            ) : refStatus.validCount > 0 ? (
              <Chip>已关联 {refStatus.validCount} 张</Chip>
            ) : (
              !refStatus.withNames.length && !refStatus.unsupported && <span className="detail-muted">无参考图</span>
            )}
            {refStatus.withNames.length > 0 && <Chip>参考：{refStatus.withNames.join('、')}</Chip>}
            {refStatus.unsupported && <Status tone="warn">不支持参考图</Status>}
          </div>
          {pictureless([detailShot], refStatus.missing.length > 1)}
          {outdated([detailShot], detailShot.id)}
          {editable && choices.length > 0 && (
            <select
              aria-label="选择参考图"
              value=""
              onChange={(event) => {
                const id = event.target.value
                if (id && !selectedRefs.has(id)) onUpdateShot(detailShot.id, { imageIds: [...detailShot.imageIds, id] })
              }}
            >
              <option value="">选择参考图</option>
              {choices
                .filter((choice) => !selectedRefs.has(choice.id))
                .map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.name}
                  </option>
                ))}
            </select>
          )}
          {detailShot.imageIds.length > 0 && (
            <div className="detail-ref-list">
              {detailShot.imageIds.map((id) => {
                const choice = choices.find((item) => item.id === id)
                return (
                  <span key={id} className="detail-ref-chip">
                    <span>{choice?.name ?? '图片已移除'}</span>
                    {mayEdit && (
                      <button
                        type="button"
                        aria-label={`移除参考图 ${choice?.name ?? id}`}
                        onClick={() => onUpdateShot(detailShot.id, { imageIds: detailShot.imageIds.filter((item) => item !== id) })}
                      >
                        ×
                      </button>
                    )}
                  </span>
                )
              })}
            </div>
          )}
        </section>

        {linkedId && (
          <section className="detail-section" aria-label="版本">
            <div className="detail-sec-head">
              <span>版本</span>
              <button
                type="button"
                className="story-btn xs quiet"
                onClick={() => onLocateCanvas(versions.find((version) => version.inUse)?.card ?? linkedId)}
              >
                定位到画布
              </button>
            </div>
            {versions.length > 0 ? (
              <div className="detail-versions">
                {versions.map((version, i) => {
                  const still = stillUrl(version.source)
                  return (
                    <button
                      key={version.card + version.result.asset}
                      type="button"
                      aria-label={`版本 ${i + 1}`}
                      aria-pressed={version.inUse}
                      disabled={!editable}
                      onClick={() => onUse(detailShot.id, version)}
                    >
                      {still ? <ShotThumbImage src={still} alt="" fallback="暂无画面" /> : <icon.Film />}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="detail-linked-card">
                <ShotState store={store} shot={detailShot.id} className="story-thumb-empty" rest="暂无画面" />
              </div>
            )}
          </section>
        )}

        {detailShot.source.trim() && (
          <section className="detail-section" aria-label="原文来源">
            <div className="detail-sec-head">
              <span>原文来源</span>
              <button type="button" className="story-btn xs quiet" onClick={() => onLocateScript(detailShot.id)}>
                定位原文
              </button>
            </div>
            <p className="detail-source-text">{detailShot.source}</p>
          </section>
        )}

        {mayEdit && (
          <div className="detail-danger-foot">
            <button type="button" className="story-btn sm danger" onClick={() => onRemoveShot(detailShot, detailIndex)}>
              <icon.Trash />
              <span>删除镜头</span>
            </button>
          </div>
        )}
      </SidePanel>
    )
  }

  return (
    <main className="story-main board-page" aria-label="分镜">
      <div className="board-main">
        <section className="board-shell">
          <header className="board-top">
            <div className="board-heading">
              <h2>{plan.title.trim() ? `${plan.title.trim()} · 分镜` : '分镜'}</h2>
              <div className="board-summary">
                <Chip>{plan.shots.length} 镜</Chip>
                {plan.shots.length > 0 && <Chip>{total}</Chip>}
                {missingCount > 0 && (
                  <button type="button" className="board-warn-link" onClick={() => changeFilter(filter === 'missing' ? 'all' : 'missing')}>
                    <icon.Alert />
                    <span>缺参考 {missingCount}</span>
                  </button>
                )}
                {filter !== 'all' && (
                  <button type="button" className="story-btn xs quiet" onClick={() => changeFilter('all')}>
                    {filter === 'missing' ? '筛选：缺参考' : '筛选：已上画布'} ×
                  </button>
                )}
              </div>
            </div>

            <div className="board-actions">
              <div className="board-view-wrap" hidden={!any}>
                <button
                  type="button"
                  className={viewDirty ? 'story-btn sm warn' : 'story-btn sm'}
                  aria-expanded={viewMenuOpen}
                  onClick={(event) => {
                    event.stopPropagation()
                    setViewMenuOpen((open) => !open)
                  }}
                >
                  {layout === 'grid' ? <icon.Grid /> : layout === 'strip' ? <icon.Compare /> : <icon.Queue />}
                  <span>{LAYOUT_LABEL[layout]}</span>
                  <icon.ChevronDown />
                </button>
                {viewMenuOpen && (
                  <Flyout close={closeViewMenu}>
                    <div className="board-view-pop">
                      <div className="vp-section">
                        <span className="vp-label">排布</span>
                        <div className="vp-seg" role="group" aria-label="分镜排布">
                          {(
                            [
                              ['read', '列表'],
                              ['grid', '网格'],
                              ['strip', '横排'],
                            ] as const
                          ).map(([value, label]) => (
                            <button
                              key={value}
                              type="button"
                              className={layout === value ? 'active' : ''}
                              aria-pressed={layout === value}
                              onClick={() => {
                                onChangeLayout(value)
                                closeViewMenu()
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="vp-section">
                        <span className="vp-label">显示内容</span>
                        <label className="vp-check">
                          <span>隐藏画面</span>
                          <input type="checkbox" aria-label="隐藏画面" checked={hideStills} onChange={onToggleHideStills} />
                        </label>
                        <label className="vp-check">
                          <span>隐藏标注</span>
                          <input type="checkbox" aria-label="隐藏标注" checked={hideNotes} onChange={onToggleHideNotes} />
                        </label>
                      </div>

                      <div className="vp-section">
                        <span className="vp-label">筛选镜头</span>
                        <div className="vp-filters">
                          {(
                            [
                              ['all', '全部'],
                              ['missing', '缺参考'],
                              ['linked', '已上画布'],
                            ] as const
                          ).map(([value, label]) => (
                            <button
                              key={value}
                              type="button"
                              className={filter === value ? 'story-btn xs primary' : 'story-btn xs'}
                              aria-pressed={filter === value}
                              onClick={() => {
                                changeFilter(value)
                                closeViewMenu()
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </Flyout>
                )}
              </div>

              {mayEdit && (
                <PanelButton className="story-btn sm" open={entry !== null} set={(open) => onEntry(open ? 'table' : null)}>
                  <icon.Import />
                  <span>导入分镜</span>
                </PanelButton>
              )}

              {mayEdit && (
                <button type="button" className="story-btn sm" onClick={() => onAddShot()}>
                  <icon.Plus />
                  <span>添加镜头</span>
                </button>
              )}

              {!any ? null : unlinkedCount === 0 ? (
                <button type="button" className="story-btn sm primary" onClick={onLocateAllCanvas}>
                  定位到画布
                </button>
              ) : (
                <button type="button" className="story-btn sm primary" disabled={!mayEdit || applying} onClick={onApply}>
                  {applying ? '添加中…' : linkedCount > 0 ? `添加其余 ${unlinkedCount} 镜` : '添加到画布'}
                </button>
              )}

              {any && (
                <PanelButton
                  className="icon-button"
                  side="right"
                  open={detailOpen}
                  set={onDetail}
                  aria-label="镜头详情"
                  data-tip="镜头详情"
                >
                  <icon.SidePanel />
                </PanelButton>
              )}
            </div>
          </header>

          {filter === 'missing' && (
            <>
              {mayEdit && <ScriptPeople store={store} film={film} />}
              {pictureless(plan.shots)}
              {outdated(plan.shots)}
            </>
          )}

          {entry && mayEdit && (
            <section className="story-import-panel" aria-label={entryLabel} tabIndex={-1} onKeyDown={closesOnEscape(() => onEntry(null))}>
              <div className="story-import-head">
                <label htmlFor={importId}>{entryLabel}</label>
                <span className="story-import-help">{appending ? '每行追加一个镜头' : '支持 Markdown 表格或从表格软件复制的内容'}</span>
                <button type="button" className="story-btn sm quiet" onClick={() => onEntry(appending ? 'table' : 'lines')}>
                  {appending ? '粘贴分镜表' : '拆分分镜'}
                </button>
              </div>
              <textarea
                key={entry}
                id={importId}
                aria-label={entryLabel}
                autoFocus
                value={entryText}
                placeholder={appending ? '输入或粘贴画面描述' : '支持 Markdown 表格或从表格软件复制的内容'}
                onChange={(event) => onChangeEntry(event.target.value)}
              />
              <div className="story-import-actions">
                {!appending && <ImportSummary text={entryText} />}
                <button type="button" className="story-btn sm" onClick={() => onEntry(null)}>
                  取消
                </button>
                <button type="button" className="story-btn sm primary" disabled={!entryText.trim()} onClick={onSubmitEntry}>
                  {appending ? '追加到分镜' : '确认导入'}
                </button>
              </div>
            </section>
          )}

          {!any ? (
            <Card className="ui-empty">
              <h3>还没有镜头</h3>
              <p>手动添加镜头，或在剧本页选中文字添加</p>
              <div className="ui-empty-ways">
                {mayEdit && (
                  <button type="button" className="pill primary" onClick={() => onAddShot()}>
                    添加镜头
                  </button>
                )}
                <button type="button" className="pill" onClick={onBackToScript}>
                  回到剧本
                </button>
              </div>
            </Card>
          ) : filtered.length === 0 ? (
            <Card className="ui-empty">
              <h3>没有符合筛选条件的镜头</h3>
              <div className="ui-empty-ways">
                <button type="button" className="pill" onClick={() => changeFilter('all')}>
                  显示全部镜头
                </button>
              </div>
            </Card>
          ) : layout === 'read' ? (
            <div className={`board-reading${hideStills ? ' narrow' : ''}`} aria-label="分镜列表">
              {filtered.map((shot) => renderReadRow(shot, plan.shots.indexOf(shot)))}
              {mayEdit && (
                <button type="button" className="story-btn sm quiet board-read-add" onClick={() => onAddShot()}>
                  <icon.Plus />
                  <span>添加镜头</span>
                </button>
              )}
            </div>
          ) : layout === 'grid' ? (
            <div className={`board-grid-view ${gridBalance}`} aria-label="分镜列表">
              {filtered.map((shot) => renderGridCard(shot, plan.shots.indexOf(shot)))}
              {mayEdit && (
                <button type="button" className="board-grid-add" onClick={() => onAddShot()}>
                  <icon.Plus />
                  <span>添加镜头</span>
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="board-strip-view" aria-label="分镜列表">
                {filtered.map((shot) => renderStripCard(shot, plan.shots.indexOf(shot)))}
                {mayEdit && (
                  <button type="button" className="board-grid-add strip-add" onClick={() => onAddShot()}>
                    <icon.Plus />
                    <span>添加镜头</span>
                  </button>
                )}
              </div>

              <section className="duration-ruler-dock" aria-label="镜头时长">
                <div className="ruler-dock-head">
                  <div className="story-inline-row">
                    <icon.Clock />
                    <strong>镜头时长</strong>
                    <span className="mono">{total}</span>
                  </div>
                  <button type="button" className="story-btn xs quiet" aria-expanded={rulerOpen} onClick={onToggleRuler}>
                    {rulerOpen ? '收起' : '展开'}
                  </button>
                </div>
                {rulerOpen && (
                  <div className="ruler-dock-body">
                    <div className="ruler-bar-track">
                      {plan.shots.map((shot, index) => {
                        const { seconds, clips } = lengthOf(shot)
                        const nudge = (by: number) => onSetLength(shot.id, lengthText(Math.max(0.5, seconds + by)))
                        return (
                          <div
                            key={shot.id}
                            className={`ruler-seg${refOf(shot).needsAttention ? ' missing' : ''}`}
                            style={{ flex: seconds }}
                          >
                            <div className="ruler-seg-top">
                              <span className="mono story-num">{shotDisplayNumber(shot, index)}</span>
                              <span className="mono">{lengthText(seconds)}</span>
                            </div>
                            {mayEdit && (
                              <div className="ruler-seg-ctrl">
                                <button
                                  type="button"
                                  className="story-btn xs"
                                  aria-label={`减少镜头 ${shotDisplayNumber(shot, index)} 时长`}
                                  disabled={clips > 1}
                                  onClick={() => nudge(-0.5)}
                                >
                                  −0.5
                                </button>
                                <button
                                  type="button"
                                  className="story-btn xs"
                                  aria-label={`增加镜头 ${shotDisplayNumber(shot, index)} 时长`}
                                  disabled={clips > 1}
                                  onClick={() => nudge(0.5)}
                                >
                                  +0.5
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </section>
      </div>

      {detailOpen && any && (
        <SidePart id="panel shot" label="镜头详情" at={detailShot?.id} close={closeDetail}>
          {renderDetailPanel}
        </SidePart>
      )}
    </main>
  )
}
