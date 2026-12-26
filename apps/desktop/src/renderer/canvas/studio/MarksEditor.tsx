import { thumbUrl } from '@picreation/kernel/shared/api'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { memo, useRef, useState } from 'react'
import { Close, Pointer, Trash } from '../../icons'
import type { Point } from '../camera'
import { Slider } from '../controls'
import { MediaPicker, type EditorProps } from './fields'
import { PictureSurface, StudioColor, type SurfaceDrag, type SurfaceStart } from './PictureSurface'
import './marksEditor.css'

type Props = EditorProps<'annotate'>
type Mark = Props['spec']['marks'][number]
type Shape = Mark['shape']
const names = { circle: '画圆', arrow: '箭头', brush: '涂抹' }
const tools: Shape[] = ['circle', 'arrow', 'brush']
const colors = [
  '#FF3C48',
  '#20B9FF',
  '#47DA75',
  '#FFC124',
  '#B264FF',
  '#FF779E',
  '#28DBCF',
  '#F87621',
  '#3A56FC',
  '#B2ED36',
  '#DB47DE',
  '#803D22',
]
const limit = colors.length
const percent = (n: number) => `${n * 100}%`

/** Compute the arrowhead in image pixels, not in a square coordinate system or at the preview scale. */
function arrow(from: Point, to: Point, pen: number) {
  const dx = from.x - to.x
  const dy = from.y - to.y
  const angle = Math.atan2(dy, dx)
  const length = Math.min(0.45 * Math.hypot(dx, dy), Math.max(10, 4 * pen))
  const side = (a: number) => `${to.x + Math.cos(a) * length},${to.y + Math.sin(a) * length}`
  return `M${from.x},${from.y} L${to.x},${to.y} M${side(angle - Math.PI / 6)} L${to.x},${to.y} ${side(angle + Math.PI / 6)}`
}

const Ink = memo(function Ink({ mark, index, width, height }: { mark: Mark; index: number; width: number; height: number }) {
  const { points, color, shape } = mark
  const pixel = (p: Point) => ({ x: p.x * width, y: p.y * height })
  const a = pixel(points[0]!)
  const pen = Math.min(width, height) * mark.diameter
  if (shape === 'circle') {
    const b = pixel(points[1]!)
    return (
      <ellipse
        data-mark={index}
        cx={(a.x + b.x) / 2}
        cy={(a.y + b.y) / 2}
        rx={Math.abs(b.x - a.x) / 2}
        ry={Math.abs(b.y - a.y) / 2}
        fill="transparent"
        stroke={color}
        strokeWidth={pen}
      />
    )
  }
  const path =
    shape === 'arrow'
      ? arrow(a, pixel(points[1]!), pen)
      : `M${a.x},${a.y} L${points.map((p) => `${p.x * width},${p.y * height}`).join(' ')}`
  return (
    <g data-mark={index} strokeLinecap="round" strokeLinejoin="round" fill="none" opacity={shape === 'brush' ? 0.6 : 1}>
      <path stroke={color} strokeWidth={pen} d={path} />
      <path stroke="transparent" vectorEffect="non-scaling-stroke" strokeWidth="14" d={path} />
    </g>
  )
})

function move(mark: Mark, dx: number, dy: number): Mark {
  // Keep a freehand stroke intact even when only one end reaches the edge.
  for (const p of mark.points) {
    dx = Math.max(-p.x, Math.min(1 - p.x, dx))
    dy = Math.max(-p.y, Math.min(1 - p.y, dy))
  }
  if (!dx && !dy) return mark
  return { ...mark, points: mark.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) }
}

function resize(mark: Mark, end: number, dx: number, dy: number): Mark | undefined {
  const original = mark.points[end]!
  const other = mark.points[1 - end]!
  const x = Math.min(1, Math.max(0, original.x + dx))
  const y = Math.min(1, Math.max(0, original.y + dy))
  if (mark.shape === 'circle' ? x === other.x || y === other.y : x === other.x && y === other.y) return
  if (x === original.x && y === original.y) return mark
  return { ...mark, points: mark.points.with(end, { x, y }) }
}

function References({ spec, media, store, tool, set, index }: Props & { index: number }) {
  const max = Math.min(tool.maxInputs ?? 10, 10)
  if (max === 1 && media.length === 1) return null
  const current = spec.marks[index]!
  const bind = (reference?: number, images?: StudioMedia[]) => {
    const next = { ...current }
    if (reference === undefined) delete next.reference
    else next.reference = reference
    set({ ...spec, marks: spec.marks.with(index, next) }, images)
  }
  const remove = (at: number) => {
    const marks = spec.marks.map((mark) => {
      if (mark.reference === undefined || mark.reference < at) return mark
      const next = { ...mark }
      if (mark.reference === at) delete next.reference
      else next.reference = mark.reference - 1
      return next
    })
    set({ ...spec, marks }, media.toSpliced(at, 1))
  }
  return (
    <section>
      <strong>参考图 · {current.reference ? `已绑定图 ${current.reference + 1}` : '未绑定'}</strong>
      {media.length > 1 && (
        <>
          <div className="studio-picture-row marks-references" role="group" aria-label="绑定参考图">
            {media.map((image, i) => {
              if (i === 0) return null
              const bound = current.reference === i
              return (
                <div key={i}>
                  <button
                    type="button"
                    aria-pressed={bound}
                    aria-label={`${bound ? '解除绑定' : '绑定'}图 ${i + 1}`}
                    onClick={() => bind(bound ? undefined : i)}
                  >
                    <img src={thumbUrl(image.asset)} alt="" draggable={false} />图 {i + 1}
                  </button>
                  <button type="button" aria-label={`移除图 ${i + 1}`} data-tip="移除参考图并解除所有绑定" onClick={() => remove(i)}>
                    <Close size={14} />
                  </button>
                </div>
              )
            })}
          </div>
          <small>图 1 是原图。每处可绑定一张，未绑定的图片也会作为参考。</small>
        </>
      )}
      {media.length < max && (
        <MediaPicker
          store={store}
          kinds={['image']}
          label="添加参考图"
          onPick={(image) => {
            const at = media.findIndex((m, i) => i > 0 && m.asset === image.asset)
            if (at > 0) bind(at)
            else bind(media.length, [...media, image])
          }}
        />
      )}
    </section>
  )
}

export function MarksEditor(props: Props) {
  const { spec, media, set } = props
  const source = media[0]!
  const { width, height } = source
  const { marks, mode } = spec
  const strict = mode === 'strict'
  const hasArrow = marks.some((m) => m.shape === 'arrow')
  const [selected, select] = useState(0)
  const [drawing, draw] = useState<Shape>()
  const [preview, show] = useState<{ index: number; mark: Mark }>()
  const [swatch, pick] = useState<string>()
  const [warning, warn] = useState('')
  const [widths, sizes] = useState({ circle: 0.012, arrow: 0.012, brush: 0.08 })
  const board = useRef<HTMLDivElement>(null)
  const words = useRef<HTMLTextAreaElement>(null)
  const full = marks.length === limit
  const shape = full ? undefined : strict && drawing === 'arrow' ? 'circle' : (drawing ?? (marks.length ? undefined : 'circle'))
  const index = Math.min(selected, marks.length - 1)
  const current = shape ? undefined : marks[index]
  const kind = shape ?? current!.shape
  const usedBy = (color: string) => marks.findIndex((m, i) => (!current || i !== index) && m.color.toUpperCase() === color)
  const color = current?.color ?? (swatch && usedBy(swatch) === -1 ? swatch : colors.find((c) => usedBy(c) === -1)!)
  const diameter = current?.diameter ?? widths[kind]
  const active = preview?.index === index ? preview.mark : current
  const arm = (tool?: Shape, at = index) => {
    select(Math.max(0, at))
    draw(tool)
    warn('')
    board.current?.focus({ preventScroll: true })
  }
  const add = (mark: Mark) => {
    set({ ...spec, marks: [...marks, mark] })
    arm(undefined, marks.length)
  }
  const edit = (mark: Mark, at = index) => set({ ...spec, marks: marks.with(at, mark) })
  const remove = () => {
    set({ ...spec, marks: marks.toSpliced(index, 1) })
    arm(undefined, Math.min(index, marks.length - 2))
  }
  const ink = (points: Point[]): Mark => ({ shape: kind, points, diameter, color, text: '' })

  const begin = ({ x, y, target, rect }: SurfaceStart): SurfaceDrag | undefined => {
    const start = { x, y }
    const handle = target.dataset?.end
    const at = shape ? marks.length : handle === undefined ? Number(target.closest<SVGElement>('[data-mark]')?.dataset.mark) : index
    const original = marks[at]
    if (!shape && !original) return
    if (original) arm(undefined, at)
    const base = original ?? ink(shape === 'brush' ? [start] : [start, start])
    let stroke = base.points
    const update = (point: Point, final: boolean) => {
      let next: Mark | undefined
      if (original && handle === undefined) next = move(original, point.x - x, point.y - y)
      else if (base.shape !== 'brush') next = resize(base, Number(handle ?? 1), point.x - x, point.y - y)
      else {
        const last = stroke.at(-1)!
        const distance = Math.hypot((point.x - last.x) * rect.width, (point.y - last.y) * rect.height)
        if (!final && distance < 1) return
        if (distance) {
          // Thin a long stroke instead of cutting it off before the release point.
          if (stroke.length === 1024) stroke = stroke.filter((_, i) => i % 2 === 0)
          stroke = [...stroke, point]
        }
        next = { ...base, points: stroke }
      }
      if (!final) return show(next ? { index: at, mark: next } : undefined)
      show(undefined)
      if (!next || next === original) return
      if (original) edit(next, at)
      else add(next)
    }
    if (shape === 'brush') show({ index: at, mark: base })
    return { move: (p) => update(p, false), end: (p) => update(p, true), cancel: () => show(undefined) }
  }
  return (
    <div className="studio-picture studio-annotations">
      <div>
        <div role="group" aria-label="批注工具" className="studio-picture-row">
          <button type="button" className="btn small" disabled={!marks.length} aria-pressed={!shape} onClick={() => arm()}>
            <Pointer />
            选择
          </button>
          {tools.map((tool) => (
            <button
              type="button"
              key={tool}
              className="btn small"
              disabled={full || (strict && tool === 'arrow')}
              aria-pressed={shape === tool}
              onClick={() => arm(tool)}
            >
              {names[tool]}
            </button>
          ))}
          <small className="ui-digits">
            {marks.length} / {limit}
          </small>
        </div>
        <PictureSurface
          ref={board}
          source={source}
          label="批注画布"
          description="回车添加或编辑，方向键移动，按住 Shift 调整终点，Delete 删除"
          className={shape ? 'marks-draw' : 'marks-select'}
          revision={spec}
          onStart={begin}
          onKeyDown={(e) => {
            if (e.ctrlKey || e.altKey || e.metaKey) return
            if (e.key === 'Enter') {
              e.preventDefault()
              if (!shape) return words.current?.focus()
              add(
                ink(
                  shape === 'brush'
                    ? [{ x: 0.5, y: 0.5 }]
                    : [
                        { x: 0.25, y: 0.25 },
                        { x: 0.75, y: 0.75 },
                      ],
                ),
              )
              return
            }
            if (!current) return
            if (e.key === 'Backspace' || e.key === 'Delete') {
              e.preventDefault()
              return remove()
            }
            const dx = (Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')) / width
            const dy = (Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')) / height
            if (!dx && !dy) return
            e.preventDefault()
            const next = e.shiftKey && current.shape !== 'brush' ? resize(current, 1, dx, dy) : move(current, dx, dy)
            if (next && next !== current) edit(next)
          }}
        >
          <svg className="marks-ink" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
            {marks.map((mark, i) => (
              <Ink key={i} index={i} mark={preview?.index === i ? preview.mark : mark} width={width} height={height} />
            ))}
            {preview?.index === marks.length && <Ink index={marks.length} mark={preview.mark} width={width} height={height} />}
          </svg>
          {active &&
            (active.shape === 'brush' ? (
              <i
                aria-hidden="true"
                className="marks-handle"
                data-mark={index}
                style={{ left: percent(active.points[0]!.x), top: percent(active.points[0]!.y), background: active.color }}
              />
            ) : (
              active.points.map((p, i) => (
                <i
                  key={i}
                  aria-hidden="true"
                  className="marks-handle"
                  data-end={i}
                  style={{ left: percent(p.x), top: percent(p.y), background: active.color }}
                />
              ))
            ))}
        </PictureSurface>
        <small>
          {shape ? '在图上拖动添加批注，或按回车在中央添加。' : '拖动批注移动，拖动端点调整范围。按回车编辑指令，Delete 删除。'}
        </small>
        {!!marks.length && (
          <div className="studio-picture-row marks-list" role="group" aria-label="批注列表">
            {marks.map((mark, i) => (
              <button
                type="button"
                key={i}
                className="btn small"
                aria-label={`选择批注 ${i + 1}`}
                aria-pressed={!shape && index === i}
                data-tip={mark.text.trim() || '待填写指令'}
                onClick={() => arm(undefined, i)}
              >
                <i style={{ background: mark.color }} />
                {i + 1}
                {!mark.text.trim() && <small>待填写</small>}
              </button>
            ))}
          </div>
        )}
      </div>
      <aside>
        <section>
          <div className="studio-picture-row" role="group" aria-label="批注模式">
            <button type="button" className="btn small" aria-pressed={!strict} onClick={() => set({ ...spec, mode: 'guide' })}>
              标记引导
            </button>
            <button
              type="button"
              className="btn small"
              disabled={hasArrow}
              aria-pressed={strict}
              data-tip="仅替换圈内和涂抹区域，区域外保持原图"
              onClick={() => set({ ...spec, mode: 'strict' })}
            >
              严格模式
            </button>
          </div>
          <small>
            {strict
              ? '生成后仅替换圈内和涂抹区域，区域外保持原图。严格模式不支持箭头。'
              : hasArrow
                ? '箭头只作引导。请先删除所有箭头，再切换严格模式。'
                : '标记只作引导，未标记的区域也可能变化。'}
          </small>
        </section>
        <section>
          <div className="studio-picture-row marks-heading">
            <strong>
              {current ? `批注 ${index + 1}` : '新批注'} · {names[kind]}
            </strong>
            {current && (
              <button type="button" className="btn small" aria-label={`删除批注 ${index + 1}`} onClick={remove}>
                <Trash />
                删除
              </button>
            )}
          </div>
          {current && (
            <textarea
              ref={words}
              rows={3}
              maxLength={500}
              aria-label={`批注 ${index + 1} 指令`}
              aria-required="true"
              placeholder="希望这里怎么改？"
              value={current.text}
              onChange={(e) => edit({ ...current, text: e.target.value })}
            />
          )}
          <StudioColor
            label="批注颜色"
            value={color}
            change={(value) => {
              const other = usedBy(value)
              if (other >= 0) return warn(`批注 ${other + 1} 已使用这个颜色，请另选。`)
              warn('')
              if (current) edit({ ...current, color: value })
              else pick(value)
            }}
          />
          {warning && <small role="alert">{warning}</small>}
          <div className="studio-picture-row">
            笔宽 · 短边占比
            <Slider
              name="笔宽"
              min={0.001}
              max={0.3}
              step={0.001}
              value={diameter}
              scale={100}
              format={(n) => `${Number((100 * n).toFixed(1))}%`}
              onCommit={(value) => {
                if (current) edit({ ...current, diameter: value })
                else sizes({ ...widths, [kind]: value })
              }}
            />
          </div>
        </section>
        {current && <References {...props} index={index} />}
      </aside>
    </div>
  )
}
