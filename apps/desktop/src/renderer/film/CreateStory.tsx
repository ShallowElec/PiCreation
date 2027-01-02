import { useMemo, useState } from 'react'
import { equal } from '@picreation/core'
import type { Assistance, AssistTask } from '@picreation/kernel/shared/filmCreation'
import { trailerRange } from '@picreation/kernel/shared/creationStory'
import { endOf, pictureLength, type PlayedClip } from '@picreation/kernel/shared/timeline'
import { wordsOf } from '../../shared/failure'
import { timecode } from './assemble'
import { useCreateRange } from './CreateRhythm'
import { sameStoryInput, type CreateTab } from './creationJob'

type View = Pick<
  CreateTab,
  'cut' | 'episode' | 'frame' | 'range' | 'media' | 'busy' | 'readOnly' | 'blocked' | 'propose' | 'assist' | 'onSeek'
>
type Task = Extract<AssistTask, { type: 'story' }>
interface Choice {
  cut: View['cut']
  story: View['episode']['story']
  task: Task
  picks: string[]
  avoid: string[]
  reason?: string
}

function trailerName({ cut, episode }: View) {
  const used = new Set(episode.cuts.map((item) => item.name))
  let name = `预告片 · ${cut.name}`.slice(0, 128)
  for (let n = 2; used.has(name); n++) name = `预告片 ${n} · ${cut.name}`.slice(0, 128)
  return name
}

type Section = { view: View; selection: ReturnType<typeof useCreateRange> }

export function CreateTrailer(view: View) {
  const selection = useCreateRange(view)
  if (!selection.end) return selection.chooser
  return (
    <>
      {selection.chooser}
      <section className="create-group">
        <h3>预告片 · 新建可编辑版本</h3>
        {selection.played.clips.length ? <Trailer view={view} selection={selection} /> : <p>请先在主轨添加画面。</p>}
      </section>
    </>
  )
}

export function CreateBroll(view: View) {
  const selection = useCreateRange(view)
  return (
    <>
      {selection.chooser}
      {!!selection.end && <Broll view={view} selection={selection} />}
    </>
  )
}

function Trailer({ view, selection }: Section) {
  const { cut, episode, frame, busy, readOnly, blocked, propose, assist, onSeek } = view
  const { played, scope, start } = selection
  const [name, setName] = useState(() => trailerName(view))
  const [seconds, setSeconds] = useState('15')
  const [boundary, setBoundary] = useState('auto')
  const [from, setFrom] = useState('')
  const [choice, setChoice] = useState<Choice>()
  const [expanded, setExpanded] = useState(false)
  const disabled = busy || readOnly
  const frames = Math.round(Number(seconds) * cut.fps)
  const pictureEnd = useMemo(() => pictureLength(cut), [cut])
  const spoilerFrom = boundary === 'auto' ? undefined : boundary === 'all' ? pictureEnd : Number(from)
  const task: Task = { type: 'story', frames, ...scope, ...(spoilerFrom !== undefined && { spoilerFrom }) }
  const { clips, span, problem } = useMemo(() => {
    const clips = new Map<string, PlayedClip>()
    if (spoilerFrom !== undefined && (!Number.isInteger(spoilerFrom) || spoilerFrom <= start || spoilerFrom > pictureEnd)) {
      return { clips, problem: '避开起点须晚于入点，且不超过主画面末尾。' }
    }
    try {
      const span = trailerRange(cut, { range: scope.range, spoilerFrom })
      for (const clip of played.clips) {
        if (clip.source && clip.source.kind !== 'audio' && clip.start < span.end && endOf(clip) > span.start) clips.set(clip.id, clip)
      }
      return { clips, span, problem: clips.size ? '' : '取材范围内没有可用的主轨画面。' }
    } catch (error) {
      return { clips, problem: wordsOf(error, '请调整入出点或防剧透范围。').message }
    }
  }, [cut, played, scope.range, spoilerFrom, start, pictureEnd])
  const stale = useMemo(
    () =>
      choice &&
      (choice.task.spoilerFrom !== spoilerFrom ||
        !equal(choice.task.range, scope.range) ||
        (choice.reason
          ? choice.task.frames !== frames ||
            !equal(choice.story, episode.story) ||
            !sameStoryInput(choice.cut, cut, episode, choice.task) ||
            choice.picks.some((id) => !clips.has(id)) ||
            choice.avoid.some((id) => !clips.has(id))
          : !equal(choice.cut, cut))),
    [choice, spoilerFrom, scope.range, frames, episode, cut, clips],
  )
  const current = stale ? undefined : choice
  const picks = current?.picks ?? []
  const avoid = current?.avoid ?? []
  const title = name.trim()
  const targetProblem = problem || (!Number.isInteger(frames) || frames < 1 || frames > 10_000_000 ? '请输入有效的预告片时长。' : '')
  const previewProblem = stale
    ? '剪辑、剧情或取材条件已变，请清空选镜或重新请小派选镜。'
    : !title
      ? '请输入新版本名称。'
      : episode.cuts.some((item) => item.name === title)
        ? '版本名称已使用，请换一个名称。'
        : avoid.length === clips.size
          ? '没有可选的镜头，请减少避开的镜头。'
          : ''
  const accept = (result: Assistance) => {
    if (result.type === 'story') setChoice({ ...result, task, cut, story: episode.story })
  }
  const choose = (id: string, take: string) => {
    const next = { picks: picks.filter((item) => item !== id), avoid: avoid.filter((item) => item !== id) }
    if (take === 'picks' || take === 'avoid') next[take].push(id)
    setChoice(next.picks.length || next.avoid.length ? { ...next, task, cut, story: episode.story } : undefined)
  }
  const preview = () => propose({ ...task, type: 'trailer', name: title, ...(picks.length && { picks }), ...(avoid.length && { avoid }) })
  return (
    <>
      <label className="create-field">
        新版本名称
        <input aria-label="新版本名称" maxLength={128} value={name} disabled={disabled} onChange={(e) => setName(e.currentTarget.value)} />
      </label>
      <label className="create-field">
        目标时长（秒）
        <input
          aria-label="目标时长（秒）"
          type="number"
          min={1 / cut.fps}
          step="any"
          value={seconds}
          disabled={disabled}
          onChange={(e) => setSeconds(e.currentTarget.value)}
        />
      </label>
      <label className="create-field">
        防剧透
        <select aria-label="防剧透" disabled={disabled} value={boundary} onChange={(e) => setBoundary(e.currentTarget.value)}>
          <option value="auto">自动避开片尾 20% 和明显结局线索</option>
          <option value="frame">从指定帧起避开</option>
          <option value="all">仅按创作范围取材</option>
        </select>
      </label>
      {boundary === 'frame' && (
        <>
          <label className="create-field">
            避开起点（帧）
            <input
              type="number"
              aria-label="避开起点（帧）"
              min={start + 1}
              max={pictureEnd}
              value={from}
              disabled={disabled}
              onChange={(e) => setFrom(e.currentTarget.value)}
            />
          </label>
          <button type="button" disabled={disabled || frame <= start || frame > pictureEnd} onClick={() => setFrom(String(frame))}>
            设为播放头 · {timecode(frame, cut.fps)}
          </button>
        </>
      )}
      {span && (
        <p>
          取材至 <time>{timecode(span.end - 1, cut.fps)}</time> · {clips.size} 个镜头
        </p>
      )}
      {targetProblem && <p className="create-error">{targetProblem}</p>}
      <div className="create-actions">
        <button type="button" disabled={disabled || !clips.size || !!stale} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起选镜' : '手动选镜'}
        </button>
        <button type="button" disabled={disabled || !!targetProblem || !!blocked} onClick={() => assist(task, accept)}>
          请小派选镜
        </button>
        {choice && (
          <button type="button" disabled={disabled} onClick={() => setChoice(undefined)}>
            清空选镜
          </button>
        )}
      </div>
      {blocked && <p>{blocked}</p>}
      {current?.reason && <p role="status">小派建议：{current.reason}</p>}
      {!stale && (expanded || current) && (
        <>
          <p>
            入选 {picks.length} · 避开 {avoid.length}。指定入选后，仅按选入顺序剪辑。
          </p>
          <ol className="create-list" aria-label="预告片镜头">
            {(expanded ? [...clips.keys()] : [...picks, ...avoid]).map((id) => {
              const clip = clips.get(id)!
              const at = Math.max(start, clip.start)
              const label = `${timecode(at, cut.fps)} · ${clip.name || clip.source?.name || '镜头'}`
              const index = picks.indexOf(id)
              return (
                <li className="create-row" key={id}>
                  <button type="button" aria-label={`定位 ${label}`} disabled={busy} onClick={() => onSeek(at)}>
                    {label}
                  </button>
                  <select
                    aria-label={`取舍 ${label}`}
                    disabled={disabled}
                    value={index >= 0 ? 'picks' : avoid.includes(id) ? 'avoid' : ''}
                    onChange={(e) => choose(id, e.currentTarget.value)}
                  >
                    <option value="">未指定</option>
                    <option value="picks" disabled={index < 0 && picks.length >= 500}>
                      入选{index >= 0 && ` ${index + 1}`}
                    </option>
                    <option value="avoid" disabled={avoid.length >= 500 && !avoid.includes(id)}>
                      避开
                    </option>
                  </select>
                </li>
              )
            })}
          </ol>
        </>
      )}
      {!targetProblem && previewProblem && <p className="create-error">{previewProblem}</p>}
      <button type="button" className="primary" disabled={disabled || !!targetProblem || !!previewProblem} onClick={preview}>
        预览预告片
      </button>
    </>
  )
}

function Broll({ view, selection }: Section) {
  const { busy, readOnly, media, cut, propose } = view
  const { played, start, end, scope } = selection
  const [query, setQuery] = useState('')
  const disabled = busy || readOnly
  const prompt = query.trim()
  const visual = useMemo(() => media.some((item) => item.source.kind !== 'audio'), [media])
  const hasText = useMemo(() => {
    const overlaps = (item: { start: number; frames: number }) => item.start < end && endOf(item) > start
    return (
      played.captions.some((line) => !line.lane && overlaps(line) && line.text.trim()) ||
      played.sounds.some((s) => s.track === 'dialogue' && overlaps(s) && s.transcript?.trim()) ||
      played.clips.some((c) => overlaps(c) && (c.name.trim() || c.shotId))
    )
  }, [played, start, end])
  const brollProblem = cut.locked.includes('picture')
    ? '画面轨已锁定。'
    : !visual
      ? '请先添加图片或视频素材。'
      : !hasText && !prompt
        ? '范围内没有对白或分镜文字，请输入画面描述。'
        : ''
  return (
    <section className="create-group">
      <h3>智能补画面 · 当前版本</h3>
      <label className="create-field">
        画面描述
        <input
          aria-label="画面描述"
          maxLength={4000}
          disabled={disabled}
          value={query}
          placeholder="留空按对白和分镜匹配"
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
      </label>
      {brollProblem && <p>{brollProblem}</p>}
      <button
        type="button"
        disabled={disabled || !!brollProblem}
        onClick={() => propose({ type: 'broll', ...scope, ...(prompt && { query: prompt }) })}
      >
        预览补充画面
      </button>
    </section>
  )
}
