import type { CutGroup, CutMark, CutPreview } from '@picreation/kernel/shared/cutDesk'
import { endOf, filmLength, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import { useCallback, useMemo, useState } from 'react'
import { Again, ArrowBack, ArrowForward, Headphones, Play } from '../icons'
import { timecode } from './assemble'
import { Monitor } from './Monitor'
import './changePlayer.css'

type Side = keyof CutPreview
interface Props {
  preview: CutPreview
  group: CutGroup
  initialSide?: Side
  initialMark?: CutMark
  playing?: boolean
  onPause?(): void
}

function programme(source: Cut) {
  const cut = playedCut(source)
  const spans = new Map<string, NonNullable<CutMark['before']>>()
  for (const track of [cut.clips, cut.overlays ?? [], cut.sounds, cut.captions]) {
    for (const item of track) spans.set(item.id, item)
  }
  return { cut, length: filmLength(cut), spans }
}

type Programme = ReturnType<typeof programme>

/** Added and removed material has an address on only one clock. Audition the surrounding programme on the other. */
function interval(mark: CutMark, side: Side, preview: CutPreview, length: number) {
  const { fps } = preview[side]
  const other = side === 'before' ? 'after' : 'before'
  const span = mark[side] ?? mark[other]
  const rate = mark[side] ? fps : preview[other].fps
  const anchor = span ? Math.floor((span.start * fps) / rate) : 0
  const tail = span ? Math.ceil((endOf(span) * fps) / rate) : length
  const start = Math.max(0, Math.min(length, anchor) - 2 * fps)
  const end = Math.min(length, tail + 2 * fps)
  return { start, end, anchor, tail }
}

/** Sound, subtitles and picture often share both spans. Visit that change once, not once per linked track. */
function stops(marks: CutMark[], original: Programme, candidate: Programme, initial?: CutMark) {
  const distinct = new Map<string, CutMark>()
  for (const mark of marks) {
    // A partial acceptance can omit an earlier trim. The proposal's times no longer locate the actual edit.
    const before = mark.track === 'cut' ? mark.before : original.spans.get(mark.item)
    const after = mark.track === 'cut' ? mark.after : candidate.spans.get(mark.item)
    if (!before && !after && mark.track !== 'cut') continue
    const key = `${before?.start}:${before?.frames}/${after?.start}:${after?.frames}`
    if (!distinct.has(key) || mark === initial) distinct.set(key, { ...mark, before, after })
  }
  const when = (mark: CutMark) => (mark.after ? mark.after.start / candidate.cut.fps : (mark.before?.start ?? 0) / original.cut.fps)
  return [...distinct.values()].sort((a, b) => when(a) - when(b))
}

/** One independent, audible monitor. Changing sides keeps the offset from the edit, even when it moved or changed rate. */
export function ChangePlayer({ preview, group, initialSide = 'after', initialMark, playing, onPause }: Props) {
  const { before, after } = preview
  const original = useMemo(() => programme(before), [before])
  const candidate = useMemo(() => programme(after), [after])
  const startAt = useMemo(() => {
    const marks = stops(group.marks, original, candidate, initialMark)
    const index = initialMark
      ? Math.max(
          0,
          marks.findIndex((mark) => mark.item === initialMark.item && mark.track === initialMark.track),
        )
      : 0
    return { marks, index, side: initialSide }
  }, [group.marks, original, candidate, initialMark, initialSide])
  const [position, move] = useState(startAt)
  const [frame, seek] = useState<number>()
  const [running, play] = useState(false)
  const [looping, loop] = useState(true)
  const stop = useCallback(() => play(false), [])
  const { marks, index, side } = position
  if (marks !== startAt.marks) {
    move(startAt)
    seek(undefined)
    stop()
    return null
  }
  const mark = marks[index]
  if (!mark) return <p>这组改动没有可播放的片段。</p>
  const { cut, length } = side === 'before' ? original : candidate
  const range = interval(mark, side, preview, length)
  const start = looping ? range.start : 0
  const end = looping ? range.end : length
  const at = frame ?? (running ? start : Math.min(range.anchor, length - 1))
  if (running && (playing || !length)) stop()
  const jump = (index: number) => {
    move({ marks, index, side })
    seek(undefined)
  }
  const compare = (next: Side) => {
    if (next === side) return
    const target = next === 'before' ? original : candidate
    const to = interval(mark, next, preview, target.length)
    if (frame !== undefined && target.length) {
      const offset = Math.round(((at - range.anchor) * target.cut.fps) / cut.fps)
      seek(Math.max(looping ? to.start : 0, Math.min((looping ? to.end : target.length) - 1, to.anchor + offset)))
    } else seek(undefined)
    move({ marks, index, side: next })
  }
  return (
    <div className="studio-screen film-change-player" role="group" aria-label="剪辑预览">
      {marks.length > 1 && (
        <div className="studio-row film-change-jumps">
          <button type="button" aria-label="上一处改动" disabled={!index} onClick={() => jump(index - 1)}>
            <ArrowBack />
          </button>
          <span>
            {index + 1} / {marks.length}
          </span>
          <strong data-tip={mark.name}>{mark.name}</strong>
          <button type="button" aria-label="下一处改动" disabled={index + 1 === marks.length} onClick={() => jump(index + 1)}>
            <ArrowForward />
          </button>
        </div>
      )}
      {length ? (
        <Monitor
          key={`${index}:${range.anchor}`}
          cut={cut}
          playing={running}
          frame={Math.min(at, end - 1)}
          onPause={stop}
          onSeek={seek}
          {...(looping && { loop: range })}
        />
      ) : (
        <p>此版本的时间线为空。</p>
      )}
      {length > 0 && (
        <div className="studio-row">
          <div className="film-change-scrub">
            <input
              type="range"
              aria-label="预览播放头"
              min={start}
              max={end}
              value={at}
              aria-valuetext={timecode(at, cut.fps)}
              onChange={(event) => {
                stop()
                seek(Number(event.currentTarget.value))
              }}
            />
            {mark[side] && range.anchor < end && (
              <span
                style={{
                  left: `${(100 * (range.anchor - start)) / (end - start)}%`,
                  width: `${(100 * (Math.min(end, range.tail) - range.anchor)) / (end - start)}%`,
                }}
              />
            )}
          </div>
          <time>{timecode(at, cut.fps)}</time>
        </div>
      )}
      <div className="studio-row film-change-tools">
        <button
          type="button"
          aria-label={running ? '暂停预览' : '播放预览'}
          disabled={!length}
          onClick={() => {
            if (running) return stop()
            onPause?.()
            if (at >= end) seek(start)
            play(true)
          }}
        >
          <Play playing={running} />
        </button>
        <div role="group" aria-label="画面与声音">
          {(['before', 'after'] as const).map((value) => {
            const label = value === 'before' ? '原版' : '改后'
            return (
              <button
                key={value}
                type="button"
                aria-pressed={value === side}
                aria-label={`对比${label}`}
                data-tip={`切换到${label}画面与声音`}
                onClick={() => compare(value)}
              >
                {value === side && <Headphones />}
                {label}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          disabled={!length}
          aria-pressed={looping}
          data-tip="循环改动及前后各 2 秒，关闭后可预览全片"
          onClick={() => {
            if (!looping && (at < range.start || at >= range.end)) seek(range.start)
            loop(!looping)
          }}
        >
          <Again />
          循环改动
        </button>
      </div>
      {length > 0 && !mark[side] && mark.track !== 'cut' && <small>此版本没有这一片段，正在对比相同时段的上下文。</small>}
    </div>
  )
}
