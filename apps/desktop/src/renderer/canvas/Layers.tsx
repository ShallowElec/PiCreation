/**
 * An open picture's details: a stack of cards under the picture, each with its own colour, its title and its settings
 * in short, so the stack reads as an overview. Its own settings come first, then the detail sections the contributions
 * index lists that the page draws, such as the read-only 流程. The card the camera faces slides out of the stack beside
 * it and turns into the place its settings are edited; when the camera moves on, it slides back into its slot. It is the
 * same card all the way, so nothing appears from nowhere.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ProjectDocument } from '@picreation/core'
import type { ControlChoice } from '@picreation/plugin-api'
import { thumbUrl, type Contribution, type RunState } from '@picreation/kernel/shared/api'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import {
  canMake,
  currentResult,
  fitChange,
  inputEdges,
  offersFor,
  readImage,
  roleName,
  stillOf,
  type Freshness,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { addTriggers, droppedTriggers, dropTriggers, loraTriggers } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { api } from '../bridge'
import { CancelButton, RunButton } from '../icons'
import { byFamily, loraName, tierName } from '../labels'
import { duration } from '../motion'
import { PluginMount } from '../plugins/PluginMount'
import { useWhenContext, visible } from '../registry'
import { sparkleOutline } from '../sparkle'
import { holds, useStore, type Store } from '../store'
import { cardTransform, depthScale, FACING, LAYER_WIDTH, PERSPECTIVE, PULLED, type Point, type Rect } from './camera'
import { Chip, Choice, Field, MenuItem, Slider } from './controls'
import { flowLines, PipelineView } from './PipelineView'
import { runLabel, statusOf } from './RecipeBar'
import { RunStatus } from './RunStatus'

/** The layers from the top of the stack down; the picture itself is the top one. Each card has a hue of its own. */
const LAYERS = [
  { name: '画面', hue: 0 },
  { name: '采样', hue: 62 },
  { name: 'LoRA', hue: 305 },
  { name: '模型', hue: 205 },
  { name: '输入', hue: 22 },
] as const

/** One card of an open picture's details; `section` is the id of the detail section it shows, if it is one. */
export interface DetailLayer {
  name: string
  hue: number
  section?: string
}

/** The detail sections the page draws, by their contribution's id: each one's hue, its card's lines and its body. */
const SECTION_VIEWS: Record<
  string,
  { hue: number; lines(doc: ProjectDocument, id: string): string[]; Body(props: { store: Store; id: string }): ReactNode }
> = {
  flow: { hue: 160, lines: flowLines, Body: PipelineView },
}

/**
 * The open picture's detail cards: its own, then the detail sections the contributions index shows in the page's
 * context, by `order`. A plugin's section has nothing to draw until plugins can bring page code, so only those the page
 * draws are cards.
 */
export function useDetailLayers(store: Store): DetailLayer[] {
  const sections = useDetailSections(store)
  return useMemo(
    () => [
      ...LAYERS,
      ...sections.flatMap((e) => {
        const section = contributionId(e)
        const view = SECTION_VIEWS[section]
        return view ? [{ name: e.data.title, hue: view.hue, section }] : []
      }),
    ],
    [sections],
  )
}

/** The detail sections the contributions index shows in the page's context, by `order`, the page's own and plugins'. */
export function useDetailSections(store: Store): Contribution<'detailSections'>[] {
  const { entries } = useStore(store, (s) => s.contributions)
  const context = useWhenContext(store)
  return useMemo(
    () =>
      visible(
        entries.filter((e): e is Contribution<'detailSections'> => e.kind === 'detailSections'),
        context,
      ),
    [entries, context],
  )
}

/**
 * The body of detail section `entry` of picture `id`: the page's own, or the component its plugin's page module exports
 * by the section's id, as a plugin's node type is drawn.
 */
export function SectionBody({ store, id, entry }: { store: Store; id: string; entry: Contribution<'detailSections'> }) {
  const own = entry.plugin === APP ? SECTION_VIEWS[entry.id] : undefined
  return own ? <own.Body store={store} id={id} /> : <PluginMount store={store} plugin={entry.plugin} component={entry.id} props={{ id }} />
}

/** How close the pulled-out card may come to the window's edges. */
const MARGIN = { side: 24, top: 64 }

const fixed = (digits: number) => (v: number) => v.toFixed(digits)
const hue = (layer: DetailLayer | undefined) => ({ '--hue': layer?.hue ?? 0 }) as CSSProperties

/** Each layer's settings in a line or two, for the face of its card. */
export function useSummaries(store: Store, id: string): string[][] {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const layers = useDetailLayers(store)
  const r = readImage(doc.nodes[id])?.recipe
  if (!r) return []
  const inputs = inputEdges(doc, id).map(({ edge, role }) => `${roleName[role]} ${readImage(doc.nodes[edge.from.node])?.name ?? '未命名'}`)
  const offers = offersFor(backend, r.model)
  return [
    [],
    [`${r.sampler} · ${r.scheduler}`, `${r.steps} 步 · CFG ${r.cfg} · shift ${r.shift}`],
    r.loras.length ? r.loras.map((l) => `${loraName(offers, l.id)} · ${l.strength.toFixed(2)}`) : ['无'],
    [
      backend.models.find((m) => m.id === r.model)?.name ?? '模型不可用',
      `档位：${tierName(r.tier)} · VAE：${r.vae ? (offers.vaes.find((v) => v.id === r.vae)?.name ?? '不可用') : '默认'}`,
    ],
    inputs.length ? inputs : ['无'],
    ...layers.slice(LAYERS.length).map((l) => (l.section ? (SECTION_VIEWS[l.section]?.lines(doc, id) ?? []) : [])),
  ]
}

function Face({ layer, lines }: { layer: DetailLayer | undefined; lines: string[] }) {
  return (
    <div className="face" style={{ transform: FACING }}>
      <span className="layer-name">{layer?.name}</span>
      {lines.slice(0, 3).map((line) => (
        <span key={line} className="layer-line">
          {line}
        </span>
      ))}
    </div>
  )
}

/** The detail cards under the open picture, each the picture's size. A card that is pulled out leaves its slot empty. */
export function LayerCards({
  store,
  id,
  rect,
  focused,
  out,
}: {
  store: Store
  id: string
  rect: Rect
  focused: number
  out: ReadonlySet<number>
}) {
  const lines = useSummaries(store, id)
  const layers = useDetailLayers(store)
  return (
    <>
      {layers.map(
        (layer, i) =>
          i > 0 && (
            <div
              key={layer.name}
              className={`layer${i === focused ? ' focused' : ''}`}
              data-layer={i}
              style={{
                ...hue(layer),
                width: LAYER_WIDTH,
                height: LAYER_WIDTH * (rect.h / rect.w),
                transform: cardTransform(rect, i, 'var(--depth)'),
                visibility: out.has(i) ? 'hidden' : undefined,
              }}
            >
              <Face layer={layer} lines={lines[i] ?? []} />
            </div>
          ),
      )}
    </>
  )
}

/** How long, in ms, a card takes to come out of the stack or go back in, the whole way. */
const FLIGHT_MS = 480
/** How long, in ms, an open card's settings take to fade before it goes back. */
const SETTLE_MS = 120
/**
 * How far in front of the canvas, in px, a card flies to: in front of every card of the stack, so the stack never
 * cuts into it. It is drawn smaller there by just as much as the perspective makes it bigger.
 */
const FRONT = 1000

const ease = (t: number) => 1 - (1 - t) ** 3

/** Element-box-to-placement map scaled to the unit square, so two placements of different sizes can be mixed. */
const unit = (m: DOMMatrix, w: number, h: number) => m.multiply(new DOMMatrix().scale(w, h, 1))
function mix(a: DOMMatrix, b: DOMMatrix, t: number): DOMMatrix {
  const x = a.toFloat64Array()
  const y = b.toFloat64Array()
  return DOMMatrix.fromFloat64Array(x.map((v, i) => v + ((y[i] ?? v) - v) * t))
}

export interface Flight {
  layer: number
  /** True while the card should be out; false sends it back into its slot. */
  out: boolean
}

interface FlightProps {
  store: Store
  id: string
  flight: Flight
  rect: Rect
  run: RunState | undefined
  freshness: Freshness
  /** The world layer, where the card flies so the stack overlaps it as it should. */
  world: HTMLElement
  /** The world layer's transform as it is now. */
  worldMatrix(): DOMMatrix
  /** Where its slot's middle shows on screen once the camera is at rest; it comes out level with it. */
  centre(): Point
  viewport: { w: number; h: number }
  onBack(): void
}

/**
 * A detail card out of the stack, or on its way. It flies inside the 3D scene: every corner goes in a straight line
 * from its place in the stack to its place beside it, in front of the stack, while its colour gives way to the plain
 * panel colour. There it hands over to a flat copy on screen, the same size in the same place, which holds the
 * settings; going back, the settings fade and the card flies the same way home.
 */
export function CardFlight({ store, id, flight, rect, run, freshness, world, worldMatrix, centre, viewport, onBack }: FlightProps) {
  const content = useCardContent(store, id, flight.layer, run, freshness)
  const lines = useSummaries(store, id)[flight.layer] ?? []
  const layer = useDetailLayers(store)[flight.layer]
  const panel = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  // Its settings show a frame after the card is open, so they fade in rather than appear.
  const [shown, setShown] = useState(false)
  const motion = useRef({ t: 0, frame: 0, target: null as { x: number; y: number; w: number; h: number } | null })
  const cardH = (LAYER_WIDTH * rect.h) / rect.w
  // The open card is laid out at PULLED.width and shown `s` times that, like the stack it came out of.
  const s = depthScale(viewport)
  const tallest = (viewport.h - 2 * MARGIN.top) / s

  // Where the open card goes, on screen: beside its slot, as tall as its settings, measured before the first frame.
  const measure = () => {
    const h = s * Math.min(tallest, Math.max(cardH, panel.current?.offsetHeight ?? cardH))
    const w = PULLED.width * s
    const at = centre()
    return {
      x: Math.min(at.x + PULLED.from * s, viewport.w - MARGIN.side - w),
      y: Math.max(MARGIN.top, Math.min(at.y - h / 2, viewport.h - MARGIN.top - h)),
      w,
      h,
    }
  }

  /** Puts the flying card at `t` of the way out: 0 is its slot, 1 the open place. */
  const place = (t: number) => {
    const el = card.current
    const to = motion.current.target
    if (!el || !to) return
    const o = { x: viewport.w / 2, y: viewport.h / 2 }
    const k = (PERSPECTIVE - FRONT) / PERSPECTIVE
    const front = new DOMMatrix().translate(o.x + (to.x - o.x) * k, o.y + (to.y - o.y) * k, FRONT).scale(k, k, 1)
    const slot = unit(new DOMMatrix(cardTransform(rect, flight.layer, 1)), LAYER_WIDTH, cardH)
    const out = unit(worldMatrix().inverse().multiply(front), to.w, to.h)
    const w = LAYER_WIDTH + (to.w - LAYER_WIDTH) * t
    const h = cardH + (to.h - cardH) * t
    el.style.width = `${w}px`
    el.style.height = `${h}px`
    el.style.transform = mix(slot, out, t)
      .multiply(new DOMMatrix().scale(1 / w, 1 / h, 1))
      .toString()
    el.querySelector<HTMLElement>('.plain')?.style.setProperty('opacity', String(t))
    // The title faces the camera of the tilted stack, so it gives way with the colour as the card turns flat to the window.
    el.querySelector<HTMLElement>('.face')?.style.setProperty('opacity', String(1 - t))
  }

  /** Moves the card from where it is to `goal` (0 or 1), at the same pace whatever is left of the way. */
  const fly = (goal: 0 | 1, done: () => void) => {
    const m = motion.current
    cancelAnimationFrame(m.frame)
    const from = m.t
    const ms = duration('flight', FLIGHT_MS * Math.abs(goal - from))
    const t0 = performance.now()
    const step = (now: number) => {
      const k = ms === 0 ? 1 : Math.min(1, (now - t0) / ms)
      m.t = from + (goal - from) * ease(k)
      place(m.t)
      // The card sheds a little starlight from its edges as it flies.
      const box = card.current?.getBoundingClientRect()
      if (box && k < 1) sparkleOutline({ x: box.x, y: box.y, w: box.width, h: box.height }, 1)
      if (k < 1) m.frame = requestAnimationFrame(step)
      else done()
    }
    step(t0)
  }

  useLayoutEffect(() => {
    const m = motion.current
    if (flight.out) {
      m.target = measure()
      fly(1, () => setOpen(true))
      return
    }
    // Going back: an open card first lets its settings fade, then flies.
    if (open) {
      setShown(false)
      const timer = setTimeout(() => {
        setOpen(false)
        fly(0, onBack)
      }, SETTLE_MS)
      return () => clearTimeout(timer)
    }
    fly(0, onBack)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a flight starts when the card is sent out or back, from wherever it is
  }, [flight.out])

  useEffect(() => () => cancelAnimationFrame(motion.current.frame), [])
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => setShown(true))
    return () => cancelAnimationFrame(frame)
  }, [open])

  const target = motion.current.target
  return (
    <>
      {createPortal(
        <div ref={card} className="layer focused flying" style={{ ...hue(layer), visibility: open ? 'hidden' : undefined }}>
          <Face layer={layer} lines={lines} />
          <div className="plain" />
        </div>,
        world,
      )}
      <div
        ref={panel}
        className={`pulled${shown ? ' shown' : ''}`}
        style={{
          width: PULLED.width,
          minHeight: cardH,
          maxHeight: tallest,
          transform: target ? `translate(${target.x}px, ${target.y}px) scale(${s})` : undefined,
          visibility: open ? undefined : 'hidden',
        }}
      >
        <h3>{layer?.name}</h3>
        <div className="pulled-body">{content?.body}</div>
        <div className="pulled-foot">{content?.foot}</div>
      </div>
    </>
  )
}

/**
 * The settings of picture `id`'s own detail cards, by layer (the first, the picture itself, has none), and its VAE field,
 * which the model card holds too; null for a picture without a recipe.
 */
export function useDetailBodies(store: Store, id: string): { bodies: ReactNode[]; vae: ReactNode } | null {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  // One switch for the picture's LoRA, VAE and adapter pickers: whether they list those made for other base models.
  const [all, setAll] = useState(false)
  const p = readImage(doc.nodes[id])
  if (!p?.recipe) return null
  const recipe = p.recipe
  const set = (patch: Parameters<typeof act.setRecipe>[2]) => void act.setRecipe(store, id, patch)
  const inputs = inputEdges(doc, id)
  // The pickers list what the backend that runs the recipe's model offers, which need not be the active one.
  const offers = offersFor(backend, recipe.model)
  const family = backend.models.find((m) => m.id === recipe.model)?.family
  const unused = byFamily(
    offers.loras.filter((l) => !recipe.loras.some((x) => x.id === l.id)),
    family,
    all,
  )
  const vaes = byFamily(offers.vaes, family, all, recipe.vae)
  // A LoRA's trigger words come and go with it in the same change, so one undo takes back both. The description goes
  // along only when the words change it, built on the latest text, so typing sent a moment before is not undone.
  const setLoras = (loras: Recipe['loras'], rewrite: (prompt: string) => string) => {
    const before = act.latestPrompt(store, id)
    const prompt = rewrite(before)
    set(prompt === before ? { loras } : { loras, prompt })
  }
  const addLora = (lora: string) =>
    setLoras([...recipe.loras, { id: lora, strength: 0.8 }], (prompt) => addTriggers(prompt, loraTriggers(offers.loras, library, lora)))
  const removeLora = (i: number) => {
    const loras = recipe.loras.filter((_, j) => j !== i)
    setLoras(loras, (prompt) => dropTriggers(prompt, droppedTriggers(offers.loras, library, recipe.loras, loras)))
  }
  const limits = backend.models.find((m) => m.id === recipe.model)?.limits
  const vae = (
    <Field label="VAE">
      <Choice
        value={recipe.vae}
        options={[
          { value: '', label: '模型自带' },
          ...vaes.shown.map(({ choice: v, other }) => ({ value: v.id, label: other ? `${v.name} · ${OTHER_FAMILY}` : v.name })),
        ]}
        onChange={(vae) => set({ vae })}
      />
      <ShowAll others={vaes.others} all={all} onChange={setAll} />
    </Field>
  )

  const bodies: ReactNode[] = [
    null,
    <>
      <Field label="采样器">
        <Choice
          value={recipe.sampler}
          options={offers.samplers.map((s) => ({ value: s, label: s }))}
          onChange={(sampler) => set({ sampler })}
        />
      </Field>
      <Field label="调度器">
        <Choice
          value={recipe.scheduler}
          options={offers.schedulers.map((s) => ({ value: s, label: s }))}
          onChange={(scheduler) => set({ scheduler })}
        />
      </Field>
      <Field label="步数">
        <Slider
          value={recipe.steps}
          min={limits?.steps?.min ?? 1}
          max={limits?.steps?.max ?? 60}
          step={1}
          onCommit={(steps) => set({ steps })}
        />
      </Field>
      <Field label="CFG">
        <Slider value={recipe.cfg} min={0} max={12} step={0.5} format={fixed(1)} onCommit={(cfg) => set({ cfg })} />
      </Field>
      <Field label="Shift">
        <Slider value={recipe.shift} min={1} max={12} step={0.5} format={fixed(1)} onCommit={(shift) => set({ shift })} />
      </Field>
    </>,
    <>
      {recipe.loras.length === 0 && <p className="quiet">没有用 LoRA。</p>}
      {recipe.loras.map((lora, i) => (
        <div key={lora.id} className="lora-row">
          <span>{loraName(offers, lora.id)}</span>
          <Slider
            value={lora.strength}
            min={0}
            max={1.5}
            step={0.05}
            format={fixed(2)}
            onCommit={(strength) => set({ loras: recipe.loras.map((l, j) => (j === i ? { ...l, strength } : l)) })}
          />
          <CancelButton small label="去掉这个 LoRA" onClick={() => removeLora(i)} />
        </div>
      ))}
      {(unused.shown.length > 0 || unused.others > 0) && (
        <div className="family-row">
          {unused.shown.length > 0 && (
            <Chip label="+ 添加 LoRA">
              {(close) =>
                unused.shown.map(({ choice: l, other }) => (
                  <MenuItem
                    key={l.id}
                    picked={false}
                    onPick={() => {
                      addLora(l.id)
                      close()
                    }}
                  >
                    {l.name}
                    {other && <span className="quiet-inline">{OTHER_FAMILY}</span>}
                  </MenuItem>
                ))
              }
            </Chip>
          )}
          <ShowAll others={unused.others} all={all} onChange={setAll} />
        </div>
      )}
    </>,
    <>
      <Field label="模型">
        <Choice
          value={recipe.model}
          options={backend.models.filter((m) => canMake(backend, m.id, recipe.output)).map((m) => ({ value: m.id, label: m.name }))}
          onChange={(model) => set(fitChange(recipe, { model }, backend))}
        />
      </Field>
      <Field label="档位">
        <Choice
          value={recipe.tier}
          options={(backend.models.find((m) => m.id === recipe.model)?.tiers ?? []).map((t) => ({ value: t, label: tierName(t) }))}
          onChange={(tier) => set({ tier })}
        />
      </Field>
      {vae}
    </>,
    <>
      {inputs.length === 0 && <p className="quiet">没有输入。把别的图右边的点拖到这张图上，它就成了参考、重绘或构图。</p>}
      {inputs.map(({ edge, role }) => {
        const source = readImage(doc.nodes[edge.from.node])
        const r = source && currentResult(source)
        const still = r && stillOf(r)
        return (
          <div key={edge.id} className="input-row">
            {still ? <img src={thumbUrl(still)} alt="" /> : <span className="thumb-empty" />}
            <span>
              {roleName[role]} · {source?.name ?? '?'}
            </span>
            <CancelButton small label="断开" onClick={() => void act.disconnect(store, edge.id)} />
          </div>
        )
      })}
      {inputs.some((i) => i.role === 'init') && (
        <Field label="重绘强度">
          <Slider value={recipe.strength} min={0} max={1} step={0.05} format={fixed(2)} onCommit={(strength) => set({ strength })} />
        </Field>
      )}
      {inputs.some((i) => i.role === 'control') && (
        <ControlFields recipe={recipe} controls={offers.controls} family={family} all={all} onAll={setAll} set={set} />
      )}
    </>,
  ]
  return { bodies, vae }
}

/** The settings on detail card `layer` of picture `id`, and its run button, each only as far as the page's token allows. */
export function useCardContent(
  store: Store,
  id: string,
  layer: number,
  run: RunState | undefined,
  freshness: Freshness,
): { body: ReactNode; foot: ReactNode } | null {
  const own = useDetailBodies(store, id)
  const section = useDetailLayers(store)[layer]?.section
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const Section = section === undefined ? undefined : SECTION_VIEWS[section]?.Body
  if (!own) return null
  const busy = run?.state === 'running' || run?.state === 'queued'
  const status = statusOf(run, freshness)
  return {
    // As in the recipe bar, one switch for every field of the card.
    body: (
      <fieldset className="bar-fields" disabled={!mayEdit}>
        {Section ? <Section store={store} id={id} /> : own.bodies[layer]}
      </fieldset>
    ),
    foot: (
      <>
        <RunStatus
          store={store}
          status={status}
          run={run}
          className="bar-status"
          {...(mayRun ? { onFix: (index: number) => void act.applyFix(id, index) } : {})}
        />
        {mayRun &&
          (busy ? (
            <CancelButton onClick={() => void api.cancel(id)} />
          ) : (
            <RunButton label={runLabel(run, freshness)} onClick={() => void act.run(store, [id])} />
          ))}
      </>
    ),
  }
}

/** Marks a choice made for another base model than the recipe's model, once 显示全部 lists it. */
const OTHER_FAMILY = '不同基础模型'

/** Lists the choices made for other base models too, or hides them again; only there while a picker hides some. */
function ShowAll({ others, all, onChange }: { others: number; all: boolean; onChange(all: boolean): void }) {
  if (!others) return null
  return (
    <button
      className="show-all"
      role="switch"
      aria-checked={all}
      title={`另有 ${others} 个是为其他基础模型做的`}
      onClick={() => onChange(!all)}
    >
      显示全部
    </button>
  )
}

/**
 * How a layout input steers the picture: which adapter, which kind of control image, how strongly, and when. The
 * adapters listed are those for the model's base-model `family` unless `all`.
 */
function ControlFields({
  recipe,
  controls,
  family,
  all,
  onAll,
  set,
}: {
  recipe: Recipe
  controls: ControlChoice[]
  family: string | undefined
  all: boolean
  onAll(all: boolean): void
  set(patch: Partial<Recipe>): void
}) {
  // No adapter picked runs with the backend's first, whatever its family, so that is the one shown picked.
  const adapter = controls.find((c) => c.id === recipe.control.adapter) ?? controls[0]
  const listed = byFamily(controls, family, all, adapter?.id)
  const change = (patch: Partial<Recipe['control']>) => set({ control: { ...recipe.control, ...patch } })
  return (
    <>
      {controls.length > 1 && (
        <Field label="构图适配器">
          <Choice
            value={adapter?.id ?? ''}
            options={listed.shown.map(({ choice: c, other }) => ({ value: c.id, label: other ? `${c.name} · ${OTHER_FAMILY}` : c.name }))}
            onChange={(id) => change({ adapter: id, kind: controls.find((c) => c.id === id)?.kinds[0] ?? recipe.control.kind })}
          />
          <ShowAll others={listed.others} all={all} onChange={onAll} />
        </Field>
      )}
      <Field label="构图依据">
        <Choice
          value={recipe.control.kind}
          options={(adapter?.kinds ?? []).map((k) => ({ value: k, label: controlKindName[k] ?? k }))}
          onChange={(kind) => change({ kind })}
        />
      </Field>
      <Field label="构图强度">
        <Slider
          value={recipe.control.strength}
          min={0}
          max={2}
          step={0.05}
          format={fixed(2)}
          onCommit={(strength) => change({ strength })}
        />
      </Field>
      <Field label="从第几成步数开始">
        <Slider
          value={recipe.control.start}
          min={0}
          max={1}
          step={0.05}
          format={fixed(2)}
          onCommit={(start) => change({ start: Math.min(start, recipe.control.end) })}
        />
      </Field>
      <Field label="到第几成步数结束">
        <Slider
          value={recipe.control.end}
          min={0}
          max={1}
          step={0.05}
          format={fixed(2)}
          onCommit={(end) => change({ end: Math.max(end, recipe.control.start) })}
        />
      </Field>
    </>
  )
}

const controlKindName: Record<string, string> = { depth: '深度', color: '颜色' }
