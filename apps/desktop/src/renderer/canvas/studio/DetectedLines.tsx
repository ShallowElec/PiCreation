import { memo, useLayoutEffect, useRef } from 'react'
import { Pencil } from '../../icons'
import { compareLines, replacement, type Box, type Edit, type lettering } from './lettering'
import './studioDetections.css'

export const confidence = (score: number) => `${Math.floor(score * 1000) / 10}%`
export const boxStyle = ([l, t, r, b]: Box) => ({
  left: `${l * 100}%`,
  top: `${t * 100}%`,
  width: `${(r - l) * 100}%`,
  height: `${(b - t) * 100}%`,
})

type Row = { line?: (Edit & { score?: number }) | undefined; wanted?: string | undefined; issue?: string | undefined }
export function readings({ lines, layout }: ReturnType<typeof lettering>, expected?: string): Row[] {
  return lines ? compareLines(lines, expected) : layout.map((line) => ({ line }))
}
export function editOf({ line, wanted }: Row): Edit {
  return replacement({ box: line!.box, text: wanted ?? line!.text })
}

type Props = { rows: Row[]; active: number; select(index: number): void; edit?: ((index: number) => void) | undefined }

/** The corresponding list provides a keyboard target for every box, even overlapping detections. */
export const DetectedLines = memo(function DetectedLines({ rows, active, select, edit }: Props) {
  return rows.map(
    ({ line, issue }, i) =>
      line && (
        <button
          key={i}
          type="button"
          className="studio-detection"
          data-line={i}
          data-studio-line={i + 1}
          data-issue={issue}
          aria-label={`第 ${i + 1} 行：${line.text}`}
          aria-pressed={active === i}
          tabIndex={-1}
          style={boxStyle(line.box)}
          onClick={() => select(i)}
          onDoubleClick={() => edit?.(i)}
        />
      ),
  )
})

export const ReadingList = memo(function ReadingList({ rows, active, select, edit }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const current = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    // Scroll the list only: moving the whole dialog would steal the second click on a narrow screen.
    if (!list.current || !current.current) return
    const row = current.current.getBoundingClientRect()
    const bounds = list.current.getBoundingClientRect()
    if (row.top < bounds.top) list.current.scrollTop += row.top - bounds.top
    else if (row.bottom > bounds.bottom) list.current.scrollTop += row.bottom - bounds.bottom
  }, [active])
  return (
    <div ref={list} className="studio-readings">
      {rows.map(({ line, wanted, issue }, i) => (
        <div key={i}>
          <button
            type="button"
            ref={active === i ? current : undefined}
            aria-pressed={active === i}
            className="studio-reading"
            data-studio-row={i + 1}
            onClick={() => select(i)}
            onDoubleClick={() => line && edit?.(i)}
          >
            <small>{i + 1}</small>
            <span dir="auto">{line?.text ?? '—'}</span>
            {line?.score !== undefined && <small>{confidence(line.score)}</small>}
            {issue && (
              <small className="studio-warn">
                {issue}
                {wanted && ` · 预期：${wanted}`}
              </small>
            )}
          </button>
          {edit && line && (
            <button type="button" className="btn small" aria-label={`改写第 ${i + 1} 行`} data-tip="精准改字" onClick={() => edit(i)}>
              <Pencil />
            </button>
          )}
        </div>
      ))}
    </div>
  )
})
