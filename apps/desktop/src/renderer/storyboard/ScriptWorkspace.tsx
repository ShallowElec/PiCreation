/**
 * Script writing workspace: responsive reading measure (34-40 CJK chars), selection-only sticky extract bar that keeps
 * the writer in place without losing scroll position, lightweight visual shot sidebar when shots exist, on-demand
 * source index, plus split-by-line, external Agent prompt handoff and shot table import.
 */
import type { ProjectDocument } from '@picreation/core'
import type { OpenFilm } from '@picreation/kernel/shared/film'
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { PanelButton } from '../chrome/PanelButton'
import * as icon from '../icons'
import { Status } from '../ui/labels'
import type { StoryDraft, StoryShot } from './draft'
import { ImportSummary } from './ImportSummary'
import { findSourceRange, isSourceChanged, resolveShotMedia, shotDisplayNumber, shotRefStatus, ShotThumbImage } from './StoryEditor'

export interface SelectionSpan {
  start: number
  end: number
  text: string
}

export interface StoryRequestAgent {
  id: string
  name: string
  access: string
  expiresAt: number | null
}

const EMPTY_SELECTION: SelectionSpan = { start: 0, end: 0, text: '' }

export function ScriptWorkspace({
  doc,
  plan,
  film,
  validChoiceIds,
  mayEdit,
  locked,
  focus,
  writing,
  showAnchors,
  tools,
  litShotId,
  locateShotId,
  importOpen,
  importedText,
  linked,
  onChangeTitle,
  onChangeScript,
  onToggleFocus,
  onToggleAnchors,
  onToggleImport,
  onChangeImported,
  onSplitScript,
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
  onLocated,
  onMissingSource,
  onOpenBoard,
}: {
  doc: ProjectDocument
  plan: StoryDraft
  film: OpenFilm
  validChoiceIds: ReadonlySet<string>
  mayEdit: boolean
  locked: boolean
  focus: boolean
  /** It opens to be written in: the script has the caret, after the words already there. */
  writing: boolean
  showAnchors: boolean
  /** What stands last in the page's head. */
  tools: ReactNode
  litShotId: string | null
  locateShotId: string | null
  importOpen: boolean
  importedText: string
  linked(shotId: string): string | undefined
  onChangeTitle(title: string): void
  onChangeScript(script: string): void
  onToggleFocus(): void
  onToggleAnchors(): void
  onToggleImport(): void
  onChangeImported(value: string): void
  onSplitScript(): void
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
  onLocated(): void
  onMissingSource(message: string): void
  onOpenBoard(): void
}) {
  const scriptId = useId()
  const importId = useId()
  const shellRef = useRef<HTMLElement>(null)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const litRef = useRef<HTMLButtonElement>(null)
  const savedScrollRef = useRef<number | null>(null)
  const [selection, setSelection] = useState<SelectionSpan>(EMPTY_SELECTION)
  const [requestSelection, setRequestSelection] = useState<SelectionSpan | null>(null)
  const [agentId, setAgentId] = useState('')

  useEffect(() => {
    if (!visible || !requestSelection) return
    setAgentId('')
    onLoadAgents()
  }, [visible, requestSelection, onLoadAgents])

  const hasShots = plan.shots.length > 0
  const showShotCol = hasShots && !focus

  // Auto-grow the manuscript textarea and restore scrollTop after consecutive extractions on long scripts.
  useLayoutEffect(() => {
    const editor = editorRef.current
    if (editor && typeof editor.scrollHeight === 'number') {
      editor.style.height = 'auto'
      editor.style.height = `${Math.max(editor.scrollHeight, 320)}px`
    }
    if (savedScrollRef.current !== null && shellRef.current) {
      shellRef.current.scrollTop = savedScrollRef.current
      savedScrollRef.current = null
    }
  }, [plan.script, plan.shots.length])

  // Only as the page opens: a shot pressed later shows its passage, which this would scroll away from.
  useEffect(() => {
    litRef.current?.scrollIntoView({ block: 'nearest' })
  }, [])

  const readSelection = () => {
    const editor = editorRef.current
    if (!editor) return
    const start = editor.selectionStart ?? 0
    const end = editor.selectionEnd ?? 0
    const raw = end > start ? editor.value.slice(start, end) : ''
    if (!raw.trim()) {
      setSelection(EMPTY_SELECTION)
      return
    }
    setSelection({ start, end, text: raw })
  }

  const locateQuote = (shot: StoryShot) => {
    onLitShot(shot.id)
    if (!shot.source) return
    const range = findSourceRange(plan.script, shot)
    if (!range) {
      setSelection(EMPTY_SELECTION)
      onMissingSource('原文已修改或删除，未能定位到原段')
      return
    }
    onMissingSource('')
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    editor.setSelectionRange?.(range.start, range.end)
    setSelection({ start: range.start, end: range.end, text: plan.script.slice(range.start, range.end) })
  }

  useEffect(() => {
    const editor = editorRef.current
    if (!writing || !editor) return
    // Set first, as taking the keys brings the caret into sight.
    editor.setSelectionRange(editor.textLength, editor.textLength)
    editor.focus()
  }, [writing])

  useEffect(() => {
    if (!locateShotId) return
    const target = plan.shots.find((shot) => shot.id === locateShotId)
    onLocated()
    if (target) locateQuote(target)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- locate once when arriving from board
  }, [locateShotId])

  const clearSelection = () => {
    const editor = editorRef.current
    if (editor) {
      const end = editor.selectionEnd ?? 0
      editor.setSelectionRange?.(end, end)
    }
    setSelection(EMPTY_SELECTION)
  }

  const triggerExtract = (openBoard: boolean) => {
    if (!selection.text) return
    if (shellRef.current) savedScrollRef.current = shellRef.current.scrollTop
    onExtract(selection.text, selection.start, selection.end, openBoard)
    setSelection(EMPTY_SELECTION)
  }

  const copySelection = () => {
    if (!selection.text) return
    void onCopySelection(selection)
  }

  const openRequest = () => {
    if (!selection.text || requestPending) return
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

  return (
    <main ref={shellRef} className="story-main script-shell" aria-label="剧本">
      <div className={showShotCol ? 'script-container' : 'script-container single'}>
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
            {locked && (
              <span role="status">
                <Status tone="info">正在保存</Status>
              </span>
            )}
            {hasShots && (
              <>
                <button
                  type="button"
                  className={showAnchors ? 'story-btn sm quiet active' : 'story-btn sm quiet'}
                  aria-pressed={showAnchors}
                  onClick={onToggleAnchors}
                >
                  <icon.Link />
                  <span>原文索引</span>
                </button>
                <button
                  type="button"
                  className={focus ? 'story-btn sm quiet active' : 'story-btn sm quiet'}
                  aria-pressed={focus}
                  onClick={onToggleFocus}
                >
                  {focus ? <icon.Eye /> : <icon.Off />}
                  <span>{focus ? '显示对照' : '专注'}</span>
                </button>
              </>
            )}
            {mayEdit && (
              <button type="button" className="story-btn sm" onClick={onSplitScript}>
                按行拆分
              </button>
            )}
            <button type="button" className="story-btn sm" onClick={onCopyRequest}>
              <icon.Copy />
              <span>复制指令</span>
            </button>
            {mayEdit && (
              <PanelButton className="story-btn sm" open={importOpen} set={onToggleImport}>
                <icon.Import />
                <span>导入分镜</span>
              </PanelButton>
            )}
            {tools}
          </div>
        </header>

        {requestPending && (
          <div className="script-request-pending" role="status">
            <span>{requestStale ? '原文已修改' : '等待助手处理'}</span>
            <button type="button" className="story-btn xs quiet" disabled={locked} onClick={onCancelRequest}>
              取消请求
            </button>
          </div>
        )}

        {importOpen && mayEdit && (
          <section className="story-import-panel" aria-label="粘贴分镜表">
            <div className="story-import-head">
              <label htmlFor={importId}>粘贴分镜表</label>
              <span className="story-import-help">点击「复制指令」才会复制剧本。粘贴到外部 Agent 获取分镜表。</span>
            </div>
            <textarea
              id={importId}
              aria-label="粘贴分镜表"
              value={importedText}
              placeholder="支持 Markdown 表格或从表格软件复制的内容"
              onChange={(event) => onChangeImported(event.target.value)}
            />
            <div className="story-import-actions">
              <ImportSummary text={importedText} />
              <button type="button" className="story-btn sm" onClick={onToggleImport}>
                取消
              </button>
              <button type="button" className="story-btn sm primary" disabled={!importedText.trim()} onClick={onImportTable}>
                确认导入
              </button>
            </div>
          </section>
        )}

        <div className="script-spread">
          <article className="script-paper">
            <label className="sr-only" htmlFor={scriptId}>
              剧本
            </label>
            <textarea
              id={scriptId}
              ref={editorRef}
              aria-label="剧本"
              className="script-editor"
              spellCheck={false}
              readOnly={!mayEdit || locked}
              value={plan.script}
              placeholder="输入剧本，选中文字可添加到分镜"
              onChange={(event) => onChangeScript(event.target.value)}
              onSelect={readSelection}
              onMouseUp={readSelection}
              onKeyUp={readSelection}
            />

            {mayEdit && !locked && selection.text.length > 0 && (
              <div className="script-extract-bar" role="region" aria-label="选区操作">
                <span className="script-extract-hint">已选 {selection.text.length} 字</span>
                <div className="story-inline-row">
                  <button type="button" className="story-btn xs primary" onClick={() => triggerExtract(false)}>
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

            {requestSelection && (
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

            {showAnchors && hasShots && (
              <div className="script-anchor-bar" aria-label="原文索引">
                <span className="script-anchor-label">原文索引</span>
                {plan.shots.map((shot, index) => {
                  const changed = isSourceChanged(plan.script, shot)
                  const raw = shot.source.trim() || shot.action.trim() || '空白镜头'
                  const label = raw.length > 10 ? `${raw.slice(0, 10)}…` : raw
                  return (
                    <button
                      key={shot.id}
                      type="button"
                      className={`anchor-pill${litShotId === shot.id ? ' lit' : ''}${changed ? ' changed' : ''}`}
                      data-tip={changed ? '原文已修改，分镜未变' : '定位原文'}
                      onClick={() => locateQuote(shot)}
                    >
                      <span className="mono">{shotDisplayNumber(shot, index)}</span> <span>{changed ? '剧本已改' : label}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </article>

          {showShotCol && (
            <aside className="script-shot-col" aria-label="分镜对照">
              <div className="script-shot-col-head">
                <span>分镜（{plan.shots.length}）</span>
                <button type="button" className="story-btn xs quiet" onClick={onOpenBoard}>
                  查看分镜
                </button>
              </div>
              {plan.shots.map((shot, index) => {
                const linkedId = linked(shot.id)
                const media = resolveShotMedia(doc, shot, linkedId)
                const refStatus = shotRefStatus(shot, validChoiceIds, film)
                return (
                  <button
                    key={shot.id}
                    ref={litShotId === shot.id ? litRef : undefined}
                    type="button"
                    className={litShotId === shot.id ? 'script-shot-item lit' : 'script-shot-item'}
                    data-tip="定位原文"
                    onClick={() => locateQuote(shot)}
                  >
                    <div
                      className={`script-shot-thumb${media.kind === 'ref' ? ' ref' : ''}${media.url ? '' : refStatus.needsAttention ? ' missing' : ''}`}
                    >
                      {media.url ? (
                        <ShotThumbImage
                          key={media.url}
                          src={media.url}
                          alt={`镜头 ${shotDisplayNumber(shot, index)}`}
                          fallback="暂无封面"
                        />
                      ) : media.kind === 'linked-pending' ? (
                        <span className="story-thumb-empty">画布待生成</span>
                      ) : refStatus.needsAttention ? (
                        <icon.Alert />
                      ) : (
                        <span className="story-thumb-empty">暂无封面</span>
                      )}
                      {media.kind === 'ref' && <span className="script-ref-tag">参考图</span>}
                    </div>
                    <div className="script-shot-copy">
                      <div className="script-shot-top">
                        <span className="mono story-num">{shotDisplayNumber(shot, index)}</span>
                        {refStatus.needsAttention ? (
                          <span className="story-shot-state warn">{refStatus.label}</span>
                        ) : media.kind === 'linked' ? (
                          <span className="story-shot-state ok">已上画布</span>
                        ) : linkedId ? (
                          <span className="story-shot-state">画布待生成</span>
                        ) : refStatus.needsAttention ? (
                          <span className="story-shot-state warn">{refStatus.label}</span>
                        ) : shot.duration.trim() ? (
                          <span className="story-shot-state">{shot.duration.trim()}</span>
                        ) : null}
                      </div>
                      <p>{shot.action.trim() || shot.sound.trim() || '空白镜头'}</p>
                    </div>
                  </button>
                )
              })}
            </aside>
          )}
        </div>
      </div>
    </main>
  )
}
