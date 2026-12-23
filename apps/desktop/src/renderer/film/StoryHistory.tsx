import { useState } from 'react'
import { activeEpisode, replaceEpisode, type Episode, type OpenFilm } from '@picreation/kernel/shared/film'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import type { StorySuggestion } from '@picreation/kernel/shared/storySuggestions'
import { SidePanel } from '../chrome/SidePanel'
import { newShot } from '../storyboard/draft'
import { readShots } from '../storyboard/plan'
import { saveAll } from '../unsaved'
import type { FilmEditor } from './project'
import './storyHistory.css'

type Confirm =
  | { kind: 'restore'; id: string }
  | { kind: 'replace'; id: string; shots: StoryShot[] }
  | { kind: 'stale'; id: string; shots: StoryShot[]; replace: boolean }
  | null

const stamp = () => new Date().toLocaleString('zh-CN', { hour: '2-digit', minute: '2-digit', month: 'numeric', day: 'numeric' })
const id = () => globalThis.crypto?.randomUUID?.() ?? `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`
const sourceName = (by: string) => (by.startsWith('external:') ? '外部助手' : by)
const external = (suggestion: StorySuggestion) => suggestion.by.startsWith('external:')
const exactRange = (story: StoryDraft, suggestion: StorySuggestion) => {
  if (suggestion.anchor && story.script.slice(suggestion.anchor.start, suggestion.anchor.end) === suggestion.source)
    return suggestion.anchor
  const start = suggestion.source ? story.script.indexOf(suggestion.source) : -1
  return start < 0 ? undefined : { start, end: start + suggestion.source.length }
}
const cloneShots = (story: StoryDraft, suggestion: StorySuggestion, shots: readonly StoryShot[]) => {
  const range = exactRange(story, suggestion)
  let from = 0
  return shots.map((shot) => {
    const local = shot.source ? suggestion.source.indexOf(shot.source, from) : -1
    const anchor =
      range && local >= 0 && story.script.slice(range.start + local, range.start + local + shot.source.length) === shot.source
        ? { start: range.start + local, end: range.start + local + shot.source.length }
        : undefined
    if (local >= 0) from = local + shot.source.length
    const { id: _id, anchor: _anchor, ...copy } = shot
    return { ...copy, id: newShot().id, imageIds: [...shot.imageIds], ...(anchor ? { anchor } : {}) }
  })
}
const backup = (story: StoryDraft, name = `自动备份 ${stamp()}`) => ({ id: id(), name, created: Date.now(), story })
/** Of draft `from`, only `shots` are left; a draft with none left goes. */
const keepShots = (list: readonly StorySuggestion[], from: StorySuggestion, shots: readonly StoryShot[]) =>
  shots.length
    ? list.map((item) => (item.id === from.id ? { ...from, shots: [...shots] } : item))
    : list.filter((item) => item.id !== from.id)
const paragraphs = (value: string) =>
  value
    .split(/\n\s*\n/u)
    .map((item) => item.trim())
    .filter(Boolean)
const changedParagraphs = (before: string, after: string) => {
  const previous = paragraphs(before)
  const current = paragraphs(after)
  return Array.from({ length: Math.max(previous.length, current.length) }, (_, index) => ({
    before: previous[index] ?? '',
    after: current[index] ?? '',
  })).filter((item) => item.before !== item.after)
}

/**
 * The versions kept of the open episode's script, and the drafts to take shots from, in the side panel of 剧本. `story` is
 * the script as it stands on the page, which stays open to typing beside it: what is typed is saved before anything here
 * changes the episode, so neither writes over the other.
 */
export function StoryHistory({
  editor,
  story,
  readOnly,
  onClose,
  onLocate,
}: {
  editor: FilmEditor
  story: StoryDraft
  readOnly: boolean
  onClose(): void
  onLocate(start: number, end: number): void
}) {
  const episode = activeEpisode(editor.film)
  const suggestions = episode.suggestions ?? []
  const [name, setName] = useState('')
  const [active, setActive] = useState<string | null>(suggestions[0]?.id ?? null)
  const [draft, setDraft] = useState<StorySuggestion | null>(null)
  const [picked, setPicked] = useState<Set<string>>(() => new Set(suggestions[0]?.shots.map((shot) => shot.id)))
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [compare, setCompare] = useState<string | null>(null)
  const [pasted, setPasted] = useState('')
  const [error, setError] = useState('')
  const saved = suggestions.find((item) => item.id === active) ?? null
  const selected = draft?.id === active && saved ? draft : saved
  const history = [...episode.history].sort((a, b) => b.created - a.created)
  const compared = history.find((item) => item.id === compare) ?? null
  const sourceRange = selected && exactRange(story, selected)
  const selectedShots = selected?.shots.filter((shot) => picked.has(shot.id)) ?? []
  const label = selected ? `${selected.title} · ${sourceName(selected.by)}` : '候选草稿'
  const change = async (make: (episode: Episode) => Episode) =>
    (await saveAll()).length === 0 && editor.change((film: OpenFilm) => replaceEpisode(film, make(activeEpisode(film))))
  const setSuggestions = (make: (list: readonly StorySuggestion[]) => StorySuggestion[]) =>
    change((current) => ({ ...current, suggestions: make(current.suggestions ?? []) }))
  const saveSnapshot = async () => {
    if (readOnly) return
    const trimmed = name.trim()
    if (!trimmed) return setError('请输入版本名称')
    setError('')
    if (await change((current) => ({ ...current, history: [...current.history, backup(story, trimmed)] }))) setName('')
  }
  const restore = async (snapshot: (typeof history)[number]) => {
    if (readOnly) return
    if (await change((current) => ({ ...current, story: snapshot.story, history: [...current.history, backup(story)] }))) setConfirm(null)
  }
  const saveCandidate = async () => {
    if (!draft) return
    if (await setSuggestions((list) => list.map((item) => (item.id === draft.id ? draft : item)))) setDraft(null)
  }
  const keepRemaining = (candidate: StorySuggestion, shots: readonly StoryShot[]) => {
    const used = new Set(shots.map((shot) => shot.id))
    return candidate.shots.filter((shot) => !used.has(shot.id))
  }
  const apply = async (candidate: StorySuggestion, shots: StoryShot[], replace: boolean) => {
    if (readOnly || !shots.length) return setError('请至少选择一个镜头')
    const remaining = keepRemaining(candidate, shots)
    const accepted = cloneShots(story, candidate, shots)
    const done = await change((current) => ({
      ...current,
      story: { ...story, shots: replace ? accepted : [...story.shots, ...accepted] },
      history: [...current.history, backup(story)],
      suggestions: keepShots(current.suggestions ?? [], candidate, remaining),
    }))
    if (done) {
      setActive(remaining.length ? candidate.id : (keepShots(suggestions, candidate, [])[0]?.id ?? null))
      setDraft(remaining.length ? { ...candidate, shots: remaining } : null)
      setPicked(new Set(remaining.map((shot) => shot.id)))
      setConfirm(null)
    }
  }
  const ignoreShots = async (candidate: StorySuggestion, shots: readonly StoryShot[]) => {
    if (readOnly || !shots.length) return
    const remaining = keepRemaining(candidate, shots)
    if (await setSuggestions((list) => keepShots(list, candidate, remaining))) {
      setActive(remaining.length ? candidate.id : (keepShots(suggestions, candidate, [])[0]?.id ?? null))
      setDraft(remaining.length ? { ...candidate, shots: remaining } : null)
      setPicked(new Set(remaining.map((shot) => shot.id)))
    }
  }
  const addPasted = async () => {
    if (readOnly || !pasted.trim()) return
    try {
      const chunks = pasted
        .split(/\n\s*(?:---+|===+)\s*\n/)
        .map((item) => item.trim())
        .filter(Boolean)
      const next = chunks.map((source, index): StorySuggestion => ({
        id: id(),
        // They list in the order they were made, which is the order of the text.
        created: Date.now() + index,
        by: '导入',
        title: `导入草稿 ${index + 1}`,
        source,
        shots: readShots(source).map((shot) => newShot(shot)),
        notes: '',
      }))
      if (await setSuggestions((list) => [...list, ...next])) {
        setActive(next[0]?.id ?? null)
        setPasted('')
        setError('')
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '无法读取草稿')
    }
  }
  const editing = selected && draft?.id === selected.id ? draft : selected
  const updateDraft = (patch: Partial<StorySuggestion>) => setDraft({ ...(editing ?? selected!), ...patch })
  const updateDraftShot = (shotId: string, patch: Partial<StoryShot>) => {
    if (!editing) return
    updateDraft({ shots: editing.shots.map((shot) => (shot.id === shotId ? { ...shot, ...patch } : shot)) })
  }
  const toggleShot = (shot: string) =>
    setPicked((current) => {
      const next = new Set(current)
      if (next.has(shot)) next.delete(shot)
      else next.add(shot)
      return next
    })
  const parseDraft = () => {
    if (!editing) return
    try {
      updateDraft({ shots: readShots(editing.source).map((shot) => newShot(shot)) })
      setPicked(new Set())
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '无法读取草稿')
    }
  }
  const settle = (asked: NonNullable<Confirm>) => {
    if (asked.kind === 'restore') {
      const snapshot = history.find((item) => item.id === asked.id)
      if (snapshot) void restore(snapshot)
    } else {
      const candidate = selected?.id === asked.id ? selected : suggestions.find((item) => item.id === asked.id)
      if (candidate) void apply(candidate, asked.shots, asked.kind === 'stale' ? asked.replace : true)
    }
  }
  // What it asks or could not do stands in the foot, in sight wherever the list above is scrolled to.
  const foot = confirm ? (
    <span role="alert">
      {confirm.kind === 'restore' ? '恢复前会保存当前剧本。' : confirm.kind === 'stale' ? '原文已改，仍要采纳？' : '替换前会保存当前剧本。'}
    </span>
  ) : (
    error && (
      <span className="story-history-error" role="alert">
        {error}
      </span>
    )
  )
  const action = confirm && (
    <div className="story-history-confirm">
      <button type="button" onClick={() => setConfirm(null)}>
        取消
      </button>
      <button type="button" className="primary" onClick={() => settle(confirm)}>
        确认
      </button>
    </div>
  )
  return (
    <SidePanel label="版本与建议" name="版本与建议" close={onClose} foot={foot} action={action}>
      <div className="story-history">
        <section className="story-history-section">
          <div className="story-history-row">
            <label htmlFor="snapshot-name">保存版本</label>
            <input
              id="snapshot-name"
              value={name}
              disabled={readOnly}
              placeholder="例如 第一版"
              onChange={(event) => setName(event.target.value)}
            />
            <button type="button" disabled={readOnly} onClick={() => void saveSnapshot()}>
              保存
            </button>
          </div>
          {history.length === 0 ? (
            <p className="story-history-empty">还没有保存版本</p>
          ) : (
            <ol className="story-history-list">
              {history.map((item) => (
                <li key={item.id}>
                  <div className="story-history-version-row">
                    <button
                      type="button"
                      className="story-history-version"
                      aria-label={`查看 ${item.name}`}
                      aria-expanded={compared?.id === item.id}
                      onClick={() => setCompare((current) => (current === item.id ? null : item.id))}
                    >
                      <b>{item.name}</b>
                      <small>
                        {stampAt(item.created)} · {item.story.shots.length} 镜
                      </small>
                    </button>
                    <button
                      type="button"
                      className="story-history-restore"
                      disabled={readOnly}
                      onClick={() => setConfirm({ kind: 'restore', id: item.id })}
                    >
                      恢复
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          )}
          {compared && (
            <section className="story-history-compare" aria-label="版本对照">
              <div className="story-history-section-head">
                <strong>版本对照</strong>
                <button type="button" onClick={() => setCompare(null)}>
                  收起
                </button>
              </div>
              <div className="story-history-compare-meta">
                <span>旧稿 {compared.story.shots.length} 镜</span>
                <span>当前 {story.shots.length} 镜</span>
              </div>
              <div className="story-history-compare-text">
                <article>
                  <small>旧稿</small>
                  <pre>{compared.story.script || '（无正文）'}</pre>
                </article>
                <article>
                  <small>当前</small>
                  <pre>{story.script || '（无正文）'}</pre>
                </article>
              </div>
              <div className="story-history-changes" aria-label="变化段落">
                <small>变化 {changedParagraphs(compared.story.script, story.script).length} 段</small>
                {changedParagraphs(compared.story.script, story.script).map((item, index) => (
                  <div key={index}>
                    <span>{item.before || '（无）'}</span>
                    <span>{item.after || '（无）'}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </section>
        <section className="story-history-section story-history-suggestions">
          <div className="story-history-section-head">
            <strong>候选草稿</strong>
            <span>{suggestions.length}</span>
          </div>
          <textarea
            aria-label="导入候选草稿"
            disabled={readOnly}
            value={pasted}
            placeholder="粘贴剧本或分镜表。用 --- 分隔多份草稿。"
            onChange={(event) => setPasted(event.target.value)}
          />
          <button type="button" className="story-history-import" disabled={readOnly || !pasted.trim()} onClick={() => void addPasted()}>
            导入为候选
          </button>
          {suggestions.length === 0 ? (
            <p className="story-history-empty">候选会在外部助手返回后出现在这里</p>
          ) : (
            <div className="story-history-candidates">
              {suggestions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`story-history-candidate${item.id === selected?.id ? ' active' : ''}`}
                  onClick={() => {
                    setActive(item.id)
                    setDraft(null)
                    setPicked(new Set(item.shots.map((shot) => shot.id)))
                  }}
                >
                  <b>{item.title}</b>
                  <small>
                    {sourceName(item.by)} · {stampAt(item.created)} · {item.shots.length} 镜
                  </small>
                </button>
              ))}
            </div>
          )}
        </section>
        {selected && editing && (
          <section className="story-history-detail" aria-label={label}>
            <div className="story-history-section-head">
              <strong>{label}</strong>
              <button
                type="button"
                disabled={readOnly || selectedShots.length === 0}
                onClick={() => void ignoreShots(editing, selectedShots)}
              >
                忽略已选
              </button>
            </div>
            <div className="story-history-source">
              <span>{sourceRange ? `原文 ${sourceRange.start + 1}–${sourceRange.end}` : '原文已修改'}</span>
              {sourceRange && (
                <button type="button" onClick={() => onLocate(sourceRange.start, sourceRange.end)}>
                  定位
                </button>
              )}
            </div>
            <label>
              名称
              <input
                aria-label="候选名称"
                value={editing.title}
                disabled={readOnly}
                onChange={(event) => updateDraft({ title: event.target.value })}
              />
            </label>
            <label>
              说明
              <textarea
                aria-label="候选说明"
                value={editing.notes}
                disabled={readOnly}
                onChange={(event) => updateDraft({ notes: event.target.value })}
              />
            </label>
            <label>
              {external(editing) ? '原文' : '内容'}
              <textarea
                aria-label="候选内容"
                value={editing.source}
                disabled={readOnly}
                readOnly={external(editing)}
                onChange={(event) => {
                  if (!external(editing)) updateDraft({ source: event.target.value })
                }}
              />
            </label>
            <div className="story-history-actions">
              {!external(editing) && (
                <button type="button" disabled={readOnly} onClick={parseDraft}>
                  重新解析
                </button>
              )}
              {draft && (
                <button type="button" disabled={readOnly} onClick={() => void saveCandidate()}>
                  保存修改
                </button>
              )}
            </div>
            <div className="story-history-shots">
              {editing.shots.map((shot, index) => (
                <article key={shot.id} className="story-history-shot">
                  <label className="story-history-shot-head">
                    <input
                      type="checkbox"
                      aria-label={`选择候选镜头 ${index + 1}`}
                      checked={picked.has(shot.id)}
                      disabled={readOnly}
                      onChange={() => toggleShot(shot.id)}
                    />
                    <span>镜头 {shot.number || index + 1}</span>
                    <b>{[shot.size, shot.camera].filter(Boolean).join(' · ')}</b>
                  </label>
                  <input
                    aria-label={`候选镜头 ${index + 1} 画面`}
                    value={shot.action}
                    disabled={readOnly}
                    placeholder="画面"
                    onChange={(event) => updateDraftShot(shot.id, { action: event.target.value })}
                  />
                  <div className="story-history-shot-options">
                    <input
                      aria-label={`候选镜头 ${index + 1} 时长`}
                      value={shot.duration}
                      disabled={readOnly}
                      placeholder="时长"
                      onChange={(event) => updateDraftShot(shot.id, { duration: event.target.value })}
                    />
                    <input
                      aria-label={`候选镜头 ${index + 1} 声音`}
                      value={shot.sound}
                      disabled={readOnly}
                      placeholder="声音"
                      onChange={(event) => updateDraftShot(shot.id, { sound: event.target.value })}
                    />
                  </div>
                </article>
              ))}
            </div>
            <div className="story-history-apply">
              <button
                type="button"
                disabled={readOnly || selectedShots.length === 0}
                onClick={() => {
                  if (!selected || !selectedShots.length) return setError('请至少选择一个镜头')
                  if (!sourceRange) return setConfirm({ kind: 'stale', id: selected.id, shots: selectedShots, replace: false })
                  void apply(selected, selectedShots, false)
                }}
              >
                追加 {selectedShots.length} 镜
              </button>
              <button
                type="button"
                disabled={readOnly || selectedShots.length === 0}
                onClick={() => {
                  if (!selected || !selectedShots.length) return setError('请至少选择一个镜头')
                  setConfirm(
                    sourceRange
                      ? { kind: 'replace', id: selected.id, shots: selectedShots }
                      : { kind: 'stale', id: selected.id, shots: selectedShots, replace: true },
                  )
                }}
              >
                替换分镜
              </button>
            </div>
          </section>
        )}
      </div>
    </SidePanel>
  )
}

function stampAt(created: number) {
  return new Date(created).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
