import { equal } from '@picreation/core'
import type { Result } from '@picreation/kernel/shared/image'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Plus, Trash } from '../../icons'
import type { Point } from '../camera'
import { boxStyle, confidence, DetectedLines, editOf, ReadingList, readings } from './DetectedLines'
import { MediaPicker, type EditorProps } from './fields'
import { checkEdits, editLimit, lettering, textLimit, type Box, type Edit } from './lettering'
import { PictureSurface, type SurfaceDrag, type SurfaceStart } from './PictureSurface'

type Props = EditorProps<'retype'>
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))

function dragBox([l, t, r, b]: Box, dx: number, dy: number, corner: string | undefined, source: StudioMedia): Box {
  if (!corner) {
    const x = clamp(dx, -l, 1 - r)
    const y = clamp(dy, -t, 1 - b)
    return [l + x, t + y, r + x, b + y]
  }
  const w = Math.min(1 / source.width, r - l)
  const h = Math.min(1 / source.height, b - t)
  return [
    corner.endsWith('w') ? clamp(l + dx, 0, r - w) : l,
    corner.startsWith('n') ? clamp(t + dy, 0, b - h) : t,
    corner.endsWith('e') ? clamp(r + dx, l + w, 1) : r,
    corner.startsWith('s') ? clamp(b + dy, t + h, 1) : b,
  ]
}

/** Always compare against the saved targets, never against the unsent edits currently in the boxes. */
const PreviousCheck = memo(function PreviousCheck({ result, source }: { result: Result | undefined; source: StudioMedia }) {
  const prior = result?.made?.recipe.creation?.studio
  if (!result || prior?.spec.kind !== 'retype' || (source.asset !== result.asset && source.asset !== prior.media[0]?.asset)) return null
  const { lines, passes } = result.studioData ?? {}
  if (!lines || !passes) return <small>上次结果没有 OCR 复核记录。</small>
  const report = checkEdits(prior.spec.edits, lines)
  const failures = report.filter((r) => r.issue).length
  return (
    <section>
      <strong className={failures ? 'studio-warn' : ''}>上次结果 · 复核 {passes} 次</strong>
      <div className="studio-proof" role="status">
        {failures ? `${failures} 处未通过，请核对成图` : 'OCR 与上次目标文字一致'}
        {report.map(
          ({ text, found, issue }, i) =>
            issue && (
              <p key={i}>
                {i + 1} · {issue} · 目标：{text}
                {found.map(({ text, score }, j) => (
                  <small key={j}>
                    识别：{text}（{confidence(score)}）
                  </small>
                ))}
              </p>
            ),
        )}
        {result.made?.note && <p>{result.made.note}</p>}
      </div>
    </section>
  )
})

export function RetypeEditor({ spec, media, store, result, set, ocr }: Props) {
  const source = media[0]!
  const { edits, verify, repairs } = spec
  const full = edits.length >= editLimit
  const info = useMemo(() => lettering(result, source), [result, source])
  const rows = useMemo(() => readings(info, info.expected), [info])
  const [selected, select] = useState(0)
  const [line, pick] = useState(-1)
  const index = rows[line]?.line ? -1 : Math.min(selected, edits.length - 1)
  const [preview, show] = useState<{ index: number; box: Box }>()
  const board = useRef<HTMLDivElement>(null)
  const inputs = useRef<(HTMLInputElement | null)[]>([])
  const pending = useRef<number | undefined>(undefined)
  const clicked = useRef<number | undefined>(undefined)
  const focus = useCallback((i: number) => {
    const input = inputs.current[i]
    input?.focus()
    input?.select()
  }, [])
  useLayoutEffect(() => {
    if (pending.current !== undefined) focus(pending.current)
    pending.current = undefined
  }, [edits, focus])
  const choose = useCallback((i: number) => {
    pick(-1)
    select(i)
  }, [])
  const replace = (i: number, edit: Edit) => set({ ...spec, edits: edits.with(i, edit) })
  const append = useCallback(
    (next: Edit[]) => {
      if (edits.length + next.length > editLimit) return
      pending.current = edits.length
      choose(edits.length)
      set({ ...spec, edits: [...edits, ...next] })
    },
    [choose, edits, set, spec],
  )
  const add = () => {
    // Start near the centre and reuse a freed row rather than covering the last surviving box.
    for (let i = 0; i < editLimit; i++) {
      const top = (((i + 5) % editLimit) + 0.1) / editLimit
      const box: Box = [0.25, top, 0.75, top + 0.8 / editLimit]
      if (!edits.some((edit) => equal(edit.box, box))) return append([{ box, text: '' }])
    }
  }
  const adopt = useCallback(
    (i: number) => {
      const next = editOf(rows[i]!)
      const old = edits.findIndex(({ box }) => equal(box, next.box))
      if (old < 0) append([next])
      else {
        choose(old)
        focus(old)
      }
    },
    [append, choose, edits, focus, rows],
  )
  const remove = (i: number) => {
    choose(Math.max(0, Math.min(i, edits.length - 2)))
    set({ ...spec, edits: edits.toSpliced(i, 1) })
    board.current?.focus({ preventScroll: true })
  }
  const start = ({ x, y, target, rect, shiftKey }: SurfaceStart): SurfaceDrag | undefined => {
    clicked.current = undefined
    if (!shiftKey && target.dataset?.line !== undefined) return
    const corner = target.dataset?.corner
    const at = shiftKey ? -1 : corner ? index : Number(target.dataset?.edit)
    const original = edits[at]
    if (original) choose(at)
    else if (full) return
    const change = (p: Point): Box | undefined => {
      const dx = p.x - x,
        dy = p.y - y
      if (original) {
        if (Math.hypot(dx * rect.width, dy * rect.height) < 2) return
        return dragBox(original.box, dx, dy, corner, source)
      }
      if (Math.min(Math.abs(dx) * rect.width, Math.abs(dy) * rect.height) < 3) return
      return [Math.min(x, p.x), Math.min(y, p.y), Math.max(x, p.x), Math.max(y, p.y)]
    }
    return {
      move: (p) => {
        const box = change(p)
        show(box ? { box, index: original ? at : edits.length } : undefined)
      },
      cancel: () => show(undefined),
      end: (p) => {
        show(undefined)
        const box = change(p)
        if (!box) {
          if (original && !corner) clicked.current = at
        } else if (original) replace(at, { ...original, box })
        else append([{ box, text: '' }])
      },
    }
  }
  const table = { rows, active: line, select: pick, edit: full ? undefined : adopt }
  const active = preview?.index ?? index
  const current = preview?.box ?? edits[index]?.box
  return (
    <div className="studio-picture studio-vision">
      <div>
        <div className="studio-picture-row">
          <button type="button" className="btn small" aria-label="添加文字框" disabled={full} onClick={add}>
            <Plus /> 添加文字框
          </button>
          <small>
            {edits.length} / {editLimit}
          </small>
          {current && (
            <small>
              {Math.round((current[2] - current[0]) * source.width)} × {Math.round((current[3] - current[1]) * source.height)} 像素
            </small>
          )}
          <MediaPicker
            store={store}
            kinds={['image']}
            label={edits.length ? '更换原图并保留文字框' : '更换改字原图'}
            onPick={(image) => {
              pick(-1)
              set(spec, [image])
            }}
          />
        </div>
        <div
          onDoubleClick={(e) => {
            // Pointer capture retargets a completed click on a movable box to the surface.
            if (e.target === board.current && clicked.current !== undefined) focus(clicked.current)
          }}
        >
          <PictureSurface
            ref={board}
            source={source}
            revision={spec}
            label="改字画布"
            description="拖框添加，回车编辑，方向键移动，按住 Shift 调整大小，Delete 删除"
            onStart={start}
            onKeyDown={(e) => {
              if (e.ctrlKey || e.altKey || e.metaKey) return
              const edit = edits[index]
              if (e.key === 'Enter') {
                if (edit) focus(index)
                else if (rows[line]?.line) adopt(line)
                else add()
              } else if (edit && (e.key === 'Delete' || e.key === 'Backspace')) remove(index)
              else if (edit && e.key.startsWith('Arrow')) {
                const dx = (Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')) / source.width
                const dy = (Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')) / source.height
                replace(index, { ...edit, box: dragBox(edit.box, dx, dy, e.shiftKey ? 'se' : undefined, source) })
              } else return
              e.preventDefault()
            }}
          >
            <DetectedLines {...table} />
            {edits.map(({ box, text }, i) => (
              <div
                key={i}
                className={`layout-region studio-edit-box${i === active ? ' active' : ''}`}
                data-edit={i}
                data-number={i + 1}
                role="img"
                aria-label={`文字框 ${i + 1}：${text}`}
                style={boxStyle(preview?.index === i ? preview.box : box)}
                onDoubleClick={() => focus(i)}
              >
                {i === active &&
                  ['nw', 'ne', 'sw', 'se'].map((corner) => <i key={corner} className="layout-handle" data-corner={corner} />)}
              </div>
            ))}
            {preview?.index === edits.length && <div className="layout-region studio-edit-box active" style={boxStyle(preview.box)} />}
          </PictureSurface>
        </div>
        <small>在原图上拖框，双击改字。拖动框或四角调整范围；按住 Shift 可从已有框内新建。</small>
        <PreviousCheck result={result} source={source} />
      </div>
      <aside>
        <section>
          <strong>替换文字</strong>
          {edits.length ? (
            <div className="studio-replacements">
              {edits.map((edit, i) => (
                <div key={i} data-active={index === i}>
                  <button
                    type="button"
                    className="btn small"
                    aria-label={`选择文字框 ${i + 1}`}
                    aria-pressed={index === i}
                    onClick={() => {
                      choose(i)
                      board.current?.focus()
                    }}
                  >
                    {i + 1}
                  </button>
                  <input
                    ref={(element) => {
                      inputs.current[i] = element
                    }}
                    aria-label={`新文字 ${i + 1}`}
                    aria-invalid={!edit.text.trim()}
                    value={edit.text}
                    required
                    maxLength={textLimit}
                    placeholder="输入一行新文字"
                    spellCheck={false}
                    onFocus={() => choose(i)}
                    onChange={(e) => replace(i, { ...edit, text: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || (e.key !== 'Escape' && e.key !== 'Enter')) return
                      e.preventDefault()
                      board.current?.focus()
                    }}
                  />
                  <button
                    type="button"
                    className="btn small"
                    aria-label={`删除文字框 ${i + 1}`}
                    data-tip="删除文字框"
                    onClick={() => remove(i)}
                  >
                    <Trash />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <small>{rows.length ? '双击下方或图中的文字，或直接拖框。' : '请框住要替换的一整行文字。'}</small>
          )}
          <small>每框一行，最多 {textLimit} 字。模型会对齐到 16 像素网格，框边附近也可能改变。</small>
          {full && <small role="status">已达 {editLimit} 处上限，请先删除一处再添加。</small>}
        </section>
        <section>
          <label className="studio-vision-field">
            改后复核
            <select
              aria-label="改后复核"
              value={verify ? repairs + 1 : 0}
              onChange={(e) => {
                const attempts = Number(e.target.value)
                set({ ...spec, verify: attempts > 0, repairs: Math.max(0, attempts - 1) })
              }}
            >
              <option value={0}>不复核</option>
              <option value={1}>仅 OCR 复核</option>
              <option value={2}>未通过时再试 1 次</option>
              <option value={3}>未通过时最多再试 2 次</option>
            </select>
          </label>
          <small>{verify ? '未识别、文字不符或置信度低均不算通过。请检查最终结果。' : '不检查生成的字是否正确。'}</small>
        </section>
        <section>
          {rows.length ? (
            <>
              <strong>{info.lines ? '原图识别文字' : '原图排版参考'}</strong>
              {!edits.length && !info.lines && rows.length <= editLimit && (
                <button type="button" className="btn" onClick={() => append(rows.map(editOf))}>
                  带入排版文字框 · {rows.length} 处
                </button>
              )}
              <ReadingList {...table} />
            </>
          ) : (
            <small>{info.lines ? '原图未识别到文字，可手动拖框。' : '想自动找字？先运行「文字校对」，再从结果卡进入精准改字。'}</small>
          )}
          {ocr && !edits.length && !info.lines && (
            <button type="button" className="btn" onClick={ocr}>
              转到文字校对
            </button>
          )}
        </section>
      </aside>
    </div>
  )
}
