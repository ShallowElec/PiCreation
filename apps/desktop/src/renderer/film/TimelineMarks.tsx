import type { CutMark, CutVisit } from '@picreation/kernel/shared/cutDesk'
import type { Chapter, FilmRange } from '@picreation/kernel/shared/productionFields'
import { endOf } from '@picreation/kernel/shared/timeline'
import { memo, useMemo } from 'react'
import { IconMenu, MenuAction } from '../canvas/controls'
import './timelineMarks.css'

export type Finding = { id: string; frame: number; text: string }

export const LABEL = 188
export const time = (frame: number, fps: number) =>
  `${String(Math.floor(frame / fps / 60)).padStart(2, '0')}:${String(Math.floor(frame / fps) % 60).padStart(2, '0')}:${String(frame % fps).padStart(2, '0')}`

/** At smaller scales one menu keeps adjacent flags and coincident markers individually reachable. */
function markGroups<T>(items: T[], scale: number, at: (item: T) => number) {
  const groups: T[][] = []
  for (const item of items.toSorted((a, b) => at(a) - at(b))) {
    const last = groups.at(-1)
    if (last && (at(item) - at(last[0]!)) * scale < 26) last.push(item)
    else groups.push([item])
  }
  return groups
}

export function ChapterStrip({
  entries,
  kind,
  scale,
  fps,
  frame,
  range,
  open,
}: {
  entries: Chapter[]
  kind: Chapter['kind']
  scale: number
  fps: number
  frame: number
  range: FilmRange | undefined
  open(entry: Chapter): void
}) {
  const groups = useMemo(
    () =>
      markGroups(
        entries.filter((item) => item.kind === kind),
        scale,
        (item) => item.start,
      ),
    [entries, kind, scale],
  )
  if (!groups.length) return null
  const marker = kind === 'marker'
  const name = marker ? '标记' : '章节'
  const previous = groups.findLast(([item]) => item!.start < frame)?.findLast((item) => item.start < frame)
  const next = groups.find((items) => items.at(-1)!.start > frame)?.find((item) => item.start > frame)
  return (
    <div className="film-chapter-strip" role="group" aria-label={`${name}导航`}>
      <div className="film-chapter-head">
        <b>{name}</b>
        <button type="button" disabled={!previous} aria-label={marker ? '上一个标记' : '上一章'} onClick={() => previous && open(previous)}>
          ‹
        </button>
        <button type="button" disabled={!next} aria-label={marker ? '下一个标记' : '下一章'} onClick={() => next && open(next)}>
          ›
        </button>
      </div>
      <ChapterMarks groups={groups} marker={marker} name={name} scale={scale} fps={fps} range={range} open={open} />
    </div>
  )
}

// Moving the playhead updates the two navigation buttons, not a long film's entire table of contents.
const ChapterMarks = memo(function ChapterMarks({
  groups,
  marker,
  name,
  scale,
  fps,
  range,
  open,
}: {
  groups: Chapter[][]
  marker: boolean
  name: string
  scale: number
  fps: number
  range: FilmRange | undefined
  open(entry: Chapter): void
}) {
  return groups.map((items) => {
    const item = items[0]!
    const at = time(item.start, fps)
    const selected = range && items.some((one) => one.start === range.start && endOf(one) === range.end)
    return (
      <span
        key={item.id}
        className={marker ? 'film-marker' : 'film-chapter'}
        data-selected={selected || undefined}
        style={{ left: LABEL + item.start * scale, width: marker ? 24 : Math.max(24, (endOf(items.at(-1)!) - item.start) * scale) }}
      >
        {marker &&
          items.map(
            (one) => one.frames > 1 && <i key={one.id} style={{ left: (one.start - item.start) * scale, width: one.frames * scale }} />,
          )}
        {items.length === 1 ? (
          <button
            type="button"
            aria-label={`定位${name} ${at} ${item.name}`}
            data-tip={`${item.name} · ${at} · ${item.frames} 帧`}
            onClick={() => open(item)}
          >
            {!marker && item.name}
          </button>
        ) : (
          <IconMenu label={`${at} 附近 ${items.length} 个${name}`} icon={<b>{items.length}</b>} menuClass="film-finding-menu">
            {(close) =>
              items.map((one) => (
                <MenuAction
                  key={one.id}
                  label={`${time(one.start, fps)} · ${one.name}`}
                  onPick={() => {
                    close()
                    open(one)
                  }}
                />
              ))
            }
          </IconMenu>
        )}
      </span>
    )
  })
})

export function FindingMarks({
  findings,
  scale,
  fps,
  open,
}: {
  findings: Finding[]
  scale: number
  fps: number
  open(id: string, frame: number): void
}) {
  const groups = useMemo(() => markGroups(findings, scale, (finding) => finding.frame), [findings, scale])
  return (
    <div className="film-findings" role="group" aria-label="质检标记">
      <b>质检 · {findings.length}</b>
      {groups.map((items) => {
        const { id, frame, text } = items[0]!
        const at = time(frame, fps)
        const label = `定位问题 ${at} ${text}`
        return (
          <span key={id} className="film-finding" style={{ left: LABEL + frame * scale }}>
            {items.length === 1 ? (
              <button type="button" aria-label={label} data-tip={label} onClick={() => open(id, frame)} />
            ) : (
              <IconMenu label={`${at} 附近 ${items.length} 个问题`} icon={<b>{items.length}</b>} menuClass="film-finding-menu">
                {(close) =>
                  items.map((item) => (
                    <MenuAction
                      key={item.id}
                      label={`${time(item.frame, fps)} · ${item.text}`}
                      onPick={() => {
                        close()
                        open(item.id, item.frame)
                      }}
                    />
                  ))
                }
              </IconMenu>
            )}
          </span>
        )
      })}
    </div>
  )
}

/** Only the groups still in the cut get live marks. Keep historical ranges out of snapping and the editor's zoom. */
export function agentRanges(visit: CutVisit) {
  const applied = new Set(visit.applied)
  const marks = []
  let end = 0
  for (const group of visit.groups) {
    if (visit.state !== 'pending' && !applied.has(group.id)) continue
    for (const mark of group.marks) {
      const range = visit.state === 'pending' ? (mark.before ?? mark.after) : (mark.after ?? mark.before)
      if (!range) continue
      if (mark.before) end = Math.max(end, endOf(mark.before))
      if (mark.after) end = Math.max(end, endOf(mark.after))
      marks.push({ mark, range })
    }
  }
  return { marks, end }
}

export const AgentMarks = memo(function AgentMarks({
  marks,
  scale,
  fps,
  open,
}: {
  marks: ReturnType<typeof agentRanges>['marks']
  scale: number
  fps: number
  open(mark: CutMark): void
}) {
  const groups = markGroups(marks, scale, ({ range }) => range.start)
  const position = (range: { start: number; frames: number }) => ({
    left: LABEL + range.start * scale,
    width: Math.max(1, range.frames * scale),
  })
  const label = ({ mark, range }: (typeof marks)[number]) => `${time(range.start, fps)} · ${mark.name} · ${mark.detail}`
  return (
    <div className="film-chapter-strip film-agent-marks" role="group" aria-label="小派改动区间">
      <div className="film-chapter-head">
        <b>小派改动</b>
        <span>原版</span>
        <span>改后</span>
      </div>
      {groups.map((items, index) => {
        const first = items[0]!
        const { mark, range } = first
        const next = groups[index + 1]?.[0]?.range.start
        const width = Math.max(24, Math.min(range.frames, next === undefined ? Infinity : next - range.start) * scale)
        const title = `定位改动 ${label(first)}`
        return (
          <span key={index} className="film-chapter" style={{ left: LABEL + range.start * scale, width }}>
            {items.length === 1 ? (
              <button type="button" aria-label={title} data-tip={title} onClick={() => open(mark)}>
                {mark.name}
              </button>
            ) : (
              <IconMenu
                label={`${time(range.start, fps)} 附近 ${items.length} 处改动`}
                icon={<b>{items.length}</b>}
                menuClass="film-finding-menu"
              >
                {(close) =>
                  items.map((item, i) => (
                    <MenuAction
                      key={i}
                      label={label(item)}
                      onPick={() => {
                        close()
                        open(item.mark)
                      }}
                    />
                  ))
                }
              </IconMenu>
            )}
          </span>
        )
      })}
      {marks.map(({ mark }, index) => (
        <span key={index} aria-hidden="true">
          {mark.before && <i className="film-agent-before" style={position(mark.before)} />}
          {mark.after && <i className="film-agent-after" style={position(mark.after)} />}
        </span>
      ))}
    </div>
  )
})
