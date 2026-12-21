import { useState } from 'react'
import { activeEpisode, replaceEpisode, type Film } from '@picreation/kernel/shared/film'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import type { StorySuggestion } from '@picreation/kernel/shared/storySuggestions'
import { newShot } from '../storyboard/draft'
import { readShots } from '../storyboard/plan'
import './storyHistory.css'

type EpisodeWithSuggestions = ReturnType<typeof activeEpisode>
type Confirm =
  | { kind: 'restore'; id: string }
  | { kind: 'replace'; id: string; shots: StoryShot[] }
  | { kind: 'stale'; id: string; shots: StoryShot[]; replace: boolean }
  | null

const stamp = () => new Date().toLocaleString('zh-CN', { hour: '2-digit', minute: '2-digit', month: 'numeric', day: 'numeric' })
const id = () => globalThis.crypto?.randomUUID?.() ?? `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`
const cloneShots = (shots: readonly StoryShot[]) => shots.map(({ id: _id, imageIds: _images, ...shot }) => newShot(shot))
const exactRange = (story: StoryDraft, suggestion: StorySuggestion) => {
  if (suggestion.anchor && story.script.slice(suggestion.anchor.start, suggestion.anchor.end) === suggestion.source)
    return suggestion.anchor
  const start = suggestion.source ? story.script.indexOf(suggestion.source) : -1
  return start < 0 ? undefined : { start, end: start + suggestion.source.length }
}
const backup = (story: StoryDraft, name = `自动备份 ${stamp()}`) => ({ id: id(), name, created: Date.now(), story })
const withEpisode = (film: Film, change: (episode: EpisodeWithSuggestions) => EpisodeWithSuggestions) =>
  replaceEpisode(film, change(activeEpisode(film)))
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

export function StoryHistory({
  film,
  story,
  readOnly,
  onChange,
  onClose,
  onLocate,
}: {
  film: Film
  story: StoryDraft
  readOnly: boolean
  onChange(film: Film, story?: StoryDraft): Promise<boolean>
  onClose(): void
  onLocate(start: number, end: number): void
}) {
  const episode = activeEpisode(film)
  const suggestions = episode.suggestions ?? []
  const [name, setName] = useState('')
  const [active, setActive] = useState<string | null>(suggestions[0]?.id ?? null)
  const [draft, setDraft] = useState<StorySuggestion | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [compare, setCompare] = useState<string | null>(null)
  const [pasted, setPasted] = useState('')
  const [error, setError] = useState('')
  const selected = draft ?? suggestions.find((item) => item.id === active) ?? null
  const history = [...episode.history].sort((a, b) => b.created - a.created)
  const compared = history.find((item) => item.id === compare) ?? null
  const sourceRange = selected && exactRange(story, selected)
  const selectedShots = selected?.shots.filter((shot) => picked.size === 0 || picked.has(shot.id)) ?? []
  const label = selected ? `${selected.title} · ${selected.by}` : '候选草稿'
  const setSuggestions = async (next: StorySuggestion[]) => onChange(withEpisode(film, (current) => ({ ...current, suggestions: next })))
  const saveSnapshot = async () => {
    if (readOnly) return
    const trimmed = name.trim()
    if (!trimmed) return setError('请输入版本名称')
    setError('')
    const next = withEpisode(film, (current) => ({ ...current, history: [...current.history, backup(story, trimmed)] }))
    if (await onChange(next)) setName('')
  }
  const restore = async (snapshot: (typeof history)[number]) => {
    if (readOnly) return
    const next = withEpisode(film, (current) => ({ ...current, history: [...current.history, backup(story)] }))
    if (await onChange(next, snapshot.story)) setConfirm(null)
  }
  const saveCandidate = async () => {
    if (!draft) return
    const next = suggestions.map((item) => (item.id === draft.id ? draft : item))
    if (await setSuggestions(next)) setDraft(null)
  }
  const apply = async (candidate: StorySuggestion, shots: StoryShot[], replace: boolean) => {
    if (readOnly || !shots.length) return setError('请至少选择一个镜头')
    const nextStory = { ...story, shots: replace ? cloneShots(shots) : [...story.shots, ...cloneShots(shots)] }
    const nextSuggestions = suggestions.filter((item) => item.id !== candidate.id)
    const nextFilm = withEpisode(film, (current) => ({
      ...current,
      history: [...current.history, backup(story)],
      suggestions: nextSuggestions,
    }))
    if (await onChange(nextFilm, nextStory)) {
      setActive(nextSuggestions[0]?.id ?? null)
      setDraft(null)
      setPicked(new Set())
      setConfirm(null)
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
        created: Date.now(),
        by: '导入',
        title: `导入草稿 ${index + 1}`,
        source,
        shots: readShots(source).map((shot) => newShot(shot)),
        notes: '',
      }))
      if (await setSuggestions([...suggestions, ...next])) {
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
  return (
    <aside className="story-history" aria-label="剧本版本与候选" aria-modal="true" role="dialog">
      <header className="story-history-head">
        <div>
          <strong>剧本版本</strong>
          <span>{episode.name}</span>
        </div>
        <button type="button" aria-label="关闭版本与候选" onClick={onClose}>
          关闭
        </button>
      </header>
      {error && (
        <div className="story-history-error" role="alert">
          {error}
        </div>
      )}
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
                  setPicked(new Set())
                }}
              >
                <b>{item.title}</b>
                <small>
                  {item.by} · {stampAt(item.created)} · {item.shots.length} 镜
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
              disabled={readOnly}
              onClick={() => void setSuggestions(suggestions.filter((item) => item.id !== selected.id))}
            >
              忽略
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
            内容
            <textarea
              aria-label="候选内容"
              value={editing.source}
              disabled={readOnly}
              onChange={(event) => updateDraft({ source: event.target.value })}
            />
          </label>
          <div className="story-history-actions">
            <button type="button" disabled={readOnly} onClick={parseDraft}>
              重新解析
            </button>
            {draft && (
              <button type="button" disabled={readOnly} onClick={() => void saveCandidate()}>
                保存修改
              </button>
            )}
          </div>
          <div className="story-history-shots">
            {editing.shots.map((shot, index) => (
              <label key={shot.id}>
                <input
                  type="checkbox"
                  checked={picked.size === 0 || picked.has(shot.id)}
                  disabled={readOnly}
                  onChange={() => toggleShot(shot.id)}
                />
                <span>{shot.number || index + 1}</span>
                <b>{shot.action || shot.source || shot.sound || '空镜头'}</b>
              </label>
            ))}
          </div>
          <div className="story-history-apply">
            <button
              type="button"
              disabled={readOnly}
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
              disabled={readOnly}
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
      {confirm && (
        <div className="story-history-confirm" role="alert">
          <p>
            {confirm.kind === 'restore'
              ? '恢复前会保存当前剧本。'
              : confirm.kind === 'stale'
                ? '原文已改，仍要采纳？'
                : '替换前会保存当前剧本。'}
          </p>
          <button type="button" onClick={() => setConfirm(null)}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              if (confirm.kind === 'restore') {
                const snapshot = history.find((item) => item.id === confirm.id)
                if (snapshot) void restore(snapshot)
              } else {
                const candidate = selected?.id === confirm.id ? selected : suggestions.find((item) => item.id === confirm.id)
                if (candidate) void apply(candidate, confirm.shots, confirm.kind === 'stale' ? confirm.replace : true)
              }
            }}
          >
            确认
          </button>
        </div>
      )}
    </aside>
  )
}

function stampAt(created: number) {
  return new Date(created).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
