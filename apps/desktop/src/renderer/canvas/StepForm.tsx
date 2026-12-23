/**
 * An edit step's panel, made from the fields its plugin declares (contributions/editSteps.ts): each plain field as the
 * control for its type, and for the one field that binds an overlay tool, what the tool's work on the picture does not
 * show, such as the presets of an extension's border. The tool itself works on the picture (`EditTool`). A step whose
 * plugin draws a panel of its own (`panel`) shows that one instead, and this one again if the plugin's fails.
 */
import type { EditStepContribution, StepField } from '@picreation/plugin-api'
import type { BackendInfo, Contribution } from '@picreation/kernel/shared/api'
import { placeOf, placesOf } from '@picreation/kernel/shared/image'
import { SMALL_TOOLS } from '@picreation/kernel/shared/standing'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import { Models } from '../icons'
import { PluginMount } from '../plugins/PluginMount'
import { useStore, type Store } from '../store'
import { Chip as Badge, Unavailable } from '../ui/labels'
import { PlaceChoice, TaskModelChoice } from './CardControls'
import { Chip, Choice, Field, NumberField, Slider, Text } from './controls'
import { CropRatios, type Crop } from './CropTool'
import { MaskPanel } from './MaskTool'
import { placeName, taskRows } from './ModelPicker'
import { runTaskOn } from './objectPlace'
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

/**
 * A step's settings: the panel its plugin's page module exports as `panel`, given `{ settings, onChange, input, check,
 * kit }`, or the generated form. A plugin panel that fails to load or throws gives way to the generated form, which
 * says so; one whose plugin is off or has no page module, to the form alone.
 */
export function StepSettings({
  store,
  step,
  settings,
  input,
  check,
  models,
  cannotSelect,
  objectAsked,
  onChange,
}: {
  store: Store
  step: Contribution<'editSteps'>
  settings: Settings
  input: (StepInputSize & { kind: 'image' | 'video' }) | null
  check: StepCheck | undefined
  models: Offered
  /** Why no backend can select an object for a mask now, when none can. */
  cannotSelect: string | undefined
  objectAsked?: boolean | undefined
  onChange(patch: Settings): void
}) {
  // The models the check says the step runs on, which 自动 resolves to.
  const resolved = [...new Set(check?.runs?.map((r) => r.model))].join('、')
  const form = (
    <StepForm
      store={store}
      step={step.data}
      settings={settings}
      input={input}
      models={models}
      resolved={resolved}
      cannotSelect={cannotSelect}
      objectAsked={objectAsked}
      onChange={onChange}
    />
  )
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

function StepForm({
  store,
  step,
  settings,
  input,
  models,
  resolved,
  cannotSelect,
  objectAsked,
  onChange,
}: {
  store: Store
  step: Omit<EditStepContribution, 'id'>
  settings: Settings
  /** Null while the step before has not made its output yet. */
  input: StepInputSize | null
  models: Offered
  /** The model, or models, the step runs on as its check says; empty while not known. */
  resolved: string
  cannotSelect: string | undefined
  objectAsked?: boolean | undefined
  onChange(patch: Settings): void
}) {
  // The mask's ways to draw are lit only while its tool is in hand, as the rail's are: 选择 or 平移 put both down.
  const inHand = useStore(store, (s) => s.tool === 'edit')
  return (
    <>
      {Object.entries(step.settings).map(([key, field]) => (
        <StepField
          key={key}
          store={store}
          field={field}
          value={settings[key]}
          input={input}
          models={models}
          resolved={resolved}
          cannotSelect={cannotSelect}
          objectAsked={objectAsked}
          inHand={inHand}
          onChange={(value) => onChange({ [key]: value })}
        />
      ))}
    </>
  )
}

function StepField({
  store,
  field: f,
  value,
  input,
  models,
  resolved,
  cannotSelect,
  objectAsked,
  inHand,
  onChange,
}: {
  store: Store
  field: StepField
  value: unknown
  input: StepInputSize | null
  models: Offered
  resolved: string
  cannotSelect: string | undefined
  objectAsked?: boolean | undefined
  inHand: boolean
  onChange(value: unknown): void
}) {
  switch (f.type) {
    case 'text':
    case 'number':
    case 'boolean':
    case 'choice':
      return <PlainField field={f} value={value} onChange={onChange} />
    case 'seed':
      return <SeedField value={typeof value === 'number' ? value : null} onChange={onChange} />
    case 'count':
      return (
        <Field label={f.title}>
          <Choice
            value={String(value)}
            options={Array.from({ length: f.max }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
            onChange={(v) => onChange(Number(v))}
          />
        </Field>
      )
    case 'model': {
      const id = typeof value === 'string' ? value : ''
      const able = taskRows(models, f.task)
      const name = id ? (models.models.find((m) => m.id === id)?.name ?? id) : '自动'
      const at = id ? placeOf(models, id) : undefined
      const only = able[0]?.model
      // A small tool runs on a platform only where that is chosen here.
      const asked = !!only && placeName(models, only.backend).cloud && SMALL_TOOLS.has(f.task)
      // With one model able to run it, or none, and that one or 自动 kept, there is nothing to choose; a model kept that
      // is no longer offered keeps the menu, to go to the one that can run it or back to 自动.
      const fixed = able.length <= 1 && (id === '' || id === only?.id) && !asked
      // 自动 says the model it comes to only on hover, the one place the panel names it.
      const tip = id === '' && resolved ? `${f.title}：自动（${resolved}）` : `${f.title}：${name}`
      const pick = (model: string) => {
        onChange(model)
        // Off the platform that the card had the tool run on, the next such step starts on none either.
        if (SMALL_TOOLS.has(f.task) && !placesOf(models, model).some((b) => placeName(models, b).cloud)) runTaskOn(store, f.task, '')
      }
      return (
        <>
          <Field label={f.title}>
            {fixed ? (
              <Badge icon={<Models />}>{id ? name : (only?.name ?? name)}</Badge>
            ) : (
              <Chip label={name} title={tip} wide>
                {(close) => <TaskModelChoice store={store} task={f.task} model={id} pick={pick} close={close} />}
              </Chip>
            )}
          </Field>
          {/* As on a picture, where the model runs is a choice of its own, and always says where; 自动 has none. */}
          {id && placesOf(models, id).length > 0 && (
            <Field label="运行于">
              <Chip label={at === undefined ? '选择位置' : placeName(models, at).name} warn={at === undefined} wide>
                {(close) => <PlaceChoice store={store} model={id} tier="" close={close} />}
              </Chip>
            </Field>
          )}
        </>
      )
    }
    case 'mask':
      return (
        <MaskPanel
          store={store}
          description={f.description}
          mask={typeof value === 'string' ? value : null}
          input={input}
          cannotSelect={cannotSelect}
          objectAsked={objectAsked}
          inHand={inHand}
          // A way to draw chosen here takes the mask tool up, as the rail's does, on the picture being edited.
          onMode={() => store.state.edited && store.set({ tool: 'edit' })}
          onChange={onChange}
        />
      )
    case 'pad':
      return <PadField description={f.description} pad={value as Sides} input={input} onChange={onChange} />
    case 'crop':
      return (
        <>
          {f.description && <p className="quiet">{f.description}</p>}
          {/* 重置 at the end of the ratios' name, where it has room beside them in any panel. */}
          <div className="field">
            <span className="step-field-head">
              <span className="label">比例</span>
              <Reset disabled={value === null || value === undefined} onClick={() => onChange(null)} />
            </span>
            <CropRatios crop={(value as Crop | null) ?? null} input={input} onChange={onChange} />
          </div>
        </>
      )
    case 'trim': {
      // Nothing trimmed keeps all of the video, as long as it is.
      const kept = (value as Trim | null) ?? (input?.duration ? { start: 0, end: input.duration } : null)
      return (
        <>
          {f.description && <p className="quiet">{f.description}</p>}
          {kept && (
            <Field label={f.title}>
              <span className="trim-times">
                {trimClock(kept.start)} – {trimClock(kept.end)}
              </span>
            </Field>
          )}
          <Reset disabled={value === null || value === undefined} onClick={() => onChange(null)} />
        </>
      )
    }
  }
}

/**
 * Puts an overlay tool's field back as its step starts: one word for the crop, the extension and the trim alike. It
 * stays, greyed, with nothing to put back, so the panel does not shift as it comes and goes.
 */
const Reset = ({ disabled, onClick }: { disabled: boolean; onClick(): void }) => (
  <button className="chip" disabled={disabled} onClick={onClick}>
    重置
  </button>
)

/** The kinds of field every form has: words, a number, on or off, one of some options. */
type Plain = Extract<StepField, { type: 'text' | 'number' | 'boolean' | 'choice' }>

/** A field of a kind every form has, as a step's panel and the inspector's plugin fields draw it. */
export function PlainField({ field: f, value, onChange }: { field: Plain; value: unknown; onChange(value: unknown): void }) {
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

/** The border an extension adds, side by side in pixels, with presets worked out from the picture it reads. */
function PadField({
  description,
  pad,
  input,
  onChange,
}: {
  description: string | undefined
  pad: Sides
  input: StepInputSize | null
  onChange(pad: Sides): void
}) {
  const w = input?.width ?? 1024
  const h = input?.height ?? 1024
  const set = (patch: Partial<Sides>) => onChange({ ...pad, ...patch })
  // As wide as 16:9 at the picture's height. A picture within 2% of that already is 16:9, as its size chip calls it
  // (shapeOf): 1344×768, the app's own 16:9, would otherwise gain 11 px a side.
  const wide = w / h >= (0.98 * 16) / 9 ? 0 : Math.round(((h * 16) / 9 - w) / 2)
  return (
    <>
      {description && <p className="quiet">{description}</p>}
      <div className="pad-grid">
        {(['left', 'top', 'right', 'bottom'] as const).map((side) => (
          <Field key={side} label={{ left: '左', top: '上', right: '右', bottom: '下' }[side]}>
            <span className="step-unit">
              <NumberField value={pad[side]} min={0} max={2048} onCommit={(v) => set({ [side]: v })} />
              <span className="step-unit-suffix">px</span>
            </span>
          </Field>
        ))}
      </div>
      <span className="step-row pad-presets">
        <button
          className="chip"
          onClick={() => set({ left: Math.round(w / 4), right: Math.round(w / 4), top: Math.round(h / 4), bottom: Math.round(h / 4) })}
        >
          四周各扩展 1/4
        </button>
        {wide > 0 ? (
          <button className="chip" onClick={() => set({ left: wide, right: wide, top: 0, bottom: 0 })}>
            扩展为 16:9
          </button>
        ) : (
          <Unavailable look="chip" reason="unsupported" why="图片已是 16:9 或更宽">
            扩展为 16:9
          </Unavailable>
        )}
        <Reset
          disabled={[pad.left, pad.top, pad.right, pad.bottom].every((v) => v === 0)}
          onClick={() => set({ left: 0, right: 0, top: 0, bottom: 0 })}
        />
      </span>
    </>
  )
}
