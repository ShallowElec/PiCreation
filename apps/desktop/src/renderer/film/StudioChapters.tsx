import { equal } from '@picreation/core'
import { filmId, type Episode, type Film } from '@picreation/kernel/shared/film'
import type { Chapter, FilmRange } from '@picreation/kernel/shared/productionFields'
import type { TemplatesOp } from '@picreation/kernel/shared/templates'
import { endOf, filmLength, playedCut, type PlayedCut, type StoredCut } from '@picreation/kernel/shared/timeline'
import { useLayoutEffect, useMemo, useState } from 'react'
import { timecode } from './assemble'
import { soundName } from '@picreation/kernel/shared/clipProperties'
import type { StudioTab } from './productionJob'

type View = Pick<
  StudioTab,
  'cut' | 'episode' | 'selectedIds' | 'frame' | 'range' | 'onSeek' | 'onRange' | 'onZoom' | 'readOnly' | 'busy' | 'blocked' | 'propose'
> & {
  editor: { film: Film; closed: ReadonlySet<string> }
}
type Part = TemplatesOp['part']
type Action = TemplatesOp['action']
const kinds = { chapter: '章节', marker: '标记' }
const parts: Record<Part, string> = {
  intro: '片头',
  outro: '片尾',
  subtitles: '字幕样式',
  titles: '标题与字幕片段',
  cast: '角色配音',
  sound: '声音片段',
}
const actions: Record<Action, string> = { apply: '建立联动', update: '同步更新', unlink: '解除联动' }
const scopeOf = (entry: Chapter) => ({ start: entry.start, end: endOf(entry) })
const span = ({ start, end }: FilmRange, fps: number) => `${timecode(start, fps)} – ${timecode(end - 1, fps)} · ${end - start} 帧`

export function StudioChapters(view: View) {
  const { cut, episode } = view
  const played = useMemo(() => playedCut(cut), [cut])
  const key = `${episode.id}/${cut.id}/${cut.fps}`
  return (
    <>
      <ChapterIndex key={key} view={view} played={played} />
      <Templates key={`templates/${key}`} view={view} played={played} />
    </>
  )
}

function ChapterIndex({ view, played }: { view: View; played: PlayedCut }) {
  const { cut, frame, range, episode, busy, readOnly, onSeek, onRange, onZoom, propose } = view
  const [chosen, setChosen] = useState<string>()
  const [editing, setEditing] = useState<{ entry?: Chapter; kind: Chapter['kind']; scope: FilmRange }>()
  const length = useMemo(() => filmLength(played), [played])
  const entries = useMemo(() => (cut.chapters ?? []).toSorted((a, b) => a.start - b.start || b.frames - a.frames), [cut.chapters])
  const scenes = useMemo(() => {
    const named = new Set(episode.story.shots.filter((shot) => shot.scene.trim()).map((shot) => shot.id))
    return played.clips.some((clip) => clip.shotId && named.has(clip.shotId))
  }, [episode.story.shots, played.clips])
  const options = useMemo(
    () =>
      entries.map((entry) => (
        <option key={entry.id} value={entry.id}>
          {timecode(entry.start, cut.fps)} · {kinds[entry.kind]} · {entry.name}
        </option>
      )),
    [entries, cut.fps],
  )
  const marked = useMemo(
    () => range && entries.find((entry) => entry.start === range.start && endOf(entry) === range.end),
    [entries, range],
  )
  // A jump on the strip follows its chapter. Setting I or O inside it must not switch the chapter being trimmed.
  useLayoutEffect(() => {
    if (marked) setChosen(marked.id)
  }, [marked])
  const current =
    entries.find((entry) => entry.id === chosen) ??
    marked ??
    entries.find((entry) => entry.start <= frame && frame < endOf(entry)) ??
    entries[0]
  const disabled = busy || readOnly || !!view.blocked
  const outside = !!current && endOf(current) > length
  const add = (kind: Chapter['kind']) => {
    const next = entries.find((item) => item.kind === 'chapter' && item.start > frame)
    const scope = kind === 'marker' ? { start: frame, end: frame + 1 } : (range ?? { start: frame, end: next?.start ?? length })
    setEditing({ kind, scope })
  }
  const kept = current && range && !outside && range.start >= current.start && range.end <= endOf(current) ? range : undefined
  const removed = current && kept ? current.frames - (kept.end - kept.start) : 0
  return (
    <details className="studio-section" open>
      <summary>章节与标记 · {entries.length}</summary>
      {editing ? (
        <ChapterEditor
          {...editing}
          view={view}
          length={length}
          entries={entries}
          close={(id) => {
            if (id) setChosen(id)
            setEditing(undefined)
          }}
        />
      ) : (
        <>
          {!length ? (
            <p>时间线为空，请先添加画面、声音或文字。</p>
          ) : (
            <>
              <p className="studio-note">
                {range ? `入出点 · ${span(range, cut.fps)}` : `播放头 · ${timecode(frame, cut.fps)} · 用 I / O 选段`}
              </p>
              <div className="studio-row">
                <button type="button" disabled={disabled} onClick={() => add('chapter')}>
                  新建章节
                </button>
                <button type="button" disabled={disabled} onClick={() => add('marker')}>
                  新建标记
                </button>
                <button
                  type="button"
                  disabled={disabled || !scenes}
                  data-tip={scenes ? '按相邻分镜的场景补齐章节，不覆盖已有章节' : '请先在对应分镜中填写场景'}
                  onClick={() => propose({ type: 'chapters', action: 'extract' })}
                >
                  按场景提取
                </button>
              </div>
            </>
          )}
          {current && (
            <>
              <select
                aria-label="章节和标记"
                value={current.id}
                disabled={busy}
                onChange={(e) => {
                  const item = entries.find((one) => one.id === e.currentTarget.value)!
                  setChosen(item.id)
                  if (endOf(item) <= length) onSeek(item.start)
                }}
              >
                {options}
              </select>
              {outside ? (
                <p className="studio-error">范围已超出片尾，请修改或移除。</p>
              ) : (
                <p>
                  <time>{span(scopeOf(current), cut.fps)}</time>
                </p>
              )}
              <div className="studio-row">
                <button type="button" disabled={busy || outside} onClick={() => onSeek(current.start)}>
                  定位
                </button>
                <button type="button" disabled={busy || outside} onClick={() => onRange(scopeOf(current))}>
                  设为入出点
                </button>
                <button
                  type="button"
                  disabled={busy || outside}
                  onClick={() => {
                    const scope = scopeOf(current)
                    onSeek(scope.start)
                    onRange(scope)
                    onZoom(scope)
                  }}
                >
                  聚焦选段
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setEditing({ entry: current, kind: current.kind, scope: scopeOf(current) })}
                >
                  修改
                </button>
              </div>
              {current.kind === 'chapter' && !outside && (
                <>
                  <p className="studio-note">
                    {removed
                      ? `保留本章入出点内的画面，剪去两端共 ${removed} 帧。所有轨道和后续章节随之移动。`
                      : '在本章内用 I / O 标出要保留的部分，可剪去两端。'}
                  </p>
                  <button
                    type="button"
                    disabled={disabled || !removed}
                    onClick={() => kept && propose({ type: 'chapters', action: 'trim', id: current.id, ...kept })}
                  >
                    预览修剪本章
                  </button>
                </>
              )}
            </>
          )}
        </>
      )}
    </details>
  )
}

function ChapterEditor({
  view,
  entry,
  entries,
  length,
  kind: initial,
  scope,
  close,
}: {
  view: View
  entry?: Chapter
  entries: Chapter[]
  length: number
  kind: Chapter['kind']
  scope: FilmRange
  close(id?: string): void
}) {
  const { busy, readOnly, propose, range, frame, cut } = view
  const [kind, setKind] = useState(initial)
  const [name, setName] = useState(entry?.name ?? '')
  const [first, setFirst] = useState(String(scope.start))
  const [last, setLast] = useState(String(scope.end - 1))
  const start = Number(first)
  const end = Number(last) + 1
  const change = { kind, name: name.trim(), start, frames: end - start }
  const [submitted, setSubmitted] = useState<typeof change | 'remove'>()
  const stored = entry && entries.find((one) => one.id === entry.id)
  const match = entries.find((one) => one.name === change.name && one.kind === kind && one.start === start && endOf(one) === end)
  const stale = entry && !equal(entry, stored)
  const accepted = submitted && submitted !== 'remove' && equal(submitted, change) ? match : undefined
  const disabled = busy || readOnly || !!view.blocked || !!stale
  // The host keeps drafts mounted behind previews. Close only when the accepted result has reached the cut.
  useLayoutEffect(() => {
    if (busy) return
    if (submitted === 'remove' && !stored) close()
    if (accepted && (!entry || accepted.id === entry.id)) close(accepted.id)
  }, [busy, submitted, stored, accepted, entry, close])
  const error = stale
    ? '章节或标记已变更，请返回后重新选择。'
    : !first || !last || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > length
      ? `请选择第 0 至 ${Math.max(0, length - 1)} 帧内的有效范围。`
      : match && match.id !== entry?.id
        ? `同一范围已有同名${kinds[kind]}。`
        : kind === 'chapter' &&
            entries.some((one) => one.id !== entry?.id && one.kind === 'chapter' && one.start < end && endOf(one) > start)
          ? '章节不能重叠，请调整范围或改为标记。'
          : ''
  const unchanged = match && match.id === entry?.id
  const preview = () => {
    setSubmitted(change)
    propose(entry ? { type: 'chapters', action: 'update', id: entry.id, ...change } : { type: 'chapters', action: 'add', ...change })
  }
  return (
    <>
      <label>
        类型
        <select
          aria-label="章节类型"
          disabled={disabled}
          value={kind}
          onChange={(e) => setKind(e.currentTarget.value === 'chapter' ? 'chapter' : 'marker')}
        >
          <option value="chapter">章节</option>
          <option value="marker">标记</option>
        </select>
      </label>
      <label>
        名称
        <input
          aria-label="章节或标记名称"
          maxLength={128}
          disabled={disabled}
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
        />
      </label>
      <div className="studio-grid">
        <label>
          起始帧
          <input
            aria-label="起始帧"
            type="number"
            min={0}
            max={length - 1}
            value={first}
            disabled={disabled}
            onChange={(e) => setFirst(e.currentTarget.value)}
          />
        </label>
        <label>
          末帧（含）
          <input
            aria-label="末帧（含）"
            type="number"
            min={0}
            max={length - 1}
            value={last}
            disabled={disabled}
            onChange={(e) => setLast(e.currentTarget.value)}
          />
        </label>
      </div>
      <div className="studio-row">
        <button
          type="button"
          disabled={disabled || !range}
          onClick={() => {
            if (range) {
              setFirst(String(range.start))
              setLast(String(range.end - 1))
            }
          }}
        >
          读取入出点
        </button>
        <button
          type="button"
          disabled={disabled || !length}
          onClick={() => {
            setFirst(String(frame))
            setLast(String(frame))
          }}
        >
          播放头单帧
        </button>
      </div>
      {error ? (
        <p className="studio-error" role="alert">
          {error}
        </p>
      ) : (
        <p>
          <time>{span({ start, end }, cut.fps)}</time>
        </p>
      )}
      {entry && <p>修改或移除只改变标注，保留所有片段。</p>}
      <div className="studio-actions">
        <button type="button" disabled={busy} onClick={() => close()}>
          返回列表
        </button>
        {entry && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setSubmitted('remove')
              propose({ type: 'chapters', action: 'remove', id: entry.id })
            }}
          >
            预览移除
          </button>
        )}
        <button type="button" className="studio-primary" disabled={disabled || !!error || !change.name || !!unchanged} onClick={preview}>
          {entry ? '预览修改' : `预览添加${kinds[kind]}`}
        </button>
      </div>
    </>
  )
}

function Templates({ view, played }: { view: View; played: PlayedCut }) {
  const [part, setPart] = useState<Part>('intro')
  const [action, setAction] = useState<Action>('apply')
  const others = useMemo(
    () => view.editor.film.episodes.filter((episode) => episode.id !== view.episode.id),
    [view.editor.film.episodes, view.episode.id],
  )
  return (
    <details className="studio-section">
      <summary>跨集联动</summary>
      {!others.length ? (
        <p>项目中还没有其他剧集。</p>
      ) : (
        <>
          <div className="studio-grid">
            <label>
              联动内容
              <select aria-label="联动内容" value={part} disabled={view.busy} onChange={(e) => setPart(e.currentTarget.value as Part)}>
                {Object.entries(parts).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              操作
              <select
                aria-label="联动操作"
                value={action}
                disabled={view.busy}
                onChange={(e) => setAction(e.currentTarget.value as Action)}
              >
                {Object.entries(actions).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <TemplatePlan key={`${part}/${action}`} view={view} played={played} others={others} part={part} action={action} />
        </>
      )}
    </details>
  )
}

type Source = 'selected' | 'range' | 'saved' | 'default'
function templateContent(
  played: PlayedCut,
  selectedIds: string[],
  range: FilmRange | undefined,
  part: Part,
  action: Action,
  source: Source,
) {
  if (action === 'unlink') return { note: '只解除关联，保留目标版本中的现有内容。' }
  if ((part === 'cast' || part === 'subtitles') && played.templateLinks?.some((link) => link.part === part))
    return { error: '本版设置来自其他剪辑，请在来源版本中同步。' }
  if (part === 'cast') {
    const cast = played.cast ?? []
    return cast.length
      ? { note: `同步全部 ${cast.length} 个角色的配音设置：${cast.map((role) => role.speaker).join('、')}。不生成音频。` }
      : { error: '请先在「表演」中设置角色配音。' }
  }
  if (source === 'saved') return { note: '逐集使用建立联动时保存的来源，不替换其他片段。' }
  if (source === 'default') return { note: '只同步当前版本的默认字幕样式，保留目标字幕文字和逐条样式。' }
  if (source === 'range' && !range) return { error: '请先用 I / O 设置入出点。' }
  const edge = part === 'intro' || part === 'outro'
  const options = edge
    ? played.clips
    : part === 'sound'
      ? played.sounds
      : part === 'subtitles'
        ? played.captions.filter((cue) => !cue.lane)
        : [...played.captions, ...(played.overlays ?? [])]
  const ids = new Set(selectedIds)
  const picks = options.filter((item) =>
    source === 'selected' ? ids.has(item.id) : range && item.start >= range.start && endOf(item) <= range.end,
  )
  if (!picks.length || (source === 'selected' && picks.length !== ids.size))
    return { error: part === 'subtitles' ? '请选择一条对白字幕。' : edge ? '请只选择连续的主轨镜头。' : `请只选择可播放的${parts[part]}。` }
  if (picks.length > 128) return { error: '每次最多选择 128 个片段。' }
  if (part === 'subtitles' && picks.length !== 1) return { error: '请选择一条对白字幕作为样式来源。' }
  const offset = part === 'outro' ? played.clips.length - picks.length : 0
  if (edge && picks.some((item, index) => item !== played.clips[offset + index]))
    return { error: `请从${parts[part]}开始连续选择主轨镜头。` }
  if (edge && picks.some((item) => !('source' in item) || !item.source)) return { error: '请先为所选镜头指定素材。' }
  if (part !== 'subtitles' && picks.some((item) => item.template)) return { error: '不能再次转发已联动的内容，请回到来源版本。' }
  const names = picks.map((one) => {
    const name = 'text' in one ? one.text : 'track' in one ? soundName(one) : one.name
    return `${timecode(one.start, played.fps)} ${name.length > 48 ? `${name.slice(0, 48)}…` : name}`
  })
  const note =
    part === 'subtitles'
      ? '只取该条字幕样式，不复制文字。'
      : edge
        ? '同时带入范围内的完整画面、文字和声音。'
        : '按来源时间放置在目标联动片头之后。'
  return { items: picks.map((item) => item.id), note: `${picks.length} 项 · ${names.join('、')}。${note}` }
}

function unavailable(view: View, episode: Episode, cut: StoredCut, part: Part, action: Action) {
  if (view.editor.closed.has(filmId('cut', episode.id, cut.id))) return '版本只读'
  const link = cut.templateLinks?.find((entry) => entry.part === part)
  if (link && (link.source !== view.episode.id || link.sourceCut !== view.cut.id)) return '已联动其他来源'
  if (action === 'apply' && link) return '已联动，请选同步更新'
  if (action !== 'apply' && !link) return '未联动'
  if (action !== 'unlink' && part !== 'cast' && part !== 'subtitles' && cut.fps !== view.cut.fps) return '帧率不同'
  return ''
}

function TemplatePlan({
  view,
  played,
  others,
  part,
  action,
}: {
  view: View
  played: PlayedCut
  others: Episode[]
  part: Part
  action: Action
}) {
  const { busy, readOnly, cut, episode, range, selectedIds, propose } = view
  const [source, setSource] = useState<Source>(action === 'update' ? 'saved' : part === 'subtitles' ? 'default' : 'selected')
  const [targets, setTargets] = useState<TemplatesOp['targets']>([])
  const disabled = busy || readOnly || !!view.blocked
  const inherited = cut.templateLinks?.find((item) => item.part === part)
  const original = inherited && others.find((item) => item.id === inherited.source)
  const originalCut = original?.cuts.find((item) => item.id === inherited?.sourceCut)
  const content = useMemo(
    () => templateContent(played, selectedIds, range, part, action, source),
    [played, selectedIds, range, part, action, source],
  )
  const selected = targets.map(({ episodeId, cutId }) => {
    const target = others.find((one) => one.id === episodeId)
    const version = target?.cuts.find((one) => one.id === cutId)
    if (!target || !version) return { error: '目标剧集或版本已移除，请清空后重选。' }
    const link = version.templateLinks?.find((one) => one.part === part)
    const saved = source === 'saved' && link?.items.length && part !== 'cast' ? `（沿用 ${link.items.length} 项）` : ''
    return { label: `${target.name} / ${version.name}${saved}`, error: unavailable(view, target, version, part, action) }
  })
  const error = selected.find((one) => one.error)?.error
  const preview = () => propose({ type: 'templates', action, part, targets, ...(content.items && { items: content.items }) })
  return (
    <>
      <p>
        来源 · {episode.name} / {cut.name}
      </p>
      {inherited && (
        <p className="studio-note">
          {original && originalCut
            ? `本版${parts[part]}来自「${original.name} / ${originalCut.name}」，请到该版本更新或解除联动。`
            : `本版${parts[part]}的联动来源已失效。`}
        </p>
      )}
      {part !== 'cast' && action !== 'unlink' && (
        <label>
          来源范围
          <select aria-label="联动来源范围" value={source} disabled={disabled} onChange={(e) => setSource(e.currentTarget.value as Source)}>
            {action === 'update' ? (
              <option value="saved">沿用各集的联动来源</option>
            ) : (
              part === 'subtitles' && <option value="default">本版默认字幕样式</option>
            )}
            <option value="selected">时间线所选 · {selectedIds.length} 项</option>
            {part !== 'subtitles' && (
              <option value="range" disabled={!range}>
                入出点内完整片段
              </option>
            )}
          </select>
        </label>
      )}
      {content.error ? (
        <p className="studio-error">{content.error}</p>
      ) : (
        <div className="studio-list studio-note" tabIndex={0}>
          {content.note}
        </div>
      )}
      <h4>目标剧集 · 已选 {targets.length}</h4>
      <div className="studio-list">
        {others.map((other) => {
          const value = targets.find((one) => one.episodeId === other.id)?.cutId ?? ''
          return (
            <label key={other.id}>
              {other.name}
              <select
                aria-label={`目标版本 · ${other.name}`}
                disabled={disabled || (!value && targets.length >= 64)}
                value={value}
                onChange={(e) => {
                  const next = targets.filter((one) => one.episodeId !== other.id)
                  const cutId = e.currentTarget.value
                  if (cutId) next.push({ episodeId: other.id, cutId })
                  setTargets(next)
                }}
              >
                <option value="">不改动</option>
                {other.cuts.map((version) => {
                  const reason = unavailable(view, other, version, part, action)
                  return (
                    <option key={version.id} value={version.id} disabled={!!reason}>
                      {version.name}
                      {reason && ` · ${reason}`}
                    </option>
                  )
                })}
              </select>
            </label>
          )
        })}
      </div>
      {error ? (
        <p className="studio-error" role="alert">
          {error}
        </p>
      ) : (
        !!targets.length && (
          <p role="status" className="studio-note">
            {actions[action]}「{parts[part]}」至 {targets.length} 集：{selected.map((one) => one.label).join('、')}。其余版本不变。
          </p>
        )
      )}
      <div className="studio-actions">
        {!!targets.length && (
          <button type="button" disabled={busy} onClick={() => setTargets([])}>
            清空目标
          </button>
        )}
        <button
          type="button"
          className="studio-primary"
          onClick={preview}
          disabled={disabled || !!error || !!content.error || !targets.length}
        >
          预览{actions[action]}
        </button>
      </div>
    </>
  )
}
