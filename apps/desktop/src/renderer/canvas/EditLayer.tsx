/**
 * The third layer: one picture, edited on its own. The camera has pushed into the picture until it fills the window
 * above the timeline; the rest of the canvas has faded. Along the bottom, the timeline: the picture as it was made,
 * then each edit step left to right, each card showing its result. The chosen step's settings open above the
 * timeline, and its tool works on the picture itself: a brush for the area to redraw, the edges to drag out, the part
 * to keep.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { assetUrl, thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import { currentResult, readImage, shownResult, type ImageParams } from '@picreation/kernel/shared/image'
import {
  chain,
  newEdit,
  staleSteps,
  stepBlocker,
  stepName,
  STEP_KINDS,
  type Edit,
  type Link,
  type Step,
  type StepKind,
} from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { api } from '../bridge'
import { CancelButton, IconButton, RunButton } from '../icons'
import { useStore, type Store } from '../store'
import type { Rect } from './camera'
import { Chip, Choice, Field, MenuItem, NumberField, Slider, Text } from './controls'

/** Each kind of step's colour, as an oklch hue, like the detail layers'. */
const HUE: Record<StepKind, number> = { inpaint: 305, outpaint: 205, upscale: 62, adjust: 22 }

/** A picture as one of the timeline's states: its file and its size in pixels. */
export interface Frame {
  asset: string
  width: number
  height: number
}

/** The picture's steps with the frame each reads and the frame each made, in order. */
function frames(p: ImageParams): { base: Frame | undefined; links: (Link & { in: Frame | undefined })[] } {
  const base = currentResult(p)
  const links = chain(base?.asset ?? null, p.steps, p.outputs)
  const known = new Map<string, Frame>()
  if (base) known.set(base.asset, base)
  for (const o of Object.values(p.outputs)) known.set(o.asset, o)
  return { base, links: links.map((l) => ({ ...l, in: l.input ? known.get(l.input) : undefined })) }
}

/**
 * What the big picture shows with step `step` chosen (null: the picture as made). The steps whose tool works on their
 * input (extending, cropping) show it; the others show their result once it is current, else their input.
 */
export function editFrame(p: ImageParams, step: string | null): Frame | undefined {
  const { base, links } = frames(p)
  if (step === null) return base
  const link = links.find((l) => l.step.id === step)
  if (!link) return shownResult(p)
  const onInput = link.step.kind === 'outpaint' || link.step.kind === 'adjust'
  return !onInput && link.fresh && link.output ? link.output : link.in
}

const setSteps = (store: Store, id: string, steps: Step[]) => void act.setSteps(store, id, steps)

/** The timeline and the chosen step's settings, along the bottom of the window. */
export function EditBar({
  store,
  id,
  step,
  onStep,
  onExit,
}: {
  store: Store
  id: string
  step: string | null
  onStep(step: string | null): void
  onExit(): void
}) {
  const doc = useStore(store, (s) => s.doc)
  const run = useStore(store, (s) => s.runs.get(id))
  const p = readImage(doc.nodes[id])
  if (!p) return null
  const { base, links } = frames(p)
  const stale = staleSteps(links)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const chosen = links.find((l) => l.step.id === step)

  const add = (kind: StepKind, at = p.steps.length) => {
    const created: Step = { id: crypto.randomUUID(), on: true, ...newEdit(kind) }
    setSteps(store, id, [...p.steps.slice(0, at), created, ...p.steps.slice(at)])
    onStep(created.id)
  }
  const change = (sid: string, patch: Partial<Step>) =>
    setSteps(
      store,
      id,
      p.steps.map((s) => (s.id === sid ? ({ ...s, ...patch } as Step) : s)),
    )
  const move = (sid: string, by: -1 | 1) => {
    const i = p.steps.findIndex((s) => s.id === sid)
    const j = i + by
    if (i < 0 || j < 0 || j >= p.steps.length) return
    const next = [...p.steps]
    ;[next[i], next[j]] = [next[j]!, next[i]!]
    setSteps(store, id, next)
  }
  const remove = (sid: string) => {
    setSteps(
      store,
      id,
      p.steps.filter((s) => s.id !== sid),
    )
    if (step === sid) onStep(null)
  }

  return (
    <div className="edit-bar">
      {chosen && (
        <StepPanel
          key={chosen.step.id}
          id={id}
          description={p.recipe?.prompt ?? ''}
          link={chosen}
          run={run}
          busy={busy}
          onChange={(patch) => change(chosen.step.id, patch)}
          onRun={() => void act.runSteps(store, id)}
        />
      )}
      <div className="timeline" role="list" aria-label="编辑步骤">
        <IconButton label="回到画布 Esc" onClick={onExit}>
          <span className="timeline-back">‹</span>
        </IconButton>
        <div className="timeline-steps">
          <button className={`step-card base${step === null ? ' on' : ''}`} onClick={() => onStep(null)} role="listitem">
            {base ? <img src={thumbUrl(base.asset)} alt="" draggable={false} /> : <span className="step-empty" />}
            <span className="step-name">{p.recipe ? '生成' : '导入'}</span>
          </button>
          {links.map((l, i) => (
            <StepCard
              key={l.step.id}
              link={l}
              description={p.recipe?.prompt ?? ''}
              chosen={step === l.step.id}
              running={busy && stale[0]?.step.id === l.step.id ? run : undefined}
              onChoose={() => onStep(l.step.id)}
              onToggle={() => change(l.step.id, { on: !l.step.on })}
              onMove={(by) => move(l.step.id, by)}
              onRemove={() => remove(l.step.id)}
              first={i === 0}
              last={i === links.length - 1}
            />
          ))}
        </div>
        <Chip label="＋" title="添加步骤">
          {(close) =>
            STEP_KINDS.map((kind) => (
              <MenuItem
                key={kind}
                picked={false}
                onPick={() => {
                  add(kind)
                  close()
                }}
              >
                <span>
                  <span className="role-dot" style={{ '--hue': HUE[kind] } as CSSProperties} />
                  {stepName[kind]}
                </span>
              </MenuItem>
            ))
          }
        </Chip>
        {stale.length > 0 &&
          (busy ? (
            <CancelButton onClick={() => void api.cancel(id)} />
          ) : (
            <RunButton label={`运行 ${stale.length} 个步骤`} onClick={() => void act.runSteps(store, id)} />
          ))}
      </div>
    </div>
  )
}

function StepCard({
  link,
  description,
  chosen,
  running,
  first,
  last,
  onChoose,
  onToggle,
  onMove,
  onRemove,
}: {
  link: Link & { in?: Frame | undefined }
  description: string
  chosen: boolean
  running: RunState | undefined
  first: boolean
  last: boolean
  onChoose(): void
  onToggle(): void
  onMove(by: -1 | 1): void
  onRemove(): void
}) {
  const { step, output, fresh } = link
  const blocker = stepBlocker(step, link.in, description)
  const state = !step.on
    ? '已停用'
    : running
      ? `${Math.round(running.state === 'running' ? running.progress * 100 : 0)}%`
      : fresh
        ? ''
        : blocker
          ? '待设置'
          : output
            ? '已过期'
            : '待运行'
  return (
    <div
      className={`step-card${chosen ? ' on' : ''}${step.on ? '' : ' off'}`}
      role="listitem"
      style={{ '--hue': HUE[step.kind] } as CSSProperties}
    >
      <span className="step-link" />
      <button className="step-face" onClick={onChoose} aria-label={stepName[step.kind]}>
        {output ? (
          <img src={thumbUrl(output.asset)} alt="" draggable={false} className={fresh ? '' : 'stale'} />
        ) : (
          <span className="step-empty" />
        )}
        {state && <span className="step-state">{state}</span>}
      </button>
      <span className="step-name">{stepName[step.kind]}</span>
      <span className="step-tools">
        {!first && (
          <button aria-label="前移" onClick={() => onMove(-1)}>
            ‹
          </button>
        )}
        <button aria-label={step.on ? '停用此步骤' : '启用此步骤'} onClick={onToggle}>
          {step.on ? '●' : '○'}
        </button>
        {!last && (
          <button aria-label="后移" onClick={() => onMove(1)}>
            ›
          </button>
        )}
        <button aria-label="删除此步骤" onClick={onRemove}>
          ×
        </button>
      </span>
    </div>
  )
}

const fixed = (d: number) => (v: number) => v.toFixed(d)
const signedPercent = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`

/** The chosen step's settings, above the timeline. */
function StepPanel({
  id,
  link,
  description,
  run,
  busy,
  onChange,
  onRun,
}: {
  id: string
  link: Link & { in?: Frame | undefined }
  /** The picture's own description, which a redraw falls back on; '' for an imported picture. */
  description: string
  run: RunState | undefined
  busy: boolean
  onChange(patch: Partial<Step>): void
  onRun(): void
}) {
  const step = link.step
  const blocker = stepBlocker(step, link.in, description)
  const failed = run?.state === 'failed' ? run.message : null
  let body: ReactNode
  if (step.kind === 'inpaint') {
    body = (
      <>
        <p className="quiet">在图片上涂抹需要重绘的区域，按住 Alt 键可擦除。</p>
        <Field label="重绘内容">
          <Text value={step.prompt} placeholder="留空则使用原图的描述" onCommit={(prompt) => onChange({ prompt })} />
        </Field>
        <Field label="重绘强度">
          <Slider value={step.strength} min={0.1} max={1} step={0.05} format={fixed(2)} onCommit={(strength) => onChange({ strength })} />
        </Field>
        <BrushSize />
        {step.mask && (
          <button className="link" onClick={() => onChange({ mask: null })}>
            清除涂抹区域
          </button>
        )}
      </>
    )
  } else if (step.kind === 'outpaint') {
    const w = link.in?.width ?? 1024
    const h = link.in?.height ?? 1024
    const pad = step.pad
    const set = (patch: Partial<typeof pad>) => onChange({ pad: { ...pad, ...patch } })
    body = (
      <>
        <p className="quiet">向外拖动图片的四条边以扩展画面，或选择下方的预设。</p>
        <div className="pad-grid">
          {(['left', 'top', 'right', 'bottom'] as const).map((side) => (
            <Field key={side} label={{ left: '左', top: '上', right: '右', bottom: '下' }[side]}>
              <NumberField value={pad[side]} min={0} max={2048} onCommit={(v) => set({ [side]: v })} />
            </Field>
          ))}
        </div>
        <span className="links">
          <button
            className="link"
            onClick={() => set({ left: Math.round(w / 4), right: Math.round(w / 4), top: Math.round(h / 4), bottom: Math.round(h / 4) })}
          >
            四周各扩展 1/4
          </button>
          <button
            className="link"
            onClick={() => set({ left: Math.round(((h * 16) / 9 - w) / 2), right: Math.round(((h * 16) / 9 - w) / 2), top: 0, bottom: 0 })}
          >
            扩展为 16:9
          </button>
          <button className="link" onClick={() => set({ left: 0, right: 0, top: 0, bottom: 0 })}>
            不扩展
          </button>
        </span>
        <Field label="扩展内容">
          <Text value={step.prompt} placeholder="留空则使用原图的描述" onCommit={(prompt) => onChange({ prompt })} />
        </Field>
      </>
    )
  } else if (step.kind === 'upscale') {
    body = (
      <>
        <Field label="放大倍数">
          <Choice
            value={String(step.factor)}
            options={[1.5, 2, 3, 4].map((f) => ({ value: String(f), label: `${f}×` }))}
            onChange={(f) => onChange({ factor: Number(f) })}
          />
        </Field>
        <Field label="细节增强">
          <Slider value={step.strength} min={0} max={0.7} step={0.05} format={fixed(2)} onCommit={(strength) => onChange({ strength })} />
        </Field>
        {link.in && (
          <p className="quiet">
            {link.in.width}×{link.in.height} → {Math.round(link.in.width * step.factor)}×{Math.round(link.in.height * step.factor)}
            {step.strength === 0 ? '（仅放大，不重绘）' : ''}
          </p>
        )}
      </>
    )
  } else {
    body = (
      <>
        <p className="quiet">在图片上拖出需要保留的区域；未框选时不裁剪。</p>
        <span className="links">
          <button className="link" onClick={() => onChange({ rotate: ((step.rotate + 90) % 360) as 0 | 90 | 180 | 270 })}>
            顺时针旋转 90°
          </button>
          <button className="link" onClick={() => onChange({ flip: !step.flip })}>
            {step.flip ? '取消翻转' : '水平翻转'}
          </button>
          {step.crop && (
            <button className="link" onClick={() => onChange({ crop: null })}>
              取消裁剪
            </button>
          )}
        </span>
        {(['brightness', 'contrast', 'saturation'] as const).map((k) => (
          <Field key={k} label={{ brightness: '亮度', contrast: '对比度', saturation: '饱和度' }[k]}>
            <Slider value={step[k]} min={-1} max={1} step={0.05} format={signedPercent} onCommit={(v) => onChange({ [k]: v })} />
          </Field>
        ))}
      </>
    )
  }
  return (
    <div className="step-panel" style={{ '--hue': HUE[step.kind] } as CSSProperties}>
      <h3>{stepName[step.kind]}</h3>
      <div className="step-body">{body}</div>
      <div className="step-foot">
        <span className={`bar-status${failed || blocker ? ' bad' : ''}`}>
          {failed ?? blocker ?? (link.fresh ? '已是最新' : step.on ? '参数已更改，运行后更新' : '此步骤已停用')}
        </span>
        {busy ? (
          <CancelButton onClick={() => void api.cancel(id)} />
        ) : (
          !link.fresh && step.on && !blocker && <RunButton label="运行" onClick={onRun} />
        )}
      </div>
    </div>
  )
}

/** The brush's size, kept for the session in the page: a share of the picture's width. */
let brush = 0.06
const brushListeners = new Set<() => void>()
function useBrush(): [number, (v: number) => void] {
  const [, rerender] = useState(0)
  useEffect(() => {
    const listener = () => rerender((n) => n + 1)
    brushListeners.add(listener)
    return () => void brushListeners.delete(listener)
  }, [])
  return [
    brush,
    (v) => {
      brush = v
      for (const l of brushListeners) l()
    },
  ]
}

function BrushSize() {
  const [size, setSize] = useBrush()
  return (
    <Field label="笔刷大小">
      <Slider value={size} min={0.01} max={0.25} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onCommit={setSize} />
    </Field>
  )
}

/**
 * The chosen step's tool, on the picture itself, in world units over its box `rect`: a brush for the area to redraw,
 * handles to extend the edges, a frame to crop. `frame` is the picture the tool works on.
 */
export function EditTool({
  store,
  id,
  step,
  rect,
  frame,
}: {
  store: Store
  id: string
  step: string | null
  rect: Rect
  frame: Frame | undefined
}) {
  const doc = useStore(store, (s) => s.doc)
  const p = readImage(doc.nodes[id])
  const s = p?.steps.find((x) => x.id === step)
  if (!p || !s || !frame) return null
  const change = (patch: Partial<Step>) =>
    setSteps(
      store,
      id,
      p.steps.map((x) => (x.id === s.id ? ({ ...x, ...patch } as Step) : x)),
    )
  const style = { transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h } as CSSProperties
  if (s.kind === 'inpaint') return <MaskBrush key={s.id} style={style} frame={frame} mask={s.mask} onMask={(mask) => change({ mask })} />
  if (s.kind === 'outpaint') return <PadHandles style={style} rect={rect} frame={frame} edit={s} onPad={(pad) => change({ pad })} />
  if (s.kind === 'adjust') return <CropFrame style={style} edit={s} onCrop={(crop) => change({ crop })} />
  return null
}

/**
 * Painting the area to redraw. The strokes are the mask itself, white on black at the picture's own size, shown over
 * it in the step's colour; letting go stores it in the project and puts it in the step.
 */
function MaskBrush({
  style,
  frame,
  mask,
  onMask,
}: {
  style: CSSProperties
  frame: Frame
  mask: string | null
  onMask(mask: string | null): void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size] = useBrush()
  const last = useRef<{ x: number; y: number } | null>(null)

  // Starts from the step's mask, or an empty one.
  useLayoutEffect(() => {
    const el = canvas.current
    const ctx = el?.getContext('2d')
    if (!el || !ctx) return
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, el.width, el.height)
    if (!mask) return
    const img = new Image()
    img.onload = () => ctx.drawImage(img, 0, 0, el.width, el.height)
    img.src = assetUrl(mask)
  }, [mask])

  const at = (e: React.PointerEvent) => {
    const box = e.currentTarget.getBoundingClientRect()
    return { x: ((e.clientX - box.left) / box.width) * frame.width, y: ((e.clientY - box.top) / box.height) * frame.height }
  }
  const paint = (e: React.PointerEvent) => {
    const ctx = canvas.current?.getContext('2d')
    if (!ctx) return
    const p = at(e)
    ctx.strokeStyle = e.altKey ? '#000' : '#fff'
    ctx.lineWidth = size * frame.width
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(last.current?.x ?? p.x, last.current?.y ?? p.y)
    ctx.lineTo(p.x, p.y)
    ctx.stroke()
    last.current = p
  }
  const save = async () => {
    last.current = null
    const el = canvas.current
    if (!el) return
    const blob = await new Promise<Blob | null>((resolve) => el.toBlob(resolve, 'image/png'))
    if (!blob) return
    const asset = await api.importImage(new Uint8Array(await blob.arrayBuffer())).catch(act.failed)
    if (asset) onMask(asset)
  }
  return (
    <canvas
      ref={canvas}
      className="edit-tool mask-brush"
      width={frame.width}
      height={frame.height}
      style={style}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.stopPropagation()
        e.currentTarget.setPointerCapture(e.pointerId)
        paint(e)
      }}
      onPointerMove={(e) => e.buttons === 1 && paint(e)}
      onPointerUp={() => void save()}
    />
  )
}

type Sides = { left: number; top: number; right: number; bottom: number }

/** The edges to extend: drag a side out; the area added shows as a frame around the picture. */
function PadHandles({
  style,
  rect,
  frame,
  edit,
  onPad,
}: {
  style: CSSProperties
  rect: Rect
  frame: Frame
  edit: Edit & { kind: 'outpaint' }
  onPad(pad: Sides): void
}) {
  const [pad, setPad] = useState(edit.pad)
  useEffect(() => setPad(edit.pad), [edit.pad])
  // World units per picture pixel: the handles move in world units, the pad is kept in pixels.
  const k = rect.w / frame.width
  const drag = (side: keyof Sides) => (e: React.PointerEvent) => {
    e.stopPropagation()
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const start = { x: e.clientX, y: e.clientY, pad }
    const scale = el.getBoundingClientRect().width / el.offsetWidth || 1
    const move = (m: PointerEvent) => {
      const dx = (m.clientX - start.x) / scale / k
      const dy = (m.clientY - start.y) / scale / k
      const grow = { left: -dx, right: dx, top: -dy, bottom: dy }[side]
      setPad({ ...start.pad, [side]: Math.max(0, Math.round(start.pad[side] + grow)) })
    }
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      setPad((now) => {
        onPad(now)
        return now
      })
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }
  const outer = { left: -pad.left * k, top: -pad.top * k, right: -pad.right * k, bottom: -pad.bottom * k }
  return (
    <div className="edit-tool pad-handles" style={style}>
      {/* The added strips only, so the picture itself stays clear. */}
      <div className="pad-area" style={{ left: outer.left, right: outer.right, top: outer.top, height: pad.top * k }} />
      <div className="pad-area" style={{ left: outer.left, right: outer.right, bottom: outer.bottom, height: pad.bottom * k }} />
      <div className="pad-area" style={{ left: outer.left, top: 0, bottom: 0, width: pad.left * k }} />
      <div className="pad-area" style={{ right: outer.right, top: 0, bottom: 0, width: pad.right * k }} />
      <div className="pad-outline" style={outer} />
      {(['left', 'top', 'right', 'bottom'] as const).map((side) => (
        <span key={side} className={`pad-handle ${side}`} style={{ [side]: outer[side] }} onPointerDown={drag(side)} />
      ))}
    </div>
  )
}

type Crop = { x: number; y: number; w: number; h: number }

/** The part to keep: drag across the picture to draw it, as shares of the picture's width and height. */
function CropFrame({ style, edit, onCrop }: { style: CSSProperties; edit: Edit & { kind: 'adjust' }; onCrop(crop: Crop | null): void }) {
  const [crop, setCrop] = useState<Crop | null>(edit.crop)
  useEffect(() => setCrop(edit.crop), [edit.crop])
  const share = (e: React.PointerEvent) => {
    const box = e.currentTarget.getBoundingClientRect()
    return {
      x: Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)),
      y: Math.min(1, Math.max(0, (e.clientY - box.top) / box.height)),
    }
  }
  const start = useRef<{ x: number; y: number } | null>(null)
  return (
    <div
      className="edit-tool crop-frame"
      style={style}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.stopPropagation()
        e.currentTarget.setPointerCapture(e.pointerId)
        start.current = share(e)
      }}
      onPointerMove={(e) => {
        const a = start.current
        if (!a || e.buttons !== 1) return
        const b = share(e)
        setCrop({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) })
      }}
      onPointerUp={() => {
        start.current = null
        // A click without a drag draws no crop.
        if (crop && crop.w > 0.02 && crop.h > 0.02) onCrop(crop)
        else setCrop(edit.crop)
      }}
    >
      {crop && (
        <div
          className="crop-keep"
          style={{ left: `${crop.x * 100}%`, top: `${crop.y * 100}%`, width: `${crop.w * 100}%`, height: `${crop.h * 100}%` }}
        />
      )}
    </div>
  )
}
