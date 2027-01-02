/**
 * An edit step's settings, made from the fields its plugin declares (contributions/editSteps.ts): each plain field as the
 * control for its type, and for the one field that binds an overlay tool, what the tool's work on the picture does not
 * show, such as the ratio of a crop, or the part it has (`area`). The tool itself works on the picture (`EditTool`). A
 * step whose plugin draws a panel of its own (`panel`) shows that one instead, and this one again if the plugin's fails.
 */
import { useMemo, type ReactNode } from 'react'
import type { EditStepContribution, StepField } from '@picreation/plugin-api'
import type { BackendInfo, Contribution } from '@picreation/kernel/shared/api'
import { placeOf, placesOf } from '@picreation/kernel/shared/image'
import { goesByItself, SMALL_TOOLS } from '@picreation/kernel/shared/standing'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import { ChevronDown, FlipAcross, FlipDown, QuarterLeft, QuarterRight } from '../icons'
import { PluginMount } from '../plugins/PluginMount'
import { OWN_MACHINE } from '../labels'
import { useStore, type Store } from '../store'
import { PlaceChoice, TaskModelChoice } from './CardControls'
import { PlaceAction } from './cardControls/RecipeChips'
import { Chip, Choice, Field, NumberField, Slider, Text } from './controls'
import {
  CropRatios,
  FREE,
  RatioField,
  ratioThat,
  readRatio,
  turnCrop,
  turnOf,
  turns,
  turnSize,
  unturnCrop,
  type Crop,
  type Turned,
} from './CropTool'
import { seedField, unmasked } from './editPage'
import { useTaskNeed } from './FirstUse'
import { placeName, taskRows } from './ModelPicker'
import { isPaid, runTaskOn, SmallToolPlace, useTaskPlatform } from './objectPlace'
import { StudioColor } from './studio/PictureSurface'
import { trimClock, type Trim } from './TrimBar'

type Settings = Record<string, unknown>

/** The models a step's model field offers, and where each runs. */
type Offered = Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>

/** The picture a step reads: what an extension's presets are worked out from, and a trim's whole length. */
export interface StepInputSize {
  width: number
  height: number
  /** A video's, in seconds. */
  duration?: number | undefined
}

/** How a number field's value reads beside its slider. */
function formatOf(f: Extract<StepField, { type: 'number' }>): (v: number) => string {
  switch (f.format) {
    case 'percent':
      return (v) => `${Math.round(v * 100)}%`
    case 'signed':
      return (v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`
    case 'factor':
      return (v) => `${v}×`
    case 'seconds':
      return (v) => `${v} 秒`
    case 'plain':
    case undefined: {
      // As many decimals as the step has, so the slider's value never reads longer than what it can be.
      const decimals = f.step === undefined ? 2 : Math.max(0, -Math.floor(Math.log10(f.step)))
      return (v) => v.toFixed(decimals)
    }
  }
}

/**
 * The app's own controls, handed to a plugin's step panel so it looks and behaves like a generated one: each sends its
 * value once the user is done with it, so one change is one undo step. They are the page's, outside the import map.
 */
const KIT = { Field, Text, Slider, NumberField, Choice }

/** How a step's form is told of a change: `onChange` sends it at once, `onType` as it is written, until `onLeave`. */
interface Changes {
  onChange(patch: Settings): void
  /** A continuous change, such as typing or dragging in a colour picker; `composing` while an input method puts words together. */
  onType(patch: Settings, composing: boolean): void
  onLeave(): void
}

interface FormProps extends Changes {
  store: Store
  settings: Settings
  /** The picture the step reads; null while the step before has not made its output yet. */
  input: (StepInputSize & { kind: 'image' | 'video' }) | null
  check: StepCheck | undefined
  models: Offered
  /** The picture's own model, which redraws a part of it while the step has none chosen. */
  own?: string
  /** What stands for the field an overlay tool sets: the part it has, small, or nothing; the tool's own controls without it. */
  area?: ReactNode
}

/**
 * A step's settings: the panel its plugin's page module exports as `panel`, given `{ settings, onChange, input, check,
 * kit }`, or the generated form. A plugin panel that fails to load or throws gives way to the generated form, which
 * says so; one whose plugin is off or has no page module, to the form alone.
 */
export function StepSettings({ step, ...props }: FormProps & { step: Contribution<'editSteps'> }) {
  const { store, settings, onChange, input, check } = props
  const form = <StepForm step={step.data} {...props} />
  if (!step.data.panel) return form
  return (
    <PluginMount
      store={store}
      plugin={step.plugin}
      component={step.data.panel}
      props={{ settings, onChange, input, check, kit: KIT }}
      fallback={form}
      failed={
        <>
          <p className="quiet bad" role="alert">
            插件界面出错，已改用通用设置
          </p>
          {form}
        </>
      }
    />
  )
}

/**
 * The generated form: the words first where a part of the picture is marked, as they say what becomes of it, else the
 * fields as the plugin has them, and then what runs a step that leaves nothing of that to choose. What few people set,
 * the seed and a border's numbers, waits folded under 更多参数.
 */
function StepForm({ step, ...props }: FormProps & { step: Omit<EditStepContribution, 'id'> }) {
  const { settings, onChange, models, own } = props
  const all = Object.entries(step.settings)
  const fields = !unmasked(step, settings, own, models)
    ? all
    : all.flatMap(([key, f]): typeof all =>
        f.type === 'number' && (f.strength || f.feather) ? [] : [[key, f.type === 'text' ? { ...f, ...f.unmasked } : f]],
      )
  const words = fields.some(([, f]) => f.type === 'mask') ? fields.filter(([, f]) => f.type === 'text') : []
  const ordered = [...words, ...fields.filter((f) => !words.includes(f))]
  // Quarter turns and a mirror are pressed as what they do to the picture as it shows (`Turns`).
  const turning = turns(step.settings)
  const turned = turnOf(step.settings, settings)
  const pad = fields.find(([, f]) => f.type === 'pad')?.[0]
  const seed = seedField(fields, props)
  return (
    <>
      {ordered.map(([key, field]) =>
        field.type === 'seed' || (turning && (key === 'rotate' || key === 'flip')) ? null : (
          <StepField key={key} name={key} field={field} turned={turned} {...props} />
        ),
      )}
      {turning && <Turns turned={turned} onChange={onChange} />}
      {!fields.some(([, f]) => f.type === 'model') && <RunsOn check={props.check} />}
      {(typeof seed === 'string' || (pad !== undefined && props.area === undefined)) && (
        <details className="step-more">
          <summary>
            更多参数
            <ChevronDown />
          </summary>
          {pad !== undefined && props.area === undefined && (
            <PadNumbers pad={settings[pad] as Sides} onChange={(value) => onChange({ [pad]: value })} />
          )}
          {typeof seed === 'string' && (
            <SeedField
              value={typeof settings[seed] === 'number' ? settings[seed] : null}
              onChange={(value) => onChange({ [seed]: value })}
            />
          )}
        </details>
      )}
    </>
  )
}

function StepField({
  name: key,
  field: f,
  turned,
  store,
  settings,
  input,
  check,
  models,
  area,
  onChange,
  onType,
  onLeave,
}: FormProps & { name: string; field: StepField; turned: Turned }) {
  const value = settings[key]
  const set = (value: unknown) => onChange({ [key]: value })
  switch (f.type) {
    case 'text':
      return (
        <Field label={f.title}>
          {/* The words a step cannot do without take the keys as it is taken in hand. */}
          <span className="step-words" onBlur={onLeave}>
            <Text
              name={f.title}
              value={typeof value === 'string' ? value : ''}
              placeholder={f.placeholder}
              autoFocus={'required' in f && area === undefined}
              onCommit={set}
              onDraft={(words, _was, composing) => onType({ [key]: words }, composing)}
            />
          </span>
        </Field>
      )
    case 'color':
      // A picker can send many colours in one drag. Opening it again starts another undo step, even without a blur.
      return (
        typeof value === 'string' && (
          <div onBlur={onLeave} onClick={onLeave}>
            <StudioColor label={f.title} value={value} change={(color) => onType({ [key]: color }, false)} />
          </div>
        )
      )
    case 'number':
    case 'boolean':
    case 'choice':
      return <PlainField field={f} value={value} onChange={set} />
    case 'seed':
      return null
    case 'count': {
      const most = Array.from({ length: f.max }, (_, i) => i + 1)
      // A few to pick from, and the one a step has, whichever it is.
      return (
        <Field label={f.title}>
          <Choice
            value={String(value)}
            options={most.filter((n) => n === 1 || n === 2 || n === 4 || n === value).map((n) => ({ value: String(n), label: String(n) }))}
            onChange={(v) => set(Number(v))}
          />
        </Field>
      )
    }
    case 'model':
      return (
        <ModelFields title={f.title} task={f.task} id={typeof value === 'string' ? value : ''} {...{ store, check, models }} pick={set} />
      )
    case 'mask':
      return area
    case 'pad':
      return area === undefined ? <PadRatios pad={value as Sides} input={input} onChange={set} /> : area
    case 'crop':
      return area === undefined ? (
        <CropRatios
          crop={turnCrop((value as Crop | null) ?? null, turned)}
          input={input && turnSize(input, turned)}
          onChange={(crop) => set(unturnCrop(crop, turned))}
        />
      ) : (
        area
      )
    case 'trim': {
      // Nothing trimmed keeps all of the video, as long as it is.
      const kept = (value as Trim | null) ?? (input?.duration ? { start: 0, end: input.duration } : null)
      return (
        <>
          {kept && (
            <Field label={f.title}>
              <span className="trim-times">
                {trimClock(kept.start)} – {trimClock(kept.end)}
              </span>
            </Field>
          )}
          {area}
        </>
      )
    }
  }
}

/** The models `check` says a step runs on, and where they run, in words; empty while no engine is known to run it. */
const ranBy = (check: StepCheck | undefined): { takes: string; runs: string } => ({
  takes: [...new Set(check?.runs?.map((r) => r.model))].join('、'),
  runs: [...new Set(check?.runs?.map((r) => r.backend))].join('、'),
})

/** A field with nothing to choose: what it is, in words on the line its control would take. */
const Told = ({ label, children }: { label: string; children: ReactNode }) => (
  <Field label={label}>
    <span className="step-told">{children}</span>
  </Field>
)

/** What runs a step that has no model of its own to choose, as one that takes the picture's: 放大, say. */
function RunsOn({ check }: Pick<FormProps, 'check'>) {
  const { takes, runs } = ranBy(check)
  if (!takes) return null
  return (
    <div className="step-model">
      <Told label="模型">{takes}</Told>
      <Told label="运行于">{runs}</Told>
    </div>
  )
}

/** The model a step runs on and, beside it, where it runs: with 自动, the ones its check says it takes. */
function ModelFields({
  store,
  title,
  task,
  id,
  check,
  models,
  pick,
}: Pick<FormProps, 'store' | 'check' | 'models'> & { title: string; task: string; id: string; pick(id: string): void }) {
  const able = taskRows(models, task)
  const eligible = able.find((r) => r.model.id === id)?.places
  const tasks = useMemo(() => [task] as const, [task])
  const need = useTaskNeed(store, tasks)
  const here = useStore(store, (s) => OWN_MACHINE[s.server ? 'server' : 'here'].name)
  const platform = useTaskPlatform(store, SMALL_TOOLS.has(task) ? task : '')
  const away = platform?.place.model === id
  const { takes, runs } = ranBy(check)
  // What is still to fetch is what it will run on, and where.
  const coming = need?.setup?.models.find(({ item }) => item.capabilities?.some((c) => c === task))?.item.name
  const auto = takes || coming || ''
  const name = id ? (models.models.find((m) => m.id === id)?.name ?? id) : auto || '自动'
  const at = id ? placeOf(models, id) : undefined
  const places = placesOf(models, id)
  // Its one place is still asked for where it is paid by the time.
  const where = at !== undefined && places.length < 2 ? placeName(models, at).name : places.length ? undefined : need?.setup ? here : runs
  const only = able[0]?.model
  // A small tool runs on a model that costs, such as a platform's, or was not made for it, only where that is chosen here.
  const asked = !!only && SMALL_TOOLS.has(task) && (isPaid(models, only.id) || !goesByItself(only, task))
  // With one model able to run it, or none, and that one or 自动 kept, there is nothing to choose; a model kept that is
  // no longer offered keeps the menu, to go to the one that can run it or back to 自动.
  const fixed = able.length <= 1 && (id === '' || id === only?.id) && !asked
  const choose = (model: string) => {
    pick(model)
    // Off what the card had the tool run on for a price, the next such step starts on nothing that costs either.
    if (SMALL_TOOLS.has(task) && !isPaid(models, model)) runTaskOn(store, task)
  }
  return (
    <div className="step-model">
      {fixed ? (
        <Told label={title}>{id ? name : (only?.name ?? name)}</Told>
      ) : (
        <Field label={title}>
          <Chip
            label={<span className="card2d-value">{name}</span>}
            title={id ? `${title}：${name}` : `${title}：自动${auto && `（${auto}）`}`}
            wide
          >
            {(close) => <TaskModelChoice store={store} task={task} model={id} pick={choose} close={close} />}
          </Chip>
        </Field>
      )}
      {need && platform && (id === '' || away) ? (
        <Field label="运行于">
          <SmallToolPlace store={store} tasks={tasks} platform={platform} away={away} wide onPick={pick} />
        </Field>
      ) : where === undefined ? (
        <Field label="运行于">
          <PlaceAction store={store} model={id} places={eligible ?? []}>
            <Chip
              label={<span className="card2d-value">{at === undefined ? '未选运行位置' : placeName(models, at).name}</span>}
              warn={at === undefined}
              wide
            >
              {(close) => <PlaceChoice store={store} model={id} tier="" {...(eligible && { places: eligible })} close={close} />}
            </Chip>
          </PlaceAction>
        </Field>
      ) : (
        // Its place is kept until the first check answers, so nothing moves as that comes.
        (where || (check === undefined && able.length > 0)) && <Told label="运行于">{where}</Told>
      )}
    </div>
  )
}

/**
 * A quarter turn either way and the two mirrors of the picture as it shows, turned as `turned` already, each one change.
 * The step turns it before it mirrors it, so a mirrored picture turns the other way round.
 */
function Turns({ turned: { rotate, flip }, onChange }: { turned: Turned; onChange(patch: Settings): void }) {
  const by = (degrees: number, mirror: boolean) => onChange({ rotate: (rotate + degrees) % 360, flip: flip !== mirror })
  return (
    <Field label="旋转与翻转">
      <span className="step-turns">
        <button className="chip" onClick={() => by(flip ? 90 : 270, false)}>
          <QuarterLeft />
          左转 90°
        </button>
        <button className="chip" onClick={() => by(flip ? 270 : 90, false)}>
          <QuarterRight />
          右转 90°
        </button>
        <button className="chip" aria-label="水平翻转" data-tip="水平翻转" onClick={() => by(0, true)}>
          <FlipAcross />
          水平
        </button>
        <button className="chip" aria-label="垂直翻转" data-tip="垂直翻转" onClick={() => by(180, true)}>
          <FlipDown />
          垂直
        </button>
      </span>
    </Field>
  )
}

/** The kinds of field every form has: words, a number, on or off, one of some options. */
type Plain = Extract<StepField, { type: 'text' | 'number' | 'boolean' | 'choice' }>

/** A field of a kind every form has, as a step's panel and the inspector's plugin fields draw it. */
export function PlainField({ field: f, value, onChange }: { field: Plain; value: unknown; onChange(value: unknown, was?: unknown): void }) {
  switch (f.type) {
    case 'text':
      return (
        <Field label={f.title}>
          <Text value={typeof value === 'string' ? value : ''} placeholder={f.placeholder} onCommit={onChange} />
        </Field>
      )
    case 'number': {
      const n = typeof value === 'number' ? value : 0
      return (
        <Field label={f.title}>
          {f.min !== undefined && f.max !== undefined ? (
            <Slider
              name={f.title}
              value={n}
              min={f.min}
              max={f.max}
              step={f.step ?? (f.integer ? 1 : 0.01)}
              format={formatOf(f)}
              scale={f.format === 'percent' || f.format === 'signed' ? 100 : 1}
              onCommit={onChange}
            />
          ) : (
            <NumberField value={n} min={f.min ?? -(2 ** 31)} max={f.max ?? 2 ** 31} onCommit={onChange} />
          )}
        </Field>
      )
    }
    case 'boolean':
      return (
        <Field label={f.title}>
          <Choice
            value={value === true ? 'on' : 'off'}
            options={[
              { value: 'off', label: '关' },
              { value: 'on', label: '开' },
            ]}
            onChange={(v) => onChange(v === 'on')}
          />
        </Field>
      )
    case 'choice':
      return (
        <Field label={f.title}>
          <Choice
            value={String(value)}
            options={f.options.map((o) => ({ value: String(o.value), label: o.title }))}
            onChange={(v) => onChange(f.options.find((o) => String(o.value) === v)?.value)}
          />
        </Field>
      )
  }
}

/** A seed: a new one each run, or one kept, so the same settings draw the same picture. */
function SeedField({ value, onChange }: { value: number | null; onChange(value: number | null): void }) {
  return (
    <Field label="种子">
      <Choice
        value={value === null ? 'random' : 'fixed'}
        options={[
          { value: 'random', label: '随机' },
          { value: 'fixed', label: '固定' },
        ]}
        onChange={(v) => onChange(v === 'random' ? null : 0)}
      />
      {value !== null && <NumberField value={value} min={0} max={2 ** 32 - 1} onCommit={onChange} />}
    </Field>
  )
}

export type Sides = { left: number; top: number; right: number; bottom: number }

/**
 * The border that makes a `w`×`h` picture the smallest of `ratio` that holds it, as wide on either side; a quarter of the
 * picture all round where it has that ratio, within 2% as its size chip calls it (`shapeOf`), so a pick always adds some.
 */
function padTo(ratio: number, w: number, h: number): Sides {
  const [x, y] = Math.abs(w / h / ratio - 1) < 0.02 ? [w / 4, h / 4] : [Math.max(0, h * ratio - w) / 2, Math.max(0, w / ratio - h) / 2]
  return { left: Math.round(x), right: Math.round(x), top: Math.round(y), bottom: Math.round(y) }
}

/** The size border `pad` makes a picture of `w`×`h`, and its ratio by name: 自由 for no border and for no such ratio. */
function padded(pad: Sides, w: number, h: number): { wide: number; tall: number; name: string } {
  const [wide, tall] = [w + pad.left + pad.right, h + pad.top + pad.bottom]
  const has = (ratio: number) => Math.abs(wide - tall * ratio) <= Math.max(1, ratio)
  return { wide, tall, name: wide === w && tall === h ? FREE : ratioThat(has, w / h, tall > wide) }
}

/** The ratio border `pad` widens a picture of `size` to, as its tile reads; null for no border and for no such ratio. */
export function padRatio(pad: Sides, size: { width: number; height: number }): string | null {
  const { wide, tall, name } = padded(pad, size.width, size.height)
  return name === FREE ? null : readRatio(name, tall > wide)
}

/** The ratios to extend a picture to, of the border it has the one that makes. */
function PadRatios({ pad, input, onChange }: { pad: Sides; input: StepInputSize | null; onChange(pad: Sides): void }) {
  const [w, h] = [input?.width ?? 1024, input?.height ?? 1024]
  const { wide, tall, name } = padded(pad, w, h)
  return (
    <RatioField
      name={name}
      aspect={w / h}
      upright={tall > wide}
      why={wide === tall ? '正方形不分横竖' : undefined}
      onPick={(_, ratio) => ratio !== null && onChange(padTo(ratio, w, h))}
      onTurn={() => onChange(padTo(tall / wide, w, h))}
    />
  )
}

/** The border an extension adds, side by side in pixels, for one that has to be exact. */
function PadNumbers({ pad, onChange }: { pad: Sides; onChange(pad: Sides): void }) {
  return (
    <div className="pad-grid">
      {(['left', 'top', 'right', 'bottom'] as const).map((side) => (
        <Field key={side} label={{ left: '左', top: '上', right: '右', bottom: '下' }[side]}>
          <span className="step-unit">
            <NumberField value={pad[side]} min={0} max={2048} onCommit={(v) => onChange({ ...pad, [side]: v })} />
            <span className="step-unit-suffix">px</span>
          </span>
        </Field>
      ))}
    </div>
  )
}
