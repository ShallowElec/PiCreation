import { activeEpisode } from '@picreation/kernel/shared/film'
import type { StoryDraft } from '@picreation/kernel/shared/story'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { failed as tell } from '../actions'
import { addCard } from '../chrome/LibraryPanel'
import * as icon from '../icons'
import { goTo } from '../pages'
import { holds, useStore, type Store } from '../store'
import { saveAll } from '../unsaved'
import { Library } from './Library'
import { ShotPanel } from './ShotPanel'
import { StoryHistory } from './StoryHistory'
import { useFilm, type FilmEditor } from './project'
import './project.css'

/**
 * What stands in the way of `editor`'s edits and only the person can settle: edits someone else's crossed, and what is
 * stored but cannot be read here, which nothing then writes over. A save that failed is the header's to tell.
 */
export function SaveProblem({ editor }: { editor: FilmEditor }) {
  const [confirm, setConfirm] = useState(false)
  const [read, setRead] = useState('')
  if (!editor.error || editor.status === 'failed' || editor.error === read) return null
  return (
    <div className="film-save-issue" role="alert">
      {editor.error}
      {editor.status === 'conflict' ? (
        <>
          <button
            type="button"
            onClick={() => {
              const url = URL.createObjectURL(new Blob([JSON.stringify(editor.film)], { type: 'application/json' }))
              const a = document.createElement('a')
              a.href = url
              a.download = '影片草稿.json'
              a.click()
              URL.revokeObjectURL(url)
            }}
          >
            保存副本
          </button>
          <button type="button" onClick={() => (confirm ? editor.reload() : setConfirm(true))}>
            {confirm ? '确认放弃本地修改' : '加载项目版本'}
          </button>
        </>
      ) : (
        <icon.CancelButton small label="关闭提示" onClick={() => setRead(editor.error)} />
      )}
    </div>
  )
}

/** The button in the head of 剧本 or 分镜 that opens what goes with the page, and the drawer it opens. */
export function ProjectTools({
  store,
  story,
  shotId,
  onLocate,
}: {
  store: Store
  story: StoryDraft
  shotId?: string
  onLocate(start: number, end: number): void
}) {
  const editor = useFilm(store)
  const readonly = useStore(store, (s) => !holds(s, 'edit'))
  const mode = useStore(store, (s) => s.workspace)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const runs = useStore(store, (s) => s.runs)
  const doc = useStore(store, (s) => s.doc)
  const [panel, setPanel] = useState<'history' | 'shots' | 'references'>()
  const [focus, setFocus] = useState<string>()
  const count = activeEpisode(editor.film).suggestions?.length ?? 0
  const failed = [...runs.values()].filter((run) => run.state === 'failed' && doc.nodes[run.node]?.params['shotId']).length
  const close = () => setPanel(undefined)
  const open = async (next: typeof panel) => {
    if ((await saveAll()).length) return
    setFocus(shotId)
    setPanel(next === panel ? undefined : next)
  }
  return (
    <>
      {mode === 'script' ? (
        <button type="button" className="story-btn sm" onClick={() => void open('history')}>
          <icon.Clock />
          <span>版本与建议</span>
          {count > 0 && <b>{count}</b>}
        </button>
      ) : (
        <button type="button" className="story-btn sm" onClick={() => void open('shots')}>
          <icon.Film />
          <span>选片</span>
          {failed > 0 && <b>{failed} 失败</b>}
        </button>
      )}
      {editor.status === 'conflict' && !away && createPortal(<SaveProblem editor={editor} />, document.body)}
      {panel &&
        createPortal(
          <div
            className="production-drawer"
            hidden={away}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                close()
              }
            }}
          >
            <button type="button" className="film-dismiss" aria-label="关闭面板" onClick={close} />
            {panel === 'history' && (
              <div className="film-history-drawer">
                <StoryHistory
                  film={editor.film}
                  story={story}
                  readOnly={readonly}
                  onChange={editor.change}
                  onClose={close}
                  onLocate={(a, b) => {
                    close()
                    onLocate(a, b)
                  }}
                />
              </div>
            )}
            {panel === 'shots' && (
              <ShotPanel
                store={store}
                story={story}
                film={editor.film}
                {...(focus ? { shotId: focus } : {})}
                readOnly={readonly}
                onChange={editor.change}
                onClose={close}
                onCanvas={(card) => void goTo(store, { card })}
                onReferences={(id) => {
                  setFocus(id)
                  setPanel('references')
                }}
              />
            )}
            {panel === 'references' && (
              <Library
                store={store}
                film={editor.film}
                showSettings
                readOnly={readonly}
                {...(focus ? { shotId: focus } : {})}
                onChange={editor.change}
                onClose={close}
                onUse={(source) => {
                  close()
                  void addCard(store, source).catch(tell)
                }}
              />
            )}
          </div>,
          document.body,
        )}
    </>
  )
}
