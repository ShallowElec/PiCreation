/** The wall and a single shot share the episode's selection, filters and generation choices. */
import type { ProjectDocument } from '@picreation/core'
import { activeCut, activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as KeyEvent } from 'react'
import { Flyout } from '../chrome/Flyout'
import { ScriptPeople } from '../film/ScriptPeople'
import * as icon from '../icons'
import { held } from '../modal'
import { moveInMenu } from '../popover'
import { useStore, type Store } from '../store'
import { Card } from '../ui/labels'
import { BoardFoot } from './BoardFoot'
import { BoardReferences } from './BoardReferences'
import { boardRows, passes, type BoardSource, type ShotActions } from './boardRows'
import { BoardShot, ShotDuration, type ShotPopup } from './BoardShot'
import { BoardStrip } from './BoardStrip'
import { BoardWall, ShotMenu } from './BoardWall'
import { ShotImport, ShotImportButton } from './ShotImport'
import type { MakeWays } from './ShotMake'
import { pickFor, useShotMakes } from './shotMakes'
import './board.css'

export type BoardFilter = BoardSource['filter']

interface Props extends BoardSource, ShotActions {
  store: Store
  doc: ProjectDocument
  film: OpenFilm
  choices: readonly { id: string; name: string }[]
  validChoiceIds: ReadonlySet<string>
  mayEdit: boolean
  applying: boolean
  hideStills: boolean
  hideNotes: boolean
  firstShotId: string | undefined
  entry: 'table' | 'lines' | null
  entryText: string
  onToggleHideStills(): void
  onToggleHideNotes(): void
  onChangeFilter(filter: BoardFilter): void
  onEntry(next: 'table' | 'lines' | null): void
  onChangeEntry(value: string): void
  onSubmitEntry(): void
  onLocateAllCanvas(): void
  onBackToScript(): void
}

const FILTERS = [
  ['all', '全部'],
  ['missing', '缺参考'],
  ['linked', '已上画布'],
] as const

type Focus = 'words' | 'duration' | 'shot' | 'cell'

export function BoardWorkspace(props: Props) {
  const { store, doc, film, plan, choices, validChoiceIds, mayEdit, applying, hideStills, hideNotes, filter, detailShotId, firstShotId } =
    props
  const { entry, entryText, onChangeFilter, onSelectDetail, onEntry, onChangeEntry, onSubmitEntry } = props
  const [single, setSingle] = useState(!!firstShotId)
  const [menu, setMenu] = useState(false)
  const [popup, setPopup] = useState<ShotPopup>(null)
  const [at, setAt] = useState(detailShotId)
  const lastSelection = useRef<string | null>(null)
  const selected = useRef<HTMLElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const words = useRef<HTMLTextAreaElement>(null)
  const duration = useRef<HTMLInputElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const menuBody = useRef<HTMLDivElement>(null)
  const requested = useRef<Focus | null>(firstShotId ? 'words' : null)
  const edited = useStore(store, (s) => (s.agentEdit?.workspace === 'board' ? s.agentEdit : null))
  const project = useStore(store, (s) => s.project.name)
  const board = boardRows(props)
  const { rows, visible, detail, linkedCount, missingCount, total } = board
  const current = single ? detail : undefined
  const filteredOut = !!detail && !passes(detail, filter)
  const episode = activeEpisode(film)
  const { width, height } = activeCut(episode)
  const makes = useShotMakes(store, doc, episode, current?.shot.id)
  const access = { store, doc, mayEdit, editable: mayEdit && !applying }
  const canReorder = access.editable && filter === 'all'
  const primary = !entry || !entryText.trim()
  const any = rows.length > 0
  // A change to the open shot may remove it from the filter. Keep it editable until the person leaves it.
  const steps =
    !current || filter === 'all' ? plan.shots : rows.filter((row) => row === current || passes(row, filter)).map(({ shot }) => shot)
  const position = current ? steps.indexOf(current.shot) : -1
  if (at !== detailShotId) {
    setAt(detailShotId)
    setMenu(false)
    setPopup(null)
  }
  if (single && !detail && !firstShotId) setSingle(false)

  const closeMenu = useCallback(() => {
    if (menuBody.current?.contains(document.activeElement)) more.current?.focus({ preventScroll: true })
    setMenu(false)
  }, [])
  useLayoutEffect(() => {
    if (menu) menuBody.current?.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true })
  }, [menu])
  useLayoutEffect(() => {
    if (!detailShotId) return
    const focus = requested.current
    requested.current = null
    if (focus === 'words') words.current?.focus()
    if (focus === 'duration') {
      duration.current?.focus()
      if (!duration.current?.readOnly) duration.current?.select()
    }
    if (focus === 'shot') selected.current?.focus({ preventScroll: true })
    if (focus === 'cell') button.current?.focus({ preventScroll: true })
  }, [detailShotId, single])
  // An explicit jump from another page should reveal its shot, even with a filter left on before leaving.
  useLayoutEffect(() => {
    if (lastSelection.current !== detailShotId && filteredOut) onChangeFilter('all')
    lastSelection.current = detailShotId
  }, [detailShotId, filteredOut, onChangeFilter])
  useEffect(() => {
    if (entry || edited) return
    selected.current?.scrollIntoView({ block: single ? 'start' : 'nearest', inline: 'nearest' })
  }, [detailShotId, single, entry, edited, filter])
  useEffect(() => {
    if (!edited || edited.piece !== detailShotId) return
    if (filteredOut) onChangeFilter('all')
    else selected.current?.scrollIntoView({ block: 'center', inline: 'center' })
  }, [edited, detailShotId, filteredOut, onChangeFilter])

  const select = (id: string) => {
    if (filter !== 'all' && !visible.some(({ shot }) => shot.id === id)) onChangeFilter('all')
    onSelectDetail(id)
  }
  const open = (id: string, focus: 'words' | 'duration' | 'shot' = 'shot', show: ShotPopup = null) => {
    if (current?.shot.id === id) {
      if (focus === 'words') words.current?.focus()
    } else requested.current = show ? null : focus
    setAt(id)
    setPopup(show)
    setSingle(true)
    select(id)
  }
  const back = () => {
    if (filteredOut) onChangeFilter('all')
    setPopup(null)
    requested.current = 'cell'
    setSingle(false)
  }
  const toggleOnWall = (toggle: () => void) => {
    if (current) {
      closeMenu()
      back()
    }
    toggle()
  }
  const actions: ShotActions = {
    ...props,
    onAddShot: (index) => {
      const id = props.onAddShot(index)
      if (id) open(id, 'words')
      return id
    },
  }
  const menuProps = { board, access, actions, open, canReorder }
  const ways: MakeWays = {
    choose: (id, what) => open(id, 'shot', what),
    details: (id) => open(id, 'shot', 'imageIds'),
    words: (id) => open(id, 'words'),
    swap: (id, model) => pickFor(store, doc, episode, id, { model }, !!store.state.boardPicks[episode.id]?.shots[id]),
  }
  const changeFilter = (next: BoardFilter) => {
    onChangeFilter(next)
    if (!detail || passes(detail, next)) return
    const first = rows.find((row) => passes(row, next))
    if (first) onSelectDetail(first.shot.id)
    else setSingle(false)
  }
  const keys = (event: KeyboardEvent | KeyEvent) => {
    if (!current || held() || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if ('nativeEvent' in event ? event.nativeEvent.isComposing : event.isComposing) return
    const target = event.target as HTMLElement
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (target.tagName === 'INPUT') target.blur()
      back()
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (['INPUT', 'TEXTAREA', 'SELECT', 'VIDEO'].includes(target.tagName) || target.isContentEditable) return
      const next = steps[position + (event.key === 'ArrowRight' ? 1 : -1)]
      event.preventDefault()
      if (next) open(next.id)
    }
  }
  // A click in the gutters or a control that has just closed can leave the keyboard on the page itself.
  useEffect(() => {
    if (!current) return
    const page = (event: KeyboardEvent) => {
      if (event.target === document.body && store.state.place.place === 'canvas' && !store.state.home) keys(event)
    }
    window.addEventListener('keydown', page)
    return () => window.removeEventListener('keydown', page)
  })

  return (
    <main
      className="story-main board-page"
      aria-label="分镜"
      style={{ '--film-ratio': `${width} / ${height}` } as CSSProperties}
      onKeyDown={keys}
    >
      <div className="board-main">
        <section className={`board-shell${current ? ' single' : ''}`}>
          <header className="board-top">
            <div className="board-heading">
              <h2>{current ? `镜头 ${current.num}` : plan.title.trim() || project}</h2>
              {current ? (
                <ShotDuration
                  key={current.shot.id}
                  row={current}
                  inputRef={duration}
                  editable={access.editable}
                  onSetLength={props.onSetLength}
                />
              ) : any ? (
                <span className="board-summary">
                  <span>{rows.length} 个镜头</span>
                  <span>{total}</span>
                </span>
              ) : null}
              {missingCount > 0 && (
                <button type="button" className="board-warn-link" onClick={() => changeFilter(filter === 'missing' ? 'all' : 'missing')}>
                  <icon.Alert />
                  <span>缺参考 {missingCount}</span>
                </button>
              )}
              {filter !== 'all' && (
                <button type="button" className="story-btn xs" onClick={() => changeFilter('all')}>
                  {filter === 'missing' ? '筛选：缺参考' : '筛选：已上画布'} <icon.Close size={12} />
                </button>
              )}
            </div>
            {any && (
              <div className="board-actions">
                <div className="board-modes" role="group" aria-label="分镜视图">
                  <button type="button" aria-pressed={!current} onClick={() => current && back()}>
                    总览
                  </button>
                  <button
                    type="button"
                    aria-pressed={!!current}
                    disabled={!current && !visible.length}
                    onClick={() => {
                      const row = detail && passes(detail, filter) ? detail : visible[0]
                      if (!current && row) open(row.shot.id)
                    }}
                  >
                    单镜
                  </button>
                </div>
                <div className="board-view-wrap">
                  <button
                    ref={more}
                    type="button"
                    className="icon-button"
                    aria-label="更多"
                    data-tip="更多"
                    aria-expanded={menu}
                    onClick={() => setMenu(!menu)}
                  >
                    <icon.More />
                  </button>
                  {menu && (
                    <Flyout close={closeMenu}>
                      <div
                        className="board-view-pop"
                        ref={menuBody}
                        onKeyDown={(event) => {
                          if (moveInMenu(event.currentTarget, event.key)) event.preventDefault()
                        }}
                      >
                        {current && (
                          <div role="menu" aria-label={`镜头 ${current.num} 更多操作`}>
                            <ShotMenu {...menuProps} row={current} close={closeMenu} caret={words.current?.selectionStart ?? -1} />
                          </div>
                        )}
                        {mayEdit && (
                          <ShotImportButton
                            open={!!entry}
                            set={(open) => {
                              closeMenu()
                              onEntry(open ? 'table' : null)
                            }}
                          />
                        )}
                        {!current && linkedCount > 0 && (
                          <button type="button" className="story-btn sm quiet" onClick={props.onLocateAllCanvas}>
                            在画布中查看
                          </button>
                        )}
                        <label className="vp-check">
                          隐藏画面
                          <input
                            type="checkbox"
                            aria-label="隐藏画面"
                            checked={hideStills}
                            onChange={() => toggleOnWall(props.onToggleHideStills)}
                          />
                        </label>
                        <label className="vp-check">
                          隐藏标注
                          <input
                            type="checkbox"
                            aria-label="隐藏标注"
                            checked={hideNotes}
                            onChange={() => toggleOnWall(props.onToggleHideNotes)}
                          />
                        </label>
                        <div className="vp-filters" role="group" aria-label="筛选镜头">
                          {FILTERS.map(([value, label]) => (
                            <button
                              key={value}
                              type="button"
                              className="story-btn xs"
                              aria-pressed={filter === value}
                              onClick={() => {
                                changeFilter(value)
                                closeMenu()
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </Flyout>
                  )}
                </div>
              </div>
            )}
          </header>
          {!current && filter === 'missing' && mayEdit && (
            <>
              <ScriptPeople store={store} film={film} />
              <BoardReferences store={store} film={film} rows={rows} />
            </>
          )}
          {entry && mayEdit && (
            <ShotImport boardEntry={entry} text={entryText} onChange={onChangeEntry} onEntry={onEntry} onSubmit={onSubmitEntry} />
          )}
          {current ? (
            <BoardShot
              key={current.shot.id}
              access={access}
              film={film}
              row={current}
              steps={steps}
              position={position}
              selected={selected}
              words={words}
              choices={choices}
              validChoiceIds={validChoiceIds}
              actions={actions}
              make={makes[0]}
              ways={ways}
              popup={popup}
              show={setPopup}
              primary={primary}
              onStep={(shot) => open(shot.id)}
            />
          ) : !any ? (
            <Card className="ui-empty">
              <h3>还没有镜头</h3>
              <div className="ui-empty-ways">
                <button type="button" className="pill" onClick={props.onBackToScript}>
                  {mayEdit ? '从剧本拆' : '回到剧本'}
                </button>
                {mayEdit && (
                  <>
                    <button type="button" className={primary ? 'pill primary' : 'pill'} onClick={() => actions.onAddShot()}>
                      添加镜头
                    </button>
                    <button type="button" className="pill" aria-expanded={!!entry} onClick={() => onEntry(entry ? null : 'table')}>
                      导入分镜
                    </button>
                  </>
                )}
              </div>
            </Card>
          ) : !visible.length ? (
            <Card className="ui-empty">
              <h3>没有符合筛选条件的镜头</h3>
              <div className="ui-empty-ways">
                <button type="button" className="pill" onClick={() => changeFilter('all')}>
                  显示全部镜头
                </button>
              </div>
            </Card>
          ) : (
            <BoardWall
              {...menuProps}
              episode={episode.id}
              makes={makes}
              ways={ways}
              choices={choices}
              hideStills={hideStills}
              hideNotes={hideNotes}
              selectedRef={selected}
              buttonRef={button}
              move={(id) => {
                requested.current = 'cell'
                select(id)
              }}
            />
          )}
        </section>
      </div>
      {current ? (
        <BoardStrip
          rows={rows}
          selected={current.shot.id}
          doc={doc}
          editable={access.editable}
          onSelect={select}
          onSetLength={(id, text) => props.onSetLength(id, text, 'strip')}
        />
      ) : (
        <BoardFoot store={store} episode={episode.id} makes={makes} rows={rows} ways={ways} primary={primary} />
      )}
    </main>
  )
}
