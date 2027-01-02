/** One continuous manuscript, with the shots of each passage in its margin. */
import { equal, type ProjectDocument } from '@picreation/core'
import type { ShotRuns } from '@picreation/kernel/shared/followCut'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MenuAction } from '../canvas/controls'
import { MenuButton } from '../home/MenuButton'
import * as icon from '../icons'
import { useStore, type Store } from '../store'
import type { StoryDraft, StoryShot } from './draft'
import { askForScript, ScriptStart } from './ScriptStart'
import { scriptLayout, type ScriptAdditions } from './scriptShots'
import { ShotImport } from './ShotImport'
import { resolveShotMedia, ShotThumbImage, type ShotRefStatus } from './shotPresentation'
import { ShotState } from './ShotState'
import { ShotSteps } from './ShotSteps'
import './scriptWorkspace.css'

export interface SelectionSpan {
  start: number
  end: number
  text: string
  /** It as the person drew it, where the script under it has been rewritten since. */
  drawn?: Omit<SelectionSpan, 'drawn'>
}

export interface StoryRequestAgent {
  id: string
  name: string
  access: string
  expiresAt: number | null
}

const EMPTY_SELECTION: SelectionSpan = { start: 0, end: 0, text: '' }
const caption = (shot: StoryShot) => shot.action.trim() || shot.sound.trim() || shot.source.trim() || '空白镜头'

/**
 * What stands in the place of `span` of `was` in `script`, if that is a change of nothing else and leaves words there.
 * Words added in front of it are none of it, as those behind it are none.
 */
function rewritten(was: string, script: string, span: SelectionSpan): SelectionSpan | null {
  const { text, drawn = span } = span
  if (script.startsWith(text, span.start)) return null
  const end = script.length - (was.length - span.end)
  const between = script.slice(span.start, end)
  if (!between.trim() || script !== was.slice(0, span.start) + between + was.slice(span.end)) return null
  const now = between.endsWith(text) ? text : between
  return { start: end - now.length, end, text: now, drawn }
}

/** The paper scrolls, not its expanding text field. Measure the wrapped lines before the quote at the editor's actual width. */
function revealQuote(shell: HTMLElement, editor: HTMLTextAreaElement, start: number) {
  if (!(editor.clientHeight > shell.clientHeight)) return editor.scrollIntoView({ block: 'nearest' })
  const lines = document.createElement('textarea')
  lines.className = editor.className
  lines.style.cssText = `position:absolute;visibility:hidden;overflow:hidden;min-height:0;height:0;width:${editor.clientWidth}px`
  lines.value = editor.value.slice(0, start) + '\u200b'
  editor.parentElement!.appendChild(lines)
  const offset = lines.scrollHeight
  lines.remove()
  shell.scrollTop += editor.getBoundingClientRect().top - shell.getBoundingClientRect().top + offset - shell.clientHeight / 2
}

export function ScriptWorkspace({
  episode,
  store,
  doc,
  plan,
  refOf,
  mayEdit,
  locked,
  focus,
  writing,
  tools,
  litShotId,
  importOpen,
  importedText,
  linked,
  lengthOf,
  onChangeTitle,
  onChangeScript,
  onToggleFocus,
  onToggleImport,
  onChangeImported,
  onSplitScript,
  onAddShots,
  onImportTable,
  onCopyRequest,
  onCopySelection,
  requestEnabled,
  requestPending,
  requestStale,
  requestAgents,
  requestLoading,
  requestError,
  visible,
  onLoadAgents,
  onSubmitRequest,
  onCancelRequest,
  onManageAgents,
  onExtract,
  onLitShot,
  onMissingSource,
  onOpenBoard,
}: {
  episode: string
  store: Store
  doc: ProjectDocument
  plan: StoryDraft
  /** What a shot's picture is made with, and what that lacks. */
  refOf(shot: StoryShot): ShotRefStatus
  mayEdit: boolean
  locked: boolean
  focus: boolean
  /** It opens to be written in: the script has the caret, after the words already there. */
  writing: boolean
  /** The episode's history and suggestions. */
  tools: ReactNode
  litShotId: string | null
  importOpen: boolean
  importedText: string
  linked(shotId: string): string | undefined
  lengthOf(shot: StoryShot): ShotRuns
  onChangeTitle(title: string): void
  onChangeScript(script: string): void
  onToggleFocus(): void
  onToggleImport(): void
  onChangeImported(value: string): void
  onSplitScript(): void
  onAddShots(additions: ScriptAdditions): void
  onImportTable(): void
  onCopyRequest(): void
  onCopySelection(selection: SelectionSpan): Promise<void>
  requestEnabled: boolean
  requestPending: boolean
  requestStale: boolean
  requestAgents: readonly StoryRequestAgent[] | null
  requestLoading: boolean
  requestError: string
  visible: boolean
  onLoadAgents(): void
  onSubmitRequest(selection: SelectionSpan, agentId: string): Promise<boolean>
  onCancelRequest(): void
  onManageAgents(): void
  onExtract(text: string, start: number, end: number, openBoard: boolean): void
  onLitShot(shotId: string | null): void
  onMissingSource(message: string): void
  onOpenBoard(): void
}) {
  const scriptId = useId()
  const shellRef = useRef<HTMLElement>(null)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const litRef = useRef<HTMLButtonElement>(null)
  const savedScrollRef = useRef<{ top: number; start: number; inline: boolean } | null>(null)
  const [selection, setSelection] = useState<SelectionSpan>(EMPTY_SELECTION)
  const jump = useStore(store, (s) => s.scriptJump)
  const lastVisit = useRef<SelectionSpan | null>(null)
  const chosen = useStore(store, (s) => s.scriptSelection)
  // A browser draws the selection of a field only while that has the keys.
  const meant = useStore(store, (s) => (s.passageGoes ? s.scriptSelection : null))
  const [read, setRead] = useState(plan.script)
  // What takes the place of the person's passage is what they go on speaking of. Typing has let go of it by now.
  if (read !== plan.script) {
    setRead(plan.script)
    const now = selection === chosen && rewritten(read, plan.script, selection)
    if (now) setSelection(now)
  }
  const [requestSelection, setRequestSelection] = useState<SelectionSpan | null>(null)
  const [agentId, setAgentId] = useState('')

  useEffect(() => {
    if (!visible || !requestSelection) return
    setAgentId('')
    onLoadAgents()
  }, [visible, requestSelection, onLoadAgents])

  const { script, shots } = plan
  const hasShots = shots.length > 0
  const [started, setStarted] = useState(writing || !!script || !!plan.title || hasShots)
  const startWriting = useRef(false)
  const empty = mayEdit && !script && !plan.title && !hasShots && !requestPending && !importOpen
  const welcome = empty && !started
  const layout = useMemo(() => scriptLayout({ script, shots }), [script, shots])
  const inline = !focus && layout.loose.length < shots.length
  const litIndex = !focus && litShotId ? shots.findIndex((shot) => shot.id === litShotId) : -1
  const current = shots[litIndex]
  const stands = selection.text.length > 0 && plan.script.startsWith(selection.text, selection.start)
  const extracting = mayEdit && !locked && stands

  // On browsers without field-sizing, reflow when a side panel changes the reading width too.
  useLayoutEffect(() => {
    const editor = editorRef.current
    if (!editor || typeof CSS === 'undefined' || CSS.supports('field-sizing', 'content')) return
    const fit = () => {
      editor.style.height = 'auto'
      editor.style.height = `${editor.scrollHeight}px`
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(editor)
    return () => observer.disconnect()
  }, [script, welcome, inline])

  useLayoutEffect(() => {
    const saved = savedScrollRef.current
    if (!saved || !shellRef.current || !editorRef.current) return
    savedScrollRef.current = null
    // The first picture changes the line spacing. The same scroll offset would show a different paragraph.
    if (saved.inline !== inline) revealQuote(shellRef.current, editorRef.current, saved.start)
    else shellRef.current.scrollTop = saved.top
  }, [shots, extracting, inline, focus])

  const edited = useStore(store, (s) => (s.agentEdit?.workspace === 'script' ? s.agentEdit : null))
  useLayoutEffect(() => {
    if (edited) editorRef.current?.scrollIntoView({ block: 'start' })
  }, [edited])

  // Only as the page opens: a shot pressed later shows its passage, which this would scroll away from.
  useEffect(() => {
    litRef.current?.scrollIntoView({ block: 'nearest' })
  }, [])

  // Several shots can share the same line. Reveal the next one without scrolling the manuscript away from the caret.
  useLayoutEffect(() => {
    const thumb = litRef.current
    const strip = thumb?.parentElement
    if (!thumb || !strip || !(strip.scrollWidth > strip.clientWidth)) return
    const { left, right } = strip.getBoundingClientRect()
    const rect = thumb.getBoundingClientRect()
    if (rect.left < left) strip.scrollLeft += rect.left - left
    else if (rect.right > right) strip.scrollLeft += rect.right - right
  }, [litShotId, inline])

  const readSelection = () => {
    const editor = editorRef.current
    if (!editor) return
    const start = editor.selectionStart ?? 0
    const end = editor.selectionEnd ?? 0
    const raw = end > start ? editor.value.slice(start, end) : ''
    if (!raw.trim()) {
      setSelection(EMPTY_SELECTION)
      if (start === end && inline) {
        const { covers } = layout.at(start)
        const match = covers.find((index) => {
          const range = layout.ranges[index]!
          return start >= range.start && start < range.end
        })
        const index = match ?? covers.find((at) => layout.ranges[at]!.end === start) ?? (covers.includes(litIndex) ? litIndex : covers[0])
        const id = index === undefined ? null : shots[index]!.id
        if (id !== litShotId) onLitShot(id)
      }
      return
    }
    const now = { start, end, text: raw }
    if (!equal(now, lastVisit.current)) lastVisit.current = null
    setSelection(now)
  }

  const selectQuote = useCallback(
    (range: { start: number; end: number } | null, visit = false) => {
      if (!range) {
        setSelection(EMPTY_SELECTION)
        onMissingSource('原文已修改或删除，未能定位到原段')
        return
      }
      onMissingSource('')
      const editor = editorRef.current
      if (!editor) return
      editor.focus({ preventScroll: true })
      editor.setSelectionRange(range.start, range.end)
      if (shellRef.current) revealQuote(shellRef.current, editor, range.start)
      const span = { ...range, text: plan.script.slice(range.start, range.end) }
      lastVisit.current = visit ? span : null
      setSelection(span)
    },
    [onMissingSource, plan.script],
  )

  const locateQuote = (shot: StoryShot) => {
    onLitShot(shot.id)
    if (shot.source) selectQuote(layout.ranges[shots.indexOf(shot)] ?? null)
    else {
      setSelection(EMPTY_SELECTION)
      onMissingSource('这个镜头没有对应原文')
    }
  }

  useEffect(() => {
    const editor = editorRef.current
    if ((!writing && !startWriting.current) || !editor) return
    startWriting.current = false
    // Set first, as taking the keys brings the caret into sight.
    editor.setSelectionRange(editor.textLength, editor.textLength)
    editor.focus()
  }, [writing, welcome])

  useEffect(() => {
    if (!jump || store.state.scriptJump !== jump) return
    store.set({ scriptJump: null })
    const active = document.activeElement
    // A subsequent visit may move our own highlight, never a writer's caret or the prompt's focus.
    if (active === editorRef.current) {
      const last = lastVisit.current
      if (!last || last.start !== selection.start || last.end !== selection.end || last.text !== selection.text) return
    } else if (active?.closest('input,textarea,select,[contenteditable=true]')) return
    if ('shot' in jump) {
      const index = shots.findIndex((shot) => shot.id === jump.shot)
      if (shots[index]?.source) selectQuote(layout.ranges[index] ?? null, true)
    } else selectQuote(plan.script.slice(jump.start, jump.end) === jump.text ? jump : null, true)
  }, [jump, store, shots, layout, plan.script, selectQuote, selection])

  // What 小派 showed by going there is not what the person selected, and a passage rewritten since is no longer there.
  useEffect(() => {
    store.set({ scriptSelection: stands && !equal(selection, lastVisit.current) ? selection : null })
    return () => store.set({ scriptSelection: null })
  }, [store, selection, stands])

  const clearSelection = () => {
    const editor = editorRef.current
    if (editor) {
      const end = editor.selectionEnd ?? 0
      editor.setSelectionRange?.(end, end)
    }
    setSelection(EMPTY_SELECTION)
  }

  const keepPassage = () => {
    if (shellRef.current && stands) savedScrollRef.current = { top: shellRef.current.scrollTop, start: selection.start, inline }
  }

  const triggerExtract = (openBoard: boolean) => {
    if (!selection.text) return
    keepPassage()
    onExtract(selection.text, selection.start, selection.end, openBoard)
    setSelection(EMPTY_SELECTION)
  }

  const copySelection = () => {
    if (!selection.text) return
    void onCopySelection(selection)
  }

  const openRequest = () => {
    if (!selection.text || requestPending) return
    if (importOpen) onToggleImport()
    setRequestSelection(selection)
  }

  const submitRequest = async () => {
    if (!requestSelection || !agentId) return
    if (await onSubmitRequest(requestSelection, agentId)) {
      setRequestSelection(null)
      setAgentId('')
      setSelection(EMPTY_SELECTION)
    }
  }

  const thumbnail = (index: number) => {
    const shot = shots[index]!
    const num = shotDisplayNumber(shot, index)
    const media = resolveShotMedia(doc, shot, linked(shot.id))
    const refs = refOf(shot)
    const changed = shot.source && !layout.ranges[index]
    const label = `镜头 ${num}：${caption(shot)}`
    const source = changed ? '原文已修改，分镜未变' : shot.source ? '定位原文' : '无对应原文'
    const tip = refs.needsAttention ? `${source}。${refs.label}` : source
    return (
      <button
        key={shot.id}
        ref={index === litIndex ? litRef : undefined}
        type="button"
        className={index === litIndex ? 'script-shot-item lit' : 'script-shot-item'}
        aria-current={index === litIndex ? 'step' : undefined}
        aria-label={label}
        aria-description={tip}
        data-tip={`${tip}，${lengthText(lengthOf(shot).seconds)}。${caption(shot)}`}
        onClick={() => locateQuote(shot)}
      >
        {media.url && <ShotThumbImage key={media.url} src={media.url} alt={`镜头 ${num}`} fallback="暂无画面" />}
        {media.kind === 'ref' && <span className="script-ref-tag">参考图</span>}
        <span className="script-shot-number">{num}</span>
        <ShotState store={store} shot={shot.id} className="story-shot-state" lacks={refs.needsAttention ? refs.label : undefined} />
        {changed && <span className="script-changed">剧本已改</span>}
      </button>
    )
  }

  const nextGap =
    layout.gaps.find(({ start }) => start > selection.start || (start === selection.start && !selection.text)) ?? layout.gaps[0]
  const split = () => {
    if (!hasShots || layout.invalid) onSplitScript()
    else onAddShots(layout.additions())
  }

  if (welcome)
    return (
      <main ref={shellRef} className="story-main script-shell" aria-label="剧本">
        <ScriptStart
          episode={episode}
          store={store}
          tools={tools}
          onBoard={onOpenBoard}
          onWrite={(text) => {
            startWriting.current = true
            setStarted(true)
            if (text) onChangeScript(text)
          }}
        />
      </main>
    )

  return (
    <main ref={shellRef} className="story-main script-shell" aria-label="剧本">
      <div className="script-container">
        <header className="script-head">
          <input
            className="scene-title-input"
            aria-label="场景名称"
            placeholder="未命名场景"
            value={plan.title}
            readOnly={!mayEdit || locked}
            onChange={(event) => onChangeTitle(event.target.value)}
          />
          <div className="script-head-actions">
            {tools}
            <MenuButton
              look="icon-button"
              label="剧本更多"
              role="menu"
              menuClass="menu script-menu"
              menu={(close) => {
                const pick = (action: () => void) => () => {
                  close()
                  action()
                }
                return (
                  <>
                    {empty && <MenuAction icon={<icon.Back />} label="返回开始" onPick={pick(() => setStarted(false))} />}
                    {(hasShots || nextGap || focus) && (
                      <MenuAction
                        icon={focus ? <icon.Eye /> : <icon.Off />}
                        label={focus ? '显示对照' : '专注'}
                        onPick={pick(() => {
                          keepPassage()
                          onToggleFocus()
                        })}
                      />
                    )}
                    {hasShots && (
                      <>
                        <MenuAction icon={<icon.Film />} label="查看分镜" onPick={pick(onOpenBoard)} />
                        {!focus && (
                          <ShotSteps
                            shots={shots}
                            index={litIndex}
                            onStep={(shot) => {
                              close()
                              locateQuote(shot)
                            }}
                          />
                        )}
                        <hr />
                      </>
                    )}
                    <MenuAction icon={<icon.Copy />} label="复制指令" onPick={pick(onCopyRequest)} />
                    {mayEdit && (
                      <MenuAction
                        icon={<icon.Import />}
                        label="导入分镜"
                        onPick={pick(() => {
                          setRequestSelection(null)
                          onToggleImport()
                        })}
                      />
                    )}
                    {mayEdit && hasShots && script.trim() && (
                      <MenuAction icon={<icon.Redo />} label="重新拆分全部" onPick={pick(onSplitScript)} />
                    )}
                  </>
                )
              }}
            >
              <icon.More />
            </MenuButton>
            {mayEdit && (
              <MenuButton
                look={extracting || importOpen || requestSelection ? 'story-btn' : 'story-btn primary'}
                label="拆成分镜"
                tip={false}
                description={layout.complete ? (script.trim() ? '每段都有镜头' : '请先输入剧本') : undefined}
                disabled={locked || layout.complete}
                role="menu"
                menuClass="menu script-menu"
                menu={(close) => (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      aria-label="按行拆"
                      onClick={() => {
                        close()
                        split()
                      }}
                    >
                      按行拆 <span className="quiet-inline">免费</span>
                    </button>
                    <MenuAction
                      label="让小派拆"
                      onPick={() => {
                        close()
                        askForScript(store, 'split')
                      }}
                    />
                  </>
                )}
              >
                拆成分镜
              </MenuButton>
            )}
          </div>
        </header>

        {requestPending && (
          <div className="script-request-pending" role="status">
            <span>{requestStale ? '原文已修改' : '等待助手处理'}</span>
            {requestEnabled && (
              <button type="button" className="story-btn xs quiet" disabled={locked} onClick={onCancelRequest}>
                取消请求
              </button>
            )}
          </div>
        )}

        {importOpen && mayEdit && (
          <ShotImport text={importedText} onChange={onChangeImported} onEntry={onToggleImport} onSubmit={onImportTable} />
        )}

        <article className="script-paper">
          <label className="sr-only" htmlFor={scriptId}>
            剧本
          </label>
          <div className={inline ? 'script-sheet with-shots' : 'script-sheet'}>
            {meant && (
              <div className="script-meant" aria-hidden="true">
                {plan.script.slice(0, meant.start)}
                <mark>{plan.script.slice(meant.start, meant.end)}</mark>
                {plan.script.slice(meant.end)}
              </div>
            )}
            <textarea
              id={scriptId}
              ref={editorRef}
              aria-label="剧本"
              className="script-editor"
              rows={1}
              spellCheck={false}
              readOnly={!mayEdit || locked}
              value={plan.script}
              placeholder={mayEdit ? '输入剧本，选中文字可添加到分镜' : '还没有剧本'}
              onChange={(event) => {
                setSelection(EMPTY_SELECTION)
                if (!started) setStarted(true)
                onChangeScript(event.target.value)
              }}
              onSelect={readSelection}
              onMouseDown={(event) => {
                // Drawn by hand, the same passage is the person's.
                if (event.button === 0) lastVisit.current = null
              }}
              onMouseUp={readSelection}
              onKeyUp={readSelection}
            />
            {inline && (
              <div className="script-lines" role="group" aria-label="分镜对照">
                <span className="sr-only">分镜（{shots.length}）</span>
                {layout.lines.map((line, index) => (
                  <div className="script-line" key={index}>
                    <span aria-hidden="true">{line.text}</span>
                    {line.starts.length > 0 && (
                      <div className="script-figures" role="group" aria-label={`原文：${line.text.trim()}`}>
                        {line.starts.map(thumbnail)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
          {!focus && layout.loose.length > 0 && (
            <section className="script-loose" aria-label="无对应原文">
              <h2>无对应原文</h2>
              <div>{layout.loose.map(thumbnail)}</div>
            </section>
          )}

          <div className="script-foot">
            {!focus && nextGap && (
              <div className="script-gaps">
                <b>{layout.gaps.length} 段还没有镜头</b>
                <button
                  type="button"
                  className="story-btn sm"
                  onClick={() => {
                    onLitShot(null)
                    selectQuote(nextGap)
                  }}
                >
                  定位
                </button>
              </div>
            )}
            {extracting && (
              <div className="script-extract-bar" role="region" aria-label="选区操作">
                {current && current.source === selection.text && caption(current) === selection.text && (
                  <span className="pia-script-match">镜头 {shotDisplayNumber(current, litIndex)}</span>
                )}
                <span className="script-extract-hint">已选 {selection.text.length} 字</span>
                <div className="story-inline-row">
                  <button
                    type="button"
                    className={requestSelection || importOpen ? 'story-btn xs' : 'story-btn xs primary'}
                    onClick={() => triggerExtract(false)}
                  >
                    <icon.Scissors />
                    <span>添加到分镜</span>
                  </button>
                  <button type="button" className="story-btn xs quiet" onClick={() => triggerExtract(true)}>
                    添加并查看
                  </button>
                  <button
                    type="button"
                    className="story-btn xs quiet"
                    aria-label="复制给助手"
                    disabled={selection.text.length > 6000}
                    onClick={copySelection}
                  >
                    复制给助手
                  </button>
                  <button
                    type="button"
                    className="story-btn xs quiet"
                    aria-label="请求分镜"
                    disabled={!requestEnabled || requestPending || selection.text.length > 6000}
                    onClick={openRequest}
                  >
                    请求分镜
                  </button>
                  <button type="button" className="icon-button small" aria-label="取消选择" onClick={clearSelection}>
                    <icon.Close size={14} />
                  </button>
                </div>
              </div>
            )}

            {requestSelection && requestEnabled && (
              <section className="script-request-panel" aria-label="请求分镜">
                <p>选中 {requestSelection.text.length} 字和关联参考 · 仅返回建议</p>
                {requestLoading && <small>正在读取已授权的外部 Agent…</small>}
                {requestError && (
                  <span role="alert">
                    {requestError}
                    <button type="button" className="story-btn xs quiet" onClick={onLoadAgents}>
                      重试
                    </button>
                  </span>
                )}
                {!requestLoading && !requestError && requestAgents?.length === 0 && (
                  <span>
                    没有可用的外部 Agent
                    <button type="button" className="story-btn xs quiet" onClick={onManageAgents}>
                      管理外部 Agent
                    </button>
                  </span>
                )}
                {requestAgents && requestAgents.length > 0 && (
                  <div className="script-request-agents" aria-label="接收助手">
                    {requestAgents.map((agent) => (
                      <button
                        key={agent.id}
                        type="button"
                        className={agentId === agent.id ? 'active' : undefined}
                        aria-label={`选择 ${agent.name}`}
                        aria-pressed={agentId === agent.id}
                        onClick={() => setAgentId(agent.id)}
                      >
                        {agent.name}
                        <small>{agent.access}</small>
                      </button>
                    ))}
                  </div>
                )}
                <div className="script-request-actions">
                  <button type="button" className="story-btn xs quiet" onClick={() => setRequestSelection(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="story-btn xs primary"
                    disabled={!agentId || requestLoading}
                    onClick={() => void submitRequest()}
                  >
                    提交请求
                  </button>
                </div>
              </section>
            )}
          </div>
        </article>
      </div>
    </main>
  )
}
