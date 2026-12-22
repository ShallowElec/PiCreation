import { activeEpisode } from '@picreation/kernel/shared/film'
import { cardRects, IMAGE } from '@picreation/kernel/shared/image'
import { NODE_SIZE, placeAround } from '@picreation/kernel/shared/layout'
import type { StoryDraft } from '@picreation/kernel/shared/story'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { send } from '../actions/commands'
import { randomId } from '../bridge'
import * as icon from '../icons'
import { holds, useStore, type Store } from '../store'
import { toast } from '../toast'
import { Library } from './Library'
import { AgentAccess } from './AgentAccess'
import { ShotPanel } from './ShotPanel'
import { StoryHistory } from './StoryHistory'
import { useFilm, type FilmEditor } from './project'
import './project.css'

export function Episodes({ editor, readonly, before }: { editor: FilmEditor; readonly: boolean; before?: () => Promise<boolean> }) {
  const { film } = editor
  const episode = activeEpisode(film)
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const close = () => {
    setOpen(false)
    setAdding(false)
    setError('')
  }
  const choose = async (id: string, title?: string) => {
    setPending(true)
    try {
      if (before && !(await before())) return
      if (await editor.open(id, title)) close()
      else setError('无法切换剧集')
    } finally {
      setPending(false)
    }
  }
  if (readonly && film.episodes.length === 1) return null
  return (
    <span className="episode-anchor">
      <button
        className="episode-button"
        type="button"
        disabled={pending}
        aria-label={film.episodes.length > 1 ? episode.name : '剧集'}
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {film.episodes.length > 1 ? episode.name : '剧集'}
        <icon.ChevronDown />
      </button>
      {open && (
        <>
          <button className="film-dismiss" type="button" aria-label="关闭剧集" onClick={close} />
          <div
            className="episode-menu"
            role="dialog"
            aria-label="剧集"
            onKeyDown={(e) => {
              if (e.key === 'Escape') close()
            }}
          >
            {film.episodes.map((e) => (
              <button
                key={e.id}
                type="button"
                disabled={pending || readonly || e.id === episode.id}
                aria-current={e.id === episode.id ? 'true' : undefined}
                onClick={() => void choose(e.id)}
              >
                {e.name}
                {e.id === episode.id && <icon.Check />}
              </button>
            ))}
            {!readonly &&
              (adding ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (name.trim()) void choose(randomId(), name.trim())
                  }}
                >
                  <input aria-label="剧集名称" maxLength={128} value={name} onChange={(e) => setName(e.target.value)} />
                  <button type="submit" disabled={pending || !name.trim()}>
                    创建
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setAdding(true)
                    setName('第 ' + (film.episodes.length + 1) + ' 集')
                  }}
                >
                  <icon.Plus />
                  新建剧集
                </button>
              ))}
            {error && <span role="alert">{error}</span>}
          </div>
        </>
      )}
    </span>
  )
}

export function SaveProblem({ editor }: { editor: FilmEditor }) {
  const [confirm, setConfirm] = useState(false)
  if (!editor.error) return null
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
        <button type="button" onClick={() => void editor.flush()}>
          重试
        </button>
      )}
    </div>
  )
}

async function addCard(store: Store, source: FilmSource) {
  const width = source.width ?? (source.kind === 'audio' ? 640 : 512)
  const height = source.height ?? (source.kind === 'audio' ? 120 : 512)
  const [position] = placeAround([{ w: NODE_SIZE, h: (NODE_SIZE * height) / width }], { x: 0, y: 0 }, cardRects(store.state.doc))
  const { asset, kind, name, poster, duration } = source
  const result = await send(
    'node.create',
    {
      type: IMAGE,
      position,
      params: {
        name,
        recipe: null,
        results: [{ asset, kind, width, height, poster, duration }],
        current: 0,
        size: NODE_SIZE,
        steps: [],
        outputs: {},
      },
    },
    undefined,
    store.state.rev,
    store.state.documentId,
  )
  if (!result.ok) return
  // The canvas looks for the card it is to show among what it draws.
  await store.caughtUp()
  store.set({ workspace: 'canvas', storyAt: null, focusShot: null, showNode: (result.result as { id: string }).id })
}

export function ProjectTools({
  store,
  story,
  before,
  shotId,
  onLocate,
}: {
  store: Store
  story?: StoryDraft
  before?: () => Promise<boolean>
  shotId?: string
  onLocate?: (start: number, end: number) => void
}) {
  const editor = useFilm(store)
  const readonly = useStore(store, (s) => !holds(s, 'edit'))
  const mode = useStore(store, (s) => s.workspace)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const runs = useStore(store, (s) => s.runs)
  const doc = useStore(store, (s) => s.doc)
  const [panel, setPanel] = useState<'library' | 'history' | 'shots' | 'references'>()
  const [focus, setFocus] = useState<string>()
  const count = activeEpisode(editor.film).suggestions?.length ?? 0
  const failed = [...runs.values()].filter((run) => run.state === 'failed' && doc.nodes[run.node]?.params['shotId']).length
  const close = () => setPanel(undefined)
  const open = async (next: typeof panel) => {
    if (before && !(await before())) return
    if (!(await editor.flush())) return
    setFocus(shotId)
    setPanel(next === panel ? undefined : next)
  }
  const showCard = async (id: string) => {
    if (before && !(await before())) return
    close()
    store.set({ workspace: 'canvas', storyAt: null, focusShot: null, showNode: id })
  }
  return (
    <>
      <Episodes editor={editor} readonly={readonly} {...(before ? { before } : {})} />
      {story && mode === 'script' && (
        <button type="button" className="film-tool" onClick={() => void open('history')}>
          <icon.Clock />
          版本与建议{count > 0 && <b>{count}</b>}
        </button>
      )}
      {story && mode === 'board' && (
        <button type="button" className="film-tool" onClick={() => void open('shots')}>
          <icon.Film />
          选片{failed > 0 && <b>{failed} 失败</b>}
        </button>
      )}
      <button type="button" className="film-tool" aria-label="设定与素材" data-tip="设定与素材" onClick={() => void open('library')}>
        <icon.Folder />
        <span>素材</span>
      </button>
      {editor.error && !away && createPortal(<SaveProblem editor={editor} />, document.body)}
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
            {panel === 'history' && story && (
              <div className="film-history-drawer">
                <AgentAccess store={store} />
                <StoryHistory
                  film={editor.film}
                  story={story}
                  readOnly={readonly}
                  onChange={editor.change}
                  onClose={close}
                  onLocate={(a, b) => {
                    close()
                    onLocate?.(a, b)
                  }}
                />
              </div>
            )}
            {panel === 'shots' && story && (
              <ShotPanel
                store={store}
                story={story}
                film={editor.film}
                {...(focus ? { shotId: focus } : {})}
                readOnly={readonly}
                onChange={editor.change}
                onClose={close}
                onCanvas={(id) => void showCard(id)}
                onReferences={(id) => {
                  setFocus(id)
                  setPanel('references')
                }}
              />
            )}
            {(panel === 'library' || panel === 'references') && (
              <Library
                store={store}
                film={editor.film}
                showSettings={panel === 'references'}
                {...(story ? { story } : {})}
                readOnly={readonly}
                {...(focus ? { shotId: focus } : {})}
                onChange={editor.change}
                onClose={close}
                onUse={(source) => {
                  if (readonly) return
                  close()
                  void addCard(store, source).catch(() => toast('添加到画布失败'))
                }}
              />
            )}
          </div>,
          document.body,
        )}
    </>
  )
}
