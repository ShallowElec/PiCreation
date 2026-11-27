/**
 * The third layer: one picture, edited on its own. The camera has pushed into the picture until it fills the window
 * above the timeline; the rest of the canvas has faded. Along the bottom, the timeline: the picture as it was made,
 * then each edit step left to right, each card showing its result. The steps are those plugins contribute; their names,
 * colours and settings come from the contributions index. The chosen step's settings open above the timeline, and the
 * overlay tool its one tool-bound field picks works on the picture itself: a brush for the area to redraw, the edges to
 * drag out, the part to keep.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { stepKind } from '@picreation/plugin-api'
import { assetUrl, thumbUrl, type BackendInfo, type Contribution, type RunState } from '@picreation/kernel/shared/api'
import { currentResult, money, readImage, shownResult, type ImageParams } from '@picreation/kernel/shared/image'
import { chain, staleSteps, type Link, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { reason } from '../actions/commands'
import { api } from '../bridge'
import { CancelButton, IconButton, RunButton } from '../icons'
import { useEditSteps } from '../registry'
import { useStore, type Store } from '../store'
import type { Rect } from './camera'
import { Chip, MenuItem } from './controls'
import { StepForm, useBrush, type Sides } from './StepForm'

/** The edit steps plugins contribute, by kind; see `useEditSteps`. */
export type StepKinds = ReadonlyMap<string, Contribution<'editSteps'>>

/** What a step's card shows for a kind no plugin found offers. */
const MISSING = '缺少插件'

/** A picture as one of the timeline's states: its file and its size in pixels. */
export interface Frame {
  asset: string
  width: number
  height: number
}

type Tool = 'mask' | 'pad' | 'crop' | 'trim'

/** The one field of a step's kind that binds an overlay tool, by its key; null for a kind with none, or not found. */
function toolOf(kinds: StepKinds, kind: string): { key: string; type: Tool } | null {
  const fields = Object.entries(kinds.get(kind)?.data.settings ?? {})
  for (const [key, field] of fields) {
    if (field.type === 'mask' || field.type === 'pad' || field.type === 'crop' || field.type === 'trim') return { key, type: field.type }
  }
  return null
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
 * What the big picture shows with step `step` chosen (null: the picture as made). A step whose tool works on its input
 * (extending its edges, cropping) shows the input; the others show their result once it is current, else their input.
 */
export function editFrame(p: ImageParams, step: string | null, kinds: StepKinds): Frame | undefined {
  const { base, links } = frames(p)
  if (step === null) return base
  const link = links.find((l) => l.step.id === step)
  if (!link) return shownResult(p)
  const tool = toolOf(kinds, link.step.kind)?.type
  const onInput = tool === 'pad' || tool === 'crop'
  return !onInput && link.fresh && link.output ? link.output : link.in
}

const setSteps = (store: Store, id: string, steps: Step[]) => void act.setSteps(store, id, steps)

/** A slider or a brush stroke sends one change after another; the steps are checked once they settle. */
const CHECK_AFTER_MS = 150

/**
 * What a check of picture `p`'s steps reads besides the plugins, as one string that changes when any of it does: the
 * steps, the picture they start from, its recipe (the model that redraws, the description), and which backends can
 * run what, which says who runs a step, what it costs and whether it can run yet. Not the backend's downloads, which
 * change often and none of that.
 */
export function stepChecksKey(p: ImageParams, backend: BackendInfo): string {
  const backends = backend.backends.map((b) => [b.id, b.ready, b.missing ?? null])
  return JSON.stringify([
    p.steps,
    currentResult(p)?.asset ?? null,
    p.recipe ?? null,
    backend.id,
    backend.ready,
    backends,
    backend.models.map((m) => m.id),
  ])
}

/**
 * What `checkSteps` says of picture `id`'s steps, by step id, checked again whenever what `stepChecksKey` covers or the
 * plugins change; `problem` is why the check itself failed.
 */
function useStepChecks(
  store: Store,
  id: string,
  p: ImageParams,
  kinds: StepKinds,
): { checks: ReadonlyMap<string, StepCheck>; problem?: string } {
  const [state, setState] = useState<{ checks: ReadonlyMap<string, StepCheck>; problem?: string }>({ checks: new Map() })
  const key = useStore(store, (s) => stepChecksKey(p, s.backend))
  useEffect(() => {
    let current = true
    const timer = setTimeout(() => {
      api.checkSteps(id).then(
        (list) => current && setState({ checks: new Map(list.map((c) => [c.id, c])) }),
        (error: unknown) => current && setState({ checks: new Map(), problem: reason(error) }),
      )
    }, CHECK_AFTER_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [id, key, kinds])
  return state
}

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
  return p ? <Timeline store={store} id={id} p={p} step={step} run={run} onStep={onStep} onExit={onExit} /> : null
}

function Timeline({
  store,
  id,
  p,
  step,
  run,
  onStep,
  onExit,
}: {
  store: Store
  id: string
  p: ImageParams
  step: string | null
  run: RunState | undefined
  onStep(step: string | null): void
  onExit(): void
}) {
  const kinds = useEditSteps(store)
  const models = useStore(store, (s) => s.backend.models)
  const { checks, problem } = useStepChecks(store, id, p, kinds)
  const { base, links } = frames(p)
  const stale = staleSteps(links)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const chosen = links.find((l) => l.step.id === step)
  // A picture's edit steps are for its own kind of media: a picture's, as made.
  const media = base && 'kind' in base && base.kind === 'video' ? 'video' : 'image'
  const offered = [...kinds.values()].filter((c) => c.enabled && c.data.media.includes(media))

  const add = (c: Contribution<'editSteps'>, at = p.steps.length) => {
    const created: Step = {
      id: crypto.randomUUID(),
      on: true,
      kind: stepKind(c.plugin, c.id),
      version: c.data.version,
      settings: c.data.defaults,
    }
    setSteps(store, id, [...p.steps.slice(0, at), created, ...p.steps.slice(at)])
    onStep(created.id)
  }
  const change = (sid: string, patch: Partial<Step>) =>
    setSteps(
      store,
      id,
      p.steps.map((s) => (s.id === sid ? { ...s, ...patch } : s)),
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
          kind={kinds.get(chosen.step.kind)}
          link={chosen}
          check={checks.get(chosen.step.id)}
          problem={problem}
          models={models}
          run={run}
          busy={busy}
          onChange={(patch) => change(chosen.step.id, patch)}
          onRun={() => void act.runSteps(id)}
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
              kind={kinds.get(l.step.kind)}
              blocker={checks.get(l.step.id)?.blocker}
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
            offered.map((c) => (
              <MenuItem
                key={stepKind(c.plugin, c.id)}
                picked={false}
                onPick={() => {
                  add(c)
                  close()
                }}
              >
                <span title={c.data.description}>
                  <span className="role-dot" style={{ '--hue': c.data.hue } as CSSProperties} />
                  {c.data.name}
                </span>
              </MenuItem>
            ))
          }
        </Chip>
        {stale.length > 0 &&
          (busy ? (
            <CancelButton onClick={() => void api.cancel(id)} />
          ) : (
            <RunButton label={`运行 ${stale.length} 个步骤`} onClick={() => void act.runSteps(id)} />
          ))}
      </div>
    </div>
  )
}

function StepCard({
  link,
  kind,
  blocker,
  chosen,
  running,
  first,
  last,
  onChoose,
  onToggle,
  onMove,
  onRemove,
}: {
  link: Link
  kind: Contribution<'editSteps'> | undefined
  blocker: string | undefined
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
  const name = kind?.data.name ?? MISSING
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
      style={{ '--hue': kind?.data.hue ?? 0 } as CSSProperties}
    >
      <span className="step-link" />
      <button className="step-face" onClick={onChoose} aria-label={name}>
        {output ? (
          <img src={thumbUrl(output.asset)} alt="" draggable={false} className={fresh ? '' : 'stale'} />
        ) : (
          <span className="step-empty" />
        )}
        {state && <span className="step-state">{state}</span>}
      </button>
      <span className="step-name">{name}</span>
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

/** The chosen step's settings, above the timeline, with what it would make, who runs it and what that costs. */
function StepPanel({
  id,
  kind,
  link,
  check,
  problem,
  models,
  run,
  busy,
  onChange,
  onRun,
}: {
  id: string
  kind: Contribution<'editSteps'> | undefined
  link: Link & { in?: Frame | undefined }
  check: StepCheck | undefined
  problem: string | undefined
  models: Parameters<typeof StepForm>[0]['models']
  run: RunState | undefined
  busy: boolean
  onChange(patch: Partial<Step>): void
  onRun(): void
}) {
  const step = link.step
  const blocker = check?.blocker ?? problem
  const failed = run?.state === 'failed' ? run.message : null
  // Settings saved by an older version of the step show, and are changed, as its plugin brings them up to date.
  const settings = check?.settings ?? step.settings
  const about = [
    check?.output && `${check.output.width}×${check.output.height}`,
    check?.runs,
    check?.costs.length ? check.costs.map(money).join(' + ') : undefined,
  ].filter(Boolean)
  return (
    <div className="step-panel" style={{ '--hue': kind?.data.hue ?? 0 } as CSSProperties}>
      <h3>{kind?.data.name ?? MISSING}</h3>
      <div className="step-body">
        {kind ? (
          <StepForm
            step={kind.data}
            settings={settings}
            input={link.in ?? null}
            models={models}
            onChange={(patch) => onChange({ version: kind.data.version, settings: { ...settings, ...patch } as Step['settings'] })}
          />
        ) : (
          <p className="quiet">这一步来自没有安装或已关闭的插件，可以删除它。</p>
        )}
        {about.length > 0 && <p className="quiet">{about.join(' · ')}</p>}
      </div>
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

/**
 * The chosen step's tool, on the picture itself, in world units over its box `rect`: the one its kind's tool-bound
 * field picks. `frame` is the picture the tool works on.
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
  const kinds = useEditSteps(store)
  const p = readImage(doc.nodes[id])
  const s = p?.steps.find((x) => x.id === step)
  const tool = s && toolOf(kinds, s.kind)
  if (!p || !s || !frame || !tool) return null
  const value = s.settings[tool.key]
  const set = (v: unknown) =>
    setSteps(
      store,
      id,
      p.steps.map((x) => (x.id === s.id ? { ...x, settings: { ...x.settings, [tool.key]: v } as Step['settings'] } : x)),
    )
  const style = { transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h } as CSSProperties
  switch (tool.type) {
    case 'mask':
      return <MaskBrush key={s.id} style={style} frame={frame} mask={typeof value === 'string' ? value : null} onMask={set} />
    case 'pad':
      return <PadHandles style={style} rect={rect} frame={frame} value={value as Sides} onPad={set} />
    case 'crop':
      return <CropFrame style={style} value={(value as Crop | null) ?? null} onCrop={set} />
    case 'trim':
      return null
  }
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

/** The edges to extend: drag a side out; the area added shows as a frame around the picture. */
function PadHandles({
  style,
  rect,
  frame,
  value,
  onPad,
}: {
  style: CSSProperties
  rect: Rect
  frame: Frame
  value: Sides
  onPad(pad: Sides): void
}) {
  const [pad, setPad] = useState(value)
  useEffect(() => setPad(value), [value])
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
function CropFrame({ style, value, onCrop }: { style: CSSProperties; value: Crop | null; onCrop(crop: Crop | null): void }) {
  const [crop, setCrop] = useState<Crop | null>(value)
  useEffect(() => setCrop(value), [value])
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
        else setCrop(value)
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
