import { useMemo, useState } from 'react'
import { audible, endOf, filmLength, playedCut, type PlayedClip, type PlayedSound } from '@picreation/kernel/shared/timeline'
import { timecode } from './assemble'
import type { CreateTab } from './creationJob'

type RangeView = Pick<CreateTab, 'cut' | 'range' | 'busy'>

export function useCreateRange({ cut, range: marks, busy }: RangeView) {
  const [ignored, setIgnored] = useState<CreateTab['range']>()
  const played = useMemo(() => playedCut(cut), [cut])
  const length = useMemo(() => filmLength(played), [played])
  // New timeline marks take precedence over an earlier choice to use the entire cut.
  const whole = ignored === marks
  const range = whole ? undefined : marks
  const scope: Pick<CreateTab, 'range'> = range ? { range } : {}
  const start = range?.start ?? 0
  const end = range?.end ?? length
  const chooser = !length ? (
    <p>时间线为空，请先添加素材。</p>
  ) : (
    <div className="create-row">
      {marks ? (
        <select
          aria-label="创作范围"
          disabled={busy}
          value={whole ? 'all' : 'marked'}
          onChange={(e) => setIgnored(e.currentTarget.value === 'all' ? marks : undefined)}
        >
          <option value="marked">入出点</option>
          <option value="all">整片</option>
        </select>
      ) : (
        <strong>整片</strong>
      )}
      <time>
        {timecode(start, cut.fps)} – {timecode(end - 1, cut.fps)}
      </time>
      {!marks && <p>可用 I / O 标记入出点。</p>}
    </div>
  )
  return { played, start, end, scope, chooser }
}

function hasGain(item: PlayedClip | PlayedSound) {
  if (item.master?.gain === 0) return false
  return item.keyframes?.some((key) => key.volume !== undefined) ? item.keyframes.some((key) => !!key.volume) : item.volume > 0
}

export function CreateRhythm(view: RangeView & Pick<CreateTab, 'readOnly' | 'selectedIds' | 'propose' | 'onSeek'>) {
  const { cut, busy, readOnly, selectedIds, propose, onSeek } = view
  const { played, start, end, scope, chooser } = useCreateRange(view)
  const { tracks, speech, video, clips, editPoint } = useMemo(() => {
    const overlaps = (item: { start: number; frames: number }) => item.start < end && endOf(item) > start
    const tracks = audible(played, 'music') ? played.sounds.filter((s) => s.track === 'music' && overlaps(s) && hasGain(s)) : []
    const clips = played.clips.filter(overlaps)
    const editPoint = played.clips.some((c, i) => i > 0 && c.start >= start && c.start < end)
    const moving = (c: PlayedClip) => c.source?.kind === 'video' && overlaps(c)
    const heard = (c: PlayedClip) => moving(c) && hasGain(c)
    const video = clips.some(moving) || !!played.overlays?.some(moving)
    const speech =
      played.captions.some((c) => !c.lane && overlaps(c) && c.text.trim()) ||
      (audible(played, 'dialogue') &&
        (clips.some(heard) ||
          !!played.overlays?.some(heard) ||
          played.sounds.some((s) => s.track === 'dialogue' && overlaps(s) && hasGain(s))))
    return { tracks, speech, video, clips, editPoint }
  }, [played, start, end])
  const [music, setMusic] = useState(() => tracks[0]?.id ?? '')
  const [pauses, setPauses] = useState(!music && speech)
  const [movement, setMovement] = useState(!music && video)
  const [shift, setShift] = useState('')
  const [onlySelected, setOnlySelected] = useState(false)
  const selected = useMemo(() => {
    const ids = new Set(selectedIds)
    return clips.filter((c) => ids.has(c.id))
  }, [selectedIds, clips])
  if (!end) return chooser
  const disabled = busy || readOnly
  const track = tracks.find((s) => s.id === music)
  const dialogue = pauses && speech
  const motion = movement && video
  const tolerance = Number(shift)
  const problem =
    music && !track
      ? '所选配乐不在范围内或已静音，请重新选择。'
      : !music && !dialogue && !motion
        ? tracks.length || speech || video
          ? '请选择至少一种卡点依据。'
          : '范围内没有可用的配乐、对白或视频。'
        : shift && (!Number.isInteger(tolerance) || tolerance < 1 || tolerance > 10_000_000)
          ? '请输入有效的正整数帧数。'
          : ''
  const targets = onlySelected ? selected : clips
  const diagnosis = !targets.length
    ? '范围内没有可分析的主轨镜头。'
    : onlySelected && targets.length > 500
      ? '一次最多选中 500 个镜头。'
      : ''
  const locked = cut.locked.includes('picture')
  const pacing = (optimize: boolean) =>
    propose({ type: 'pacing', ...scope, optimize, ...(onlySelected && { ids: selected.map((c) => c.id) }) })
  return (
    <>
      {chooser}
      <section className="create-group">
        <h3>智能卡点</h3>
        <label className="create-field">
          配乐片段
          <select
            aria-label="配乐片段"
            value={music}
            disabled={disabled || (!tracks.length && !music)}
            onChange={(e) => setMusic(e.currentTarget.value)}
          >
            <option value="">{tracks.length ? '不用配乐' : '范围内没有可听的配乐'}</option>
            {music && !track && <option value={music}>所选配乐已失效</option>}
            {tracks.map((s) => (
              <option value={s.id} key={s.id}>
                {timecode(s.start, cut.fps)} · {s.source.name || '配乐'}
              </option>
            ))}
          </select>
        </label>
        <div className="create-row" role="group" aria-label="卡点依据">
          {track && (
            <button type="button" disabled={busy} onClick={() => onSeek(Math.max(start, track.start))}>
              定位配乐
            </button>
          )}
          <button type="button" aria-pressed={dialogue} disabled={disabled || !speech} onClick={() => setPauses(!pauses)}>
            对白停顿
          </button>
          <button type="button" aria-pressed={motion} disabled={disabled || !video} onClick={() => setMovement(!movement)}>
            运动变化
          </button>
        </div>
        <label className="create-field">
          剪辑点最多移动（帧）
          <input
            type="number"
            aria-label="剪辑点最多移动（帧）"
            min={1}
            max={10_000_000}
            disabled={disabled}
            value={shift}
            placeholder={`自动 · ${Math.max(1, Math.round(cut.fps / 4))} 帧`}
            onChange={(e) => setShift(e.currentTarget.value)}
          />
        </label>
        {problem ? <p>{problem}</p> : (locked || !editPoint) && <p>没有可移动的剪辑点，仅查看节奏标记。</p>}
        <button
          type="button"
          className="primary"
          disabled={disabled || !!problem}
          onClick={() => propose({ type: 'beats', ...scope, ...(music && { music }), dialogue, motion, ...(shift && { tolerance }) })}
        >
          分析并预览卡点
        </button>
      </section>
      <section className="create-group">
        <h3>节奏诊断</h3>
        {(selected.length > 0 || onlySelected) && (
          <button type="button" disabled={disabled} aria-pressed={onlySelected} onClick={() => setOnlySelected(!onlySelected)}>
            仅分析所选镜头 · {selected.length}
          </button>
        )}
        {diagnosis ? <p>{diagnosis}</p> : locked && <p>画面轨已锁定，仅可查看报告。</p>}
        <div className="create-actions">
          <button type="button" disabled={disabled || !!diagnosis} onClick={() => pacing(false)}>
            查看节奏报告
          </button>
          <button type="button" disabled={disabled || !!diagnosis || locked} onClick={() => pacing(true)}>
            预览节奏优化
          </button>
        </div>
      </section>
    </>
  )
}
