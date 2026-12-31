/**
 * Storyboard workspace: three layouts (list default, balanced grid, horizontal strip with collapsible duration ruler),
 * merged view settings popover, direct prose editing without layout reflow, the selected shot's details at the right and real
 * canvas-linked thumbnails. Never requires shot numbers or optional fields.
 */
import type { ProjectDocument } from '@picreation/core'
import { activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Flyout } from '../chrome/Flyout'
import { PanelButton } from '../chrome/PanelButton'
import { SidePart } from '../chrome/Part'
import { ScriptPeople } from '../film/ScriptPeople'
import * as icon from '../icons'
import { useStore, type Store } from '../store'
import { Card, Chip } from '../ui/labels'
import { BoardDetail, type DetailActions } from './BoardDetail'
import { BoardFoot } from './BoardFoot'
import { BoardList, type BoardView, type ListActions } from './BoardList'
import { BoardReferences } from './BoardReferences'
import { boardRows, passes, type BoardSource } from './boardRows'
import type { Choosing } from './ShotGeneration'
import { ShotImport, ShotImportButton } from './ShotImport'
import type { MakeWays } from './ShotMake'
import { pickFor, useShotMakes } from './shotMakes'

export type BoardLayout = BoardView['layout']
export type BoardFilter = BoardSource['filter']

const LAYOUT_LABEL: Record<BoardLayout, string> = { read: '列表', grid: '网格', strip: '横排' }

interface Props extends BoardSource, BoardView, DetailActions, ListActions {
  store: Store
  doc: ProjectDocument
  film: OpenFilm
  choices: readonly { id: string; name: string }[]
  validChoiceIds: ReadonlySet<string>
  mayEdit: boolean
  applying: boolean
  rulerOpen: boolean
  entry: 'table' | 'lines' | null
  entryText: string
  onChangeLayout(layout: BoardLayout): void
  onToggleHideStills(): void
  onToggleHideNotes(): void
  onChangeFilter(filter: BoardFilter): void
  onToggleRuler(): void
  onEntry(next: 'table' | 'lines' | null): void
  onChangeEntry(value: string): void
  onSubmitEntry(): void
  onLocateAllCanvas(): void
  onBackToScript(): void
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
  onToggleRuler,
  onEntry,
  onChangeEntry,
  onSubmitEntry,
  onLocateAllCanvas,
  onBackToScript,
  ...actions
}: Props) {
  const { onSelectDetail, onDetail, onAddShot, onSetLength } = actions
  const appending = entry === 'lines'
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  const selectedRef = useRef<HTMLElement>(null)
  const edited = useStore(store, (s) => (s.agentEdit?.workspace === 'board' ? s.agentEdit : null))
  const duration = useRef<HTMLInputElement>(null)
  const requestedTime = useRef<string | null>(null)
  const requestedWords = useRef<string | null>(null)
  const focusWords = () => selectedRef.current?.querySelector<HTMLTextAreaElement>('.shot-text-input')?.focus()
  const focusTime = () => {
    const field = duration.current
    field?.focus()
    if (field && !field.readOnly) field.select()
  }
  useLayoutEffect(() => {
    if (detailOpen && detailShotId && requestedTime.current === detailShotId) focusTime()
    requestedTime.current = null
    if (detailShotId && requestedWords.current === detailShotId) focusWords()
    requestedWords.current = null
  }, [detailOpen, detailShotId])
  useEffect(() => {
    if (appending || store.state.agentEdit?.workspace === 'board') return
    selectedRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [store, detailShotId, appending])
  useEffect(() => {
    if (!edited || edited.piece !== detailShotId) return
    if (!selectedRef.current && filter !== 'all') onChangeFilter('all')
    else selectedRef.current?.scrollIntoView({ block: 'center', inline: 'center' })
  }, [edited, detailShotId, filter, onChangeFilter])
  const closeViewMenu = useCallback(() => setViewMenuOpen(false), [])
  const closeDetail = () => onDetail(false)
  const showDetail = (shotId: string, focus?: 'duration') => {
    if (focus === 'duration') {
      if (detailOpen && detailShotId === shotId) return focusTime()
      requestedTime.current = shotId
    }
    onSelectDetail(shotId)
    onDetail(true)
  }

  const access = { store, doc, mayEdit, editable: mayEdit && !applying }
  const board = boardRows({ plan, filter, detailShotId, linked, refOf, lengthOf })
  const { rows, visible, detail, linkedCount, missingCount, total } = board
  const episode = activeEpisode(film)
  const makes = useShotMakes(store, doc, episode)
  const [choosing, setChoosing] = useState<{ shot: string; what: Choosing } | null>(null)
  const ways: MakeWays = {
    choose: (shot, what) => {
      showDetail(shot)
      setChoosing({ shot, what })
    },
    details: (shot) => showDetail(shot),
    words: (shot) => {
      if (detailShotId === shot) return focusWords()
      requestedWords.current = shot
      onSelectDetail(shot)
    },
    swap: (shot, model) => pickFor(store, doc, episode, shot, { model }, !!store.state.boardPicks[episode.id]?.shots[shot]),
  }
  const any = rows.length > 0
  const viewDirty = hideStills || hideNotes || filter !== 'all'

  /** Only as the filter is changed: a shot that no longer passes by what is set in its panel stays there. */
  const changeFilter = (next: BoardFilter) => {
    onChangeFilter(next)
    if (!detail || passes(detail, next)) return
    const first = rows.find((row) => passes(row, next))
    if (first) onSelectDetail(first.shot.id)
    else closeDetail()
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

              {mayEdit && <ShotImportButton open={entry !== null} set={(open) => onEntry(open ? 'table' : null)} />}

              {mayEdit && (
                <button type="button" className="story-btn sm" onClick={() => onAddShot()}>
                  <icon.Plus />
                  <span>添加镜头</span>
                </button>
              )}

              {linkedCount > 0 && (
                <button type="button" className="story-btn sm" onClick={onLocateAllCanvas}>
                  在画布中查看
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

          {filter === 'missing' && mayEdit && (
            <>
              <ScriptPeople store={store} film={film} />
              <BoardReferences store={store} film={film} rows={rows} />
            </>
          )}

          {entry && mayEdit && (
            <ShotImport boardEntry={entry} text={entryText} onChange={onChangeEntry} onEntry={onEntry} onSubmit={onSubmitEntry} />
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
          ) : visible.length === 0 ? (
            <Card className="ui-empty">
              <h3>没有符合筛选条件的镜头</h3>
              <div className="ui-empty-ways">
                <button type="button" className="pill" onClick={() => changeFilter('all')}>
                  显示全部镜头
                </button>
              </div>
            </Card>
          ) : null}

          <BoardList
            access={access}
            episode={episode.id}
            makes={makes}
            ways={ways}
            choices={choices}
            board={board}
            view={{ layout, hideStills, hideNotes, detailOpen, firstShotId }}
            canReorder={access.editable && filter === 'all'}
            selectedRef={selectedRef}
            showDetail={showDetail}
            actions={actions}
          />

          {layout === 'strip' && visible.length > 0 && (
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
                    {rows.map(({ shot, num, length: { seconds, clips }, refStatus }) => {
                      const nudge = (by: number) => onSetLength(shot.id, lengthText(Math.max(0.5, seconds + by)))
                      return (
                        <div key={shot.id} className={`ruler-seg${refStatus.needsAttention ? ' missing' : ''}`} style={{ flex: seconds }}>
                          <div className="ruler-seg-top">
                            <span className="mono story-num">{num}</span>
                            <span className="mono">{lengthText(seconds)}</span>
                          </div>
                          {mayEdit && (
                            <div className="ruler-seg-ctrl">
                              <button
                                type="button"
                                className="story-btn xs"
                                aria-label={`减少镜头 ${num} 时长`}
                                disabled={clips > 1}
                                onClick={() => nudge(-0.5)}
                              >
                                −0.5
                              </button>
                              <button
                                type="button"
                                className="story-btn xs"
                                aria-label={`增加镜头 ${num} 时长`}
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
          )}
        </section>
        <BoardFoot store={store} episode={episode.id} makes={makes} ways={ways} primary={!entry || !entryText.trim()} />
      </div>

      {detailOpen && any && (
        <SidePart id="panel shot" label="镜头详情" at={detail?.shot.id} close={closeDetail}>
          <BoardDetail
            access={access}
            film={film}
            row={detail}
            steps={filter === 'all' ? plan.shots : visible.map(({ shot }) => shot)}
            duration={duration}
            choosing={choosing && choosing.shot === detail?.shot.id ? choosing.what : null}
            choose={(what) => setChoosing(what && detail ? { shot: detail.shot.id, what } : null)}
            choices={choices}
            validChoiceIds={validChoiceIds}
            actions={actions}
          />
        </SidePart>
      )}
    </main>
  )
}
