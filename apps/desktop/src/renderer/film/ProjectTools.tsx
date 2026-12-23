import type { StoryDraft } from '@picreation/kernel/shared/story'
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { failed as tell } from '../actions'
import { addCard } from '../chrome/LibraryPanel'
import * as icon from '../icons'
import { useDismiss } from '../modal'
import { goTo } from '../pages'
import { holds, useStore, type Store } from '../store'
import { saveAll } from '../unsaved'
import { Library } from './Library'
import { ShotPanel } from './ShotPanel'
import type { FilmEditor } from './project'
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

/** 选片 in the head of 分镜, and the drawer it opens over the page. */
export function ProjectTools({ store, editor, story, shotId }: { store: Store; editor: FilmEditor; story: StoryDraft; shotId?: string }) {
  const readonly = useStore(store, (s) => !holds(s, 'edit'))
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const runs = useStore(store, (s) => s.runs)
  const doc = useStore(store, (s) => s.doc)
  const [panel, setPanel] = useState<'shots' | 'references'>()
  const [focus, setFocus] = useState<string>()
  const failed = [...runs.values()].filter((run) => run.state === 'failed' && doc.nodes[run.node]?.params['shotId']).length
  const close = () => setPanel(undefined)
  const button = useRef<HTMLButtonElement>(null)
  const drawer = useRef<HTMLDivElement>(null)
  useDismiss((target) => [button, drawer].some((part) => part.current?.contains(target)), close, panel !== undefined && !away)
  const open = async () => {
    if ((await saveAll()).length) return
    setFocus(shotId)
    setPanel(panel ? undefined : 'shots')
  }
  return (
    <>
      <button type="button" ref={button} className="story-btn sm" aria-expanded={panel !== undefined} onClick={() => void open()}>
        <icon.Film />
        <span>选片</span>
        {failed > 0 && <b>{failed} 失败</b>}
      </button>
      {panel &&
        createPortal(
          <div ref={drawer} className="production-drawer" hidden={away}>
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
