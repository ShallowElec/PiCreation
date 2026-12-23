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
import { clashName, clashValue } from './names'
import { useFilm, type FilmEditor } from './project'
import './project.css'

export function Episodes({ editor, readonly }: { editor: FilmEditor; readonly: boolean }) {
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
                disabled={pending || e.id === episode.id}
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

/** What keeps an edit from being saved, over whatever shows; where someone else changed the same, both to choose from. */
export function SaveProblem({ editor }: { editor: FilmEditor }) {
  const { error, status, nodes, asked, answer, flush } = editor
  if (!error) return null
  return (
    <div className="film-save-issue">
      <div className="film-save-says">
        <span role="alert">{error}</span>
        {status === 'failed' && (
          <button type="button" onClick={() => void flush()}>
            重试
          </button>
        )}
        {asked.length > 1 && (
          <>
            <button type="button" onClick={() => answer('mine', asked)}>
              全部用我的
            </button>
            <button type="button" onClick={() => answer('theirs', asked)}>
              全部用对方的
            </button>
          </>
        )}
      </div>
      {asked.map((one, i) => {
        const place = clashName(nodes, one)
        return (
          <div className="film-save-choice" role="group" aria-label={place} key={`${one.id} ${one.clash.path.join(' ')} ${i}`}>
            {asked.length > 1 && <span>{place}</span>}
            {(['mine', 'theirs'] as const).map((whose) => (
              <button type="button" key={whose} onClick={() => answer(whose, [one])}>
                <small>{whose === 'mine' ? '我的' : '对方的'}</small>
                <span>{clashValue(nodes, one, whose)}</span>
              </button>
            ))}
          </div>
        )
      })}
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
  shotId,
  onLocate,
}: {
  store: Store
  story?: StoryDraft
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
  const open = (next: typeof panel) => {
    setFocus(shotId)
    setPanel(next === panel ? undefined : next)
  }
  const showCard = (id: string) => {
    close()
    store.set({ workspace: 'canvas', storyAt: null, focusShot: null, showNode: id })
  }
  return (
    <>
      <Episodes editor={editor} readonly={readonly} />
      {story && mode === 'script' && (
        <button type="button" className="film-tool" onClick={() => open('history')}>
          <icon.Clock />
          版本与建议{count > 0 && <b>{count}</b>}
        </button>
      )}
      {story && mode === 'board' && (
        <button type="button" className="film-tool" onClick={() => open('shots')}>
          <icon.Film />
          选片{failed > 0 && <b>{failed} 失败</b>}
        </button>
      )}
      <button type="button" className="film-tool" aria-label="设定与素材" data-tip="设定与素材" onClick={() => open('library')}>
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
                onCanvas={showCard}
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
