import { APP } from '@picreation/kernel/shared/nodeTypes'
import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { AgentsSlot } from '../agent/AtWork'
import { BillingPills } from '../chrome/BillingPill'
import { ServerChip } from '../chrome/Header'
import { QueuePill } from '../chrome/QueuePill'
import { ServerStatus } from '../chrome/ServerStatus'
import { CollaborationButton } from '../collaboration/Collaboration'
import { useFilm } from '../film/project'
import * as icon from '../icons'
import { chordText, matchKey } from '../keymap'
import { isSlider, isTyping } from '../keys'
import { held } from '../modal'
import type { Start } from '../pages'
import { useKeymap } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Unavailable } from '../ui/labels'
import './studio.css'
import './studioBar.css'

const starts: readonly { start: Start; label: string; mark: ReactNode }[] = [
  { start: 'image', label: '图片', mark: <icon.Picture /> },
  { start: 'video', label: '视频', mark: <icon.Film /> },
  { start: 'script', label: '剧本', mark: <icon.Pencil /> },
  { start: 'board', label: '分镜', mark: <icon.Shots /> },
]

/** The same unsent draft as the workspace's prompt line. Editing it need not redraw the gallery. */
function Ask({
  store,
  field,
  focus,
  ask,
}: {
  store: Store
  field: RefObject<HTMLTextAreaElement | null>
  focus(): void
  ask: (() => void) | undefined
}) {
  const draft = useStore(store, (s) => s.agentDraft)
  const keymap = useKeymap(store)
  const chord = keymap.find((b) => b.plugin === APP && b.command === 'agent')?.keys[0]
  useEffect(() => {
    if (!chord) return
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.keyCode === 229 || held() || isTyping(e.target) || isSlider(e.target)) return
      const binding = matchKey(e, { canvas: true, 'scope.edit': true }, keymap)
      if (binding?.plugin !== APP || binding.command !== 'agent') return
      e.preventDefault()
      focus()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [chord, keymap, focus])

  return (
    <form
      className="home-ask"
      onSubmit={(e) => {
        e.preventDefault()
        ask?.()
      }}
    >
      <label htmlFor="home-idea">
        <icon.Spark />
        问小派
      </label>
      <textarea
        id="home-idea"
        ref={field}
        rows={1}
        aria-label="问小派"
        placeholder="说说你的想法…"
        autoComplete="off"
        disabled={!ask}
        value={draft}
        onChange={(e) => store.set({ agentDraft: e.target.value })}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey) return
          if (e.key === 'Escape') e.currentTarget.blur()
          if (e.key !== 'Enter' || e.shiftKey) return
          e.preventDefault()
          if (!e.repeat) ask?.()
        }}
      />
      {chord && <kbd aria-hidden="true">{chordText(chord)}</kbd>}
      <button type="submit" disabled={!ask}>
        带到画布
        <icon.ArrowForward />
      </button>
    </form>
  )
}

export function Studio({
  store,
  scroll,
  onScroll,
  still,
  toggleMotion,
  ask,
  create,
  children,
}: {
  store: Store
  scroll: RefObject<HTMLDivElement | null>
  onScroll(): void
  still: boolean
  toggleMotion(): void
  /** Takes what is written for the assistant to the open project. */
  ask: (() => void) | undefined
  /** Makes a project, which starts with `start`. */
  create: ((start?: Start) => void) | undefined
  children: ReactNode
}) {
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const { film } = useFilm(store)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const idea = useRef<HTMLTextAreaElement>(null)
  const talk = useCallback(() => {
    scroll.current?.scrollTo({ top: 0 })
    idea.current?.focus({ preventScroll: true })
  }, [scroll])

  return (
    <>
      <header className="home-topbar">
        <ServerChip store={store} />
        <BillingPills store={store} />
        <ServerStatus store={store} />
        <QueuePill store={store} film={film} />
        <CollaborationButton />
        {/* A place opened from here has the bar over it, whose slot it is then. */}
        {!away && <AgentsSlot />}
      </header>
      <div className="home-edge" aria-hidden="true">
        <div className="home-scene">
          <div className="home-art" />
        </div>
      </div>
      <div ref={scroll} className="home-scroll" onScroll={onScroll}>
        <section className="home-studio" aria-label="画室">
          <div className="home-scene">
            <div className="home-art" role="img" aria-label="小派抱着绿山和太阳图案的小玩偶，坐在画室窗边。">
              <div className="home-patch home-plane" />
              <div className="home-patch home-light" />
              <div className="home-patch home-blink" />
              <div className="home-patch home-arms" />
            </div>
            {mayEdit && (
              <button
                type="button"
                className="home-pia"
                aria-label="跟画室里的小派说话"
                aria-controls="home-idea"
                disabled={!ask}
                onClick={talk}
              />
            )}
          </div>
          {mayEdit ? (
            <Ask store={store} field={idea} focus={talk} ask={ask} />
          ) : (
            <div className="home-ask">
              <Unavailable look="" reason="viewer" why="不能修改或生成">
                问小派
              </Unavailable>
            </div>
          )}
          <button
            type="button"
            className="home-still"
            aria-label={still ? '开启动效' : '暂停动效'}
            data-tip={still ? '开启动效' : '暂停动效'}
            onClick={toggleMotion}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d={still ? 'M10 8l6 4-6 4Z' : 'M9 9v6m6-6v6'} />
            </svg>
          </button>
        </section>
        <section className="home-starts" aria-label="开始创作">
          {mayOwn ? (
            <button type="button" className="home-create" disabled={!create} onClick={() => create?.()}>
              <icon.Plus />
              新建项目
            </button>
          ) : (
            <Unavailable look="home-create" reason="owner">
              新建项目
            </Unavailable>
          )}
          {starts.map(({ start, label, mark }) =>
            mayOwn ? (
              <button
                type="button"
                key={start}
                disabled={!create}
                onClick={() => create?.(start)}
                aria-label={`新建项目：${label}`}
                data-tip={`新建项目，从${label}开始`}
              >
                {mark}
                {label}
              </button>
            ) : (
              <Unavailable key={start} look="home-shortcut" reason="owner" label={`新建项目：${label}`}>
                {mark}
                {label}
              </Unavailable>
            ),
          )}
        </section>
        {children}
      </div>
    </>
  )
}
