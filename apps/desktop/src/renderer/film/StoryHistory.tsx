import { useState, type ComponentProps } from 'react'
import { activeEpisode, replaceEpisode, type Episode, type OpenFilm } from '@picreation/kernel/shared/film'
import { withLength } from '@picreation/kernel/shared/shotLength'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import type { StorySuggestion } from '@picreation/kernel/shared/storySuggestions'
import { SidePanel } from '../chrome/SidePanel'
import { newShot } from '../storyboard/draft'
import { readShots } from '../storyboard/plan'
import { useForms, useUnsent } from '../panels'
import type { Store } from '../store'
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
const sourceName = (by: string) => (by.startsWith('external:') ? '外部 Agent' : by)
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
    const { id: before, anchor: _anchor, ...copy } = shot
    // An agent proposes no length to hold a shot to, but may leave one as somebody set it.
    const held = story.shots.some((live) => live.id === before && live.held && live.duration === shot.duration)
    return { ...copy, id: newShot().id, imageIds: [...shot.imageIds], ...(anchor && { anchor }), ...(held && { held }) }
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

/** A button that saves. While it does (`busy`) it says so and keeps the focus, and the panel's others wait. */
function SaveButton({ busy, disabled, children, ...button }: ComponentProps<'button'> & { busy: boolean }) {
  return (
    <button type="button" {...button} disabled={disabled && !busy} aria-busy={busy || undefined}>
      {busy ? '正在保存' : children}
    </button>
  )
}

/**
 * The versions kept of the open episode's script, and the drafts to take shots from, in the side panel of 剧本. `story` is
 * the script as it stands on the page, which stays open to typing beside it: what is typed is saved before anything here
 * changes the episode, and `onSaving` has the page take no more until that is done, so neither writes over the other.
 */
export function StoryHistory({
  store,
  editor,
  story,
  readOnly,
  onSaving,
  onClose,
  onLocate,
}: {
  store: Store
  editor: FilmEditor
  story: StoryDraft
  readOnly: boolean
  onSaving(saving: boolean): void
  onClose(): void
  onLocate(start: number, end: number): void
}) {
  const episode = activeEpisode(editor.film)
  const suggestions = episode.suggestions ?? []
  const [name, setName] = useUnsent(store, `version name ${episode.id}`, '')
  const [pasted, setPasted] = useUnsent(store, `pasted drafts ${episode.id}`, '')
  const drafts = useForms<StorySuggestion>(store, `candidates ${episode.id}`)
  const draftShots = useForms<StoryShot>(store, `candidate shots ${episode.id}`)
  /** Candidate `item` as changed here, but for the shots of it that someone else took since. */
  const edited = (item: StorySuggestion): StorySuggestion => {
    const draft = drafts.filled(item.id, item)
    return { ...draft, shots: draft.shots.map((shot) => draftShots.filled(shot.id, shot)) }
  }
  const [active, setActive] = useState<string | null>(suggestions[0]?.id ?? null)
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(suggestions.slice(0, 1).flatMap((item) => edited(item).shots.map((shot) => shot.id))),
  )
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [compare, setCompare] = useState<string | null>(null)
  const [error, setError] = useState('')
  /** Which button's save is under way. */
  const [saving, setSaving] = useState('')
  const saved = suggestions.find((item) => item.id === active)
  const selected = saved && edited(saved)
  const changed = selected && (drafts.has(selected.id) || selected.shots.some((shot) => draftShots.has(shot.id)))
  const history = [...episode.history].sort((a, b) => b.created - a.created)
  const compared = history.find((item) => item.id === compare) ?? null
  const sourceRange = selected && exactRange(story, selected)
  const selectedShots = selected?.shots.filter((shot) => picked.has(shot.id)) ?? []
  const label = selected ? `${selected.title} · ${sourceName(selected.by)}` : '候选草稿'
  const dropDraft = ({ id, shots }: StorySuggestion) => {
    drafts.drop(id)
    draftShots.drop(...shots.map((shot) => shot.id))
  }
  /** Changes the episode as it is once what was typed here is saved, though the page has turned to another by then. */
  const change = async (make: (episode: Episode) => Episode) =>
    (await saveAll()).length === 0 &&
    editor.change((film: OpenFilm) => {
      const now = film.episodes.find(({ id }) => id === episode.id)
      return now ? replaceEpisode(film, make(now)) : film
    })
  /** What makes a `SaveButton` do `task`. */
  const saves = (button: string, task: () => Promise<unknown>) => ({
    busy: saving === button,
    onClick: async () => {
      if (saving) return
      setSaving(button)
      onSaving(true)
      try {
        await task()
      } finally {
        setSaving('')
        onSaving(false)
      }
    },
  })
  const setSuggestions = (make: (list: readonly StorySuggestion[]) => StorySuggestion[]) =>
    change((current) => ({ ...current, suggestions: make(current.suggestions ?? []) }))
  const saveSnapshot = async () => {
    if (readOnly) return
    const trimmed = name.trim()
    if (!trimmed) return setError('请输入版本名称')
    setError('')
    if (await change((current) => ({ ...current, history: [...current.history, backup(current.story, trimmed)] }))) setName('')
  }
  const restore = async (snapshot: (typeof history)[number]) => {
    if (readOnly) return
    const done = await change((current) => ({
      ...current,
      story: snapshot.story,
      history: [...current.history, backup(current.story)],
    }))
    if (done) setConfirm(null)
  }
  /** Shows `candidate`, all of its shots picked. */
  const show = (candidate: StorySuggestion | undefined) => {
    setActive(candidate?.id ?? null)
    setPicked(new Set(candidate?.shots.map((shot) => shot.id)))
  }
  const saveCandidate = async (draft: StorySuggestion) => {
    if (await setSuggestions((list) => list.map((item) => (item.id === draft.id ? edited(item) : item)))) dropDraft(draft)
  }
  /** `candidate` as `list` has it, changed as here: those of `shots` still in it, and the rest. */
  const split = (list: readonly StorySuggestion[], candidate: StorySuggestion, shots: readonly StoryShot[]) => {
    const now = edited(list.find((item) => item.id === candidate.id) ?? { ...candidate, shots: [] })
    const used = new Set(shots.map((shot) => shot.id))
    return { now, taken: now.shots.filter((shot) => used.has(shot.id)), rest: now.shots.filter((shot) => !used.has(shot.id)) }
  }
  /** Of `candidate`, now saved as changed here, only the shots `remaining` are left; with none, the next is shown. */
  const left = (candidate: StorySuggestion, remaining: readonly StoryShot[]) => {
    dropDraft(candidate)
    show(remaining.length ? { ...candidate, shots: [...remaining] } : keepShots(suggestions, candidate, []).map(edited)[0])
  }
  const apply = async (candidate: StorySuggestion, shots: StoryShot[], replace: boolean) => {
    if (readOnly || !shots.length) return setError('请至少选择一个镜头')
    let parts = split(suggestions, candidate, shots)
    const done = await change((current) => {
      const { story, suggestions: list = [] } = current
      parts = split(list, candidate, shots)
      if (!parts.taken.length) return current
      const accepted = cloneShots(story, parts.now, parts.taken)
      return {
        ...current,
        story: { ...story, shots: replace ? accepted : [...story.shots, ...accepted] },
        history: [...current.history, backup(story)],
        suggestions: keepShots(list, parts.now, parts.rest),
      }
    })
    if (!done) return
    setConfirm(null)
    if (parts.taken.length) left(candidate, parts.rest)
    else setError('所选镜头已不在候选中')
  }
  const ignoreShots = async (candidate: StorySuggestion, shots: readonly StoryShot[]) => {
    if (readOnly || !shots.length) return
    let parts = split(suggestions, candidate, shots)
    const done = await setSuggestions((list) => {
      parts = split(list, candidate, shots)
      return keepShots(list, parts.now, parts.rest)
    })
    if (done) left(candidate, parts.rest)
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
        shots: readShots(source).shots.map((shot) => newShot(shot)),
        notes: '',
      }))
      if (await setSuggestions((list) => [...list, ...next])) {
        show(next[0])
        setPasted('')
        setError('')
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '无法读取草稿')
    }
  }
  const updateDraft = (fields: Partial<StorySuggestion>) => saved && drafts.fill(saved.id, saved, fields)
  const toggleShot = (shot: string) =>
    setPicked((current) => {
      const next = new Set(current)
      if (next.has(shot)) next.delete(shot)
      else next.add(shot)
      return next
    })
  const parseDraft = () => {
    if (!selected) return
    try {
      const shots = readShots(selected.source).shots.map((shot) => newShot(shot))
      draftShots.drop(...selected.shots.map((shot) => shot.id))
      updateDraft({ shots })
      setPicked(new Set())
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '无法读取草稿')
    }
  }
  const settle = async (asked: NonNullable<Confirm>) => {
    if (asked.kind === 'restore') {
      const snapshot = history.find((item) => item.id === asked.id)
      if (snapshot) await restore(snapshot)
    } else {
      const candidate = suggestions.find((item) => item.id === asked.id)
      if (candidate) await apply(edited(candidate), asked.shots, asked.kind === 'stale' ? asked.replace : true)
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
      <button type="button" disabled={readOnly} onClick={() => setConfirm(null)}>
        取消
      </button>
      <SaveButton className="primary" disabled={readOnly} {...saves('confirm', () => settle(confirm))}>
        确认
      </SaveButton>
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
            <SaveButton disabled={readOnly} {...saves('version', saveSnapshot)}>
              保存
            </SaveButton>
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
          <SaveButton className="story-history-import" disabled={readOnly || !pasted.trim()} {...saves('import', addPasted)}>
            导入为候选
          </SaveButton>
          {suggestions.length === 0 ? (
            <p className="story-history-empty">候选会在外部 Agent 返回后出现在这里</p>
          ) : (
            <div className="story-history-candidates">
              {suggestions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`story-history-candidate${item.id === selected?.id ? ' active' : ''}`}
                  onClick={() => show(edited(item))}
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
        {selected && (
          <section className="story-history-detail" aria-label={label}>
            <div className="story-history-section-head">
              <strong>{label}</strong>
              <SaveButton
                disabled={readOnly || selectedShots.length === 0}
                {...saves('ignore', () => ignoreShots(selected, selectedShots))}
              >
                忽略已选
              </SaveButton>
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
                value={selected.title}
                disabled={readOnly}
                onChange={(event) => updateDraft({ title: event.target.value })}
              />
            </label>
            <label>
              说明
              <textarea
                aria-label="候选说明"
                value={selected.notes}
                disabled={readOnly}
                onChange={(event) => updateDraft({ notes: event.target.value })}
              />
            </label>
            <label>
              {external(selected) ? '原文' : '内容'}
              <textarea
                aria-label="候选内容"
                value={selected.source}
                disabled={readOnly}
                readOnly={external(selected)}
                onChange={(event) => {
                  if (!external(selected)) updateDraft({ source: event.target.value })
                }}
              />
            </label>
            <div className="story-history-actions">
              {!external(selected) && (
                <button type="button" disabled={readOnly} onClick={parseDraft}>
                  重新解析
                </button>
              )}
              {changed && (
                <>
                  <SaveButton disabled={readOnly} {...saves('candidate', () => saveCandidate(selected))}>
                    保存修改
                  </SaveButton>
                  <button
                    type="button"
                    disabled={readOnly}
                    onClick={() => {
                      dropDraft(selected)
                      show(saved)
                    }}
                  >
                    放弃修改
                  </button>
                </>
              )}
            </div>
            <div className="story-history-shots">
              {selected.shots.map((shot, index) => (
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
                    onChange={(event) => draftShots.fill(shot.id, shot, { action: event.target.value })}
                  />
                  <div className="story-history-shot-options">
                    <input
                      aria-label={`候选镜头 ${index + 1} 时长`}
                      value={shot.duration}
                      disabled={readOnly}
                      placeholder="时长"
                      onChange={(event) => {
                        const { duration, held } = withLength(shot, event.target.value)
                        draftShots.fill(shot.id, shot, { duration, held })
                      }}
                    />
                    <input
                      aria-label={`候选镜头 ${index + 1} 声音`}
                      value={shot.sound}
                      disabled={readOnly}
                      placeholder="声音"
                      onChange={(event) => draftShots.fill(shot.id, shot, { sound: event.target.value })}
                    />
                  </div>
                </article>
              ))}
            </div>
            <div className="story-history-apply">
              <SaveButton
                disabled={readOnly || selectedShots.length === 0}
                {...saves('append', async () => {
                  if (!sourceRange) return setConfirm({ kind: 'stale', id: selected.id, shots: selectedShots, replace: false })
                  await apply(selected, selectedShots, false)
                })}
              >
                追加 {selectedShots.length} 镜
              </SaveButton>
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
