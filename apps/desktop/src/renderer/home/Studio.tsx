import { APP } from '@picreation/kernel/shared/nodeTypes'
import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from 'react'
import { AgentsSlot } from '../agent/AtWork'
import { BillingPills } from '../chrome/BillingPill'
import { SERVER_ROLE } from '../chrome/Header'
import { ServerStatus } from '../chrome/ServerStatus'
import { CollaborationButton } from '../collaboration/Collaboration'
import * as icon from '../icons'
import { chordText, matchKey } from '../keymap'
import { isSlider, isTyping } from '../keys'
import { held } from '../modal'
import type { startFromHome } from '../pages'
import { useKeymap } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Chip, Unavailable } from '../ui/labels'
import './studio.css'

const shortcuts = [
  {
    action: 'image',
    name: '图片生成',
    mark: (
      <svg viewBox="0 0 24 24" stroke="#a6d9bc" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="3" />
        <circle cx="15.5" cy="9" r="1.7" />
        <path d="m3 16 4.5-4.5 5.5 5.4 3.7-3.4L21 17" />
      </svg>
    ),
  },
  {
    action: 'video',
    name: '视频生成',
    mark: (
      <svg viewBox="0 0 24 24" stroke="#a2caee" aria-hidden="true">
        <rect x="2.5" y="5.5" width="13" height="13" rx="2.5" />
        <path d="m15.5 10 5-3a.6.6 0 0 1 1 .5v9a.6.6 0 0 1-1 .5l-5-3" />
      </svg>
    ),
  },
  {
    action: 'script',
    name: '创作剧本',
    mark: (
      <svg viewBox="0 0 24 24" stroke="#efbfaa" aria-hidden="true">
        <path d="M17 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h7m-2 11 1-4L19 3q1-1 2 0l.5.5q1 1 0 2l-8 8Z M7 17h6" />
      </svg>
    ),
  },
  {
    action: 'board',
    name: '拆分分镜',
    mark: (
      <svg viewBox="0 0 24 24" stroke="#e6d1a8" aria-hidden="true">
        <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" />
        <path d="M10 4.5v15M10 12h11.5" />
      </svg>
    ),
  },
] as const

type Enter = ((action?: Parameters<typeof startFromHome>[1]) => void) | undefined

/** The same unsent draft as the workspace's prompt line. Editing it need not redraw the gallery. */
function Ask({ store, field, focus, enter }: { store: Store; field: RefObject<HTMLTextAreaElement | null>; focus(): void; enter: Enter }) {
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
        enter?.('agent')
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
        disabled={!enter}
        value={draft}
        onChange={(e) => store.set({ agentDraft: e.target.value })}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey) return
          if (e.key === 'Escape') e.currentTarget.blur()
          if (e.key !== 'Enter' || e.shiftKey) return
          e.preventDefault()
          if (!e.repeat) enter?.('agent')
        }}
      />
      {chord && <kbd aria-hidden="true">{chordText(chord)}</kbd>}
      <button type="submit" disabled={!enter}>
        带到画布
        <icon.ArrowForward />
      </button>
    </form>
  )
}

export function Studio({
  store,
  name,
  scroll,
  onScroll,
  still,
  toggleMotion,
  enter,
  create,
  children,
}: {
  store: Store
  name: string
  scroll: RefObject<HTMLDivElement | null>
  onScroll(): void
  still: boolean
  toggleMotion(): void
  enter: Enter
  create: (() => void) | undefined
  children: ReactNode
}) {
  const server = useStore(store, (s) => s.server)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const idea = useRef<HTMLTextAreaElement>(null)
  const resume = useRef<HTMLButtonElement>(null)
  const talk = useCallback(() => {
    scroll.current?.scrollTo({ top: 0 })
    idea.current?.focus({ preventScroll: true })
  }, [scroll])

  return (
    <>
      <aside className="home-rail">
        <nav aria-label="画室导航">
          <div className="home-brand">PiCreation</div>
          <button type="button" aria-current="page" onClick={() => scroll.current?.scrollTo({ top: 0 })}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="m3 10 9-7 9 7v9a2 2 0 0 1-2 2h-5v-7h-4v7H5a2 2 0 0 1-2-2Z" />
            </svg>
            首页
          </button>
          <button
            type="button"
            onClick={() => {
              resume.current?.focus({ preventScroll: true })
              resume.current?.scrollIntoView({ block: 'start' })
            }}
          >
            <icon.Folder />
            继续创作
          </button>
          {mayEdit && (
            <button type="button" aria-controls="home-idea" disabled={!enter} onClick={talk}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M9 19 4 21l1-5A8 8 0 0 1 3 11C3 6 7 3 12 3s9 3 9 8-4 8-9 8Z M8 11h.3m3.6 0h.3m3.6 0h.3" />
              </svg>
              问小派
            </button>
          )}
          <CollaborationButton home />
          <AgentsSlot />
          <button type="button" className="home-motion" onClick={toggleMotion}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d={still ? 'M10 8l6 4-6 4Z' : 'M9 9v6m6-6v6'} />
            </svg>
            {still ? '开启动效' : '暂停动效'}
          </button>
        </nav>
      </aside>
      <header className="home-topbar">
        {server && (
          <Chip icon={<icon.Machine />} tip={`这个窗口连着「${server.name}」`}>
            <span className="server-name">{server.name}</span>
            <span className="quiet-inline">{SERVER_ROLE[server.role]}</span>
          </Chip>
        )}
        <BillingPills store={store} />
        <ServerStatus store={store} />
      </header>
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
                disabled={!enter}
                onClick={talk}
              />
            )}
          </div>
          {mayEdit && <Ask store={store} field={idea} focus={talk} enter={enter} />}
        </section>
        <section className="home-starts" aria-label="开始创作">
          <button
            type="button"
            className="home-create"
            disabled={!create}
            onClick={create}
            aria-label="新建画布"
            aria-description="在新项目中打开空白画布"
            data-tip="在新项目中打开空白画布"
          >
            <svg viewBox="0 0 32 32" stroke="currentColor" aria-hidden="true">
              <path d="M5.5 22 2.6 8.5a2 2 0 0 1 1.5-2.4L20 2.8a2 2 0 0 1 2.4 1.6l.4 2" />
              <rect x="7.5" y="8.5" width="21" height="18.5" rx="3" />
              <path d="M18 13.5V22m-4.25-4.25h8.5" strokeWidth="1.85" />
            </svg>
            新建画布
          </button>
          {shortcuts.map(({ action, name: label, mark }) =>
            mayEdit ? (
              <button
                type="button"
                key={action}
                disabled={!enter}
                onClick={() => enter?.(action)}
                aria-label={label}
                aria-description={`当前项目：${name}`}
                data-tip={`当前项目：${name}`}
              >
                {mark}
                {label}
              </button>
            ) : (
              <Unavailable key={action} look="home-shortcut" reason="viewer" why="不能修改或生成">
                {label}
              </Unavailable>
            ),
          )}
        </section>
        <div className="home-resume">
          <button
            type="button"
            className="home-current"
            ref={resume}
            aria-label={`继续创作「${name}」`}
            disabled={!enter}
            onClick={() => enter?.()}
          >
            继续创作<span data-tip={name}>{name}</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={!enter}
            onClick={() => enter?.('edit')}
            aria-label="做剪辑"
            aria-description={`当前项目：${name}`}
            data-tip={`剪辑「${name}」`}
          >
            <icon.Shots />
            做剪辑
          </button>
        </div>
        {children}
      </div>
    </>
  )
}
