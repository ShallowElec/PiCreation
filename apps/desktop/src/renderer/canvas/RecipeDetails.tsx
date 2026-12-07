/**
 * A picture's settings beyond its card, as the inspector (Inspector.tsx) shows them in its sections: sampling, LoRA,
 * model and inputs, each by the part of the recipe it sets, then the detail sections the contributions index lists,
 * such as the read-only 流程, drawn by the page or by the plugin that declares them.
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { ControlChoice } from '@picreation/plugin-api'
import { thumbUrl, type Contribution } from '@picreation/kernel/shared/api'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import {
  canMake,
  currentResult,
  fitChange,
  inputEdges,
  offersFor,
  PROMPT,
  promptSource,
  readImage,
  stillOf,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { addTriggers, droppedTriggers, dropTriggers, loraTriggers } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { CancelButton, Text as TextGlyph } from '../icons'
import { byFamily, loraName, tierName } from '../labels'
import { PluginMount } from '../plugins/PluginMount'
import { useWhenContext, visible } from '../registry'
import { useStore, type Store } from '../store'
import { Chip, Choice, Field, MenuItem, Slider } from './controls'
import { hueOf, RoleItems, RoleTag } from './EdgeChip'
import { PipelineView } from './PipelineView'
import { portName } from './wires'

/** The detail sections the page draws, by their contribution's id. */
const SECTION_VIEWS: Record<string, (props: { store: Store; id: string }) => ReactNode> = { flow: PipelineView }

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
  const Own = entry.plugin === APP ? SECTION_VIEWS[entry.id] : undefined
  return Own ? <Own store={store} id={id} /> : <PluginMount store={store} plugin={entry.plugin} component={entry.id} props={{ id }} />
}

const fixed = (digits: number) => (v: number) => v.toFixed(digits)

/**
 * The settings of picture `id`'s own parts of the recipe, by index (1 sampling, 2 LoRA, 3 model, 4 inputs; 0, the
 * picture itself, has none), and its VAE field, which the model section holds too; null for a picture without a recipe.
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
  const text = promptSource(doc, id)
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
      {inputs.length === 0 && !text && <p className="quiet">没有输入。把别的图右边的点拖到这张图上，它就成了参考、底图或构图。</p>}
      {/* The text it takes its description from is one of its inputs, as its focus view shows it. */}
      {text && (
        <div className="input-row">
          <span className="thumb-empty" aria-label="文本">
            <TextGlyph />
          </span>
          <span className="input-name" title={text.text.name}>
            {text.text.name}
          </span>
          <RoleTag role={PROMPT} />
          <CancelButton small label={`断开「${text.text.name}」`} onClick={() => void act.disconnect(store, text.edge.id)} />
        </div>
      )}
      {/* Each input with its role to change and, under it, how strongly that role steers the picture. */}
      {inputs.map(({ edge, role }) => {
        const source = readImage(doc.nodes[edge.from.node])
        const r = source && currentResult(source)
        const still = r && stillOf(r)
        const name = source?.name ?? '?'
        return (
          <div key={edge.id} className="input-item">
            <div className="input-row">
              {still ? <img src={thumbUrl(still)} alt="" /> : <span className="thumb-empty" />}
              <span className="input-name" title={name}>
                {name}
              </span>
              <span className="role-chip" style={hueOf(role)}>
                <Chip label={portName[role]} title="换作用">
                  {(close) => <RoleItems store={store} edge={edge.id} to={id} role={role} output={recipe.output} close={close} />}
                </Chip>
              </span>
              <CancelButton small label={`断开「${name}」`} onClick={() => void act.disconnect(store, edge.id)} />
            </div>
            {role === 'init' && (
              <Field label="重绘强度">
                <Slider value={recipe.strength} min={0} max={1} step={0.05} format={fixed(2)} onCommit={(strength) => set({ strength })} />
              </Field>
            )}
            {role === 'control' && (
              <ControlFields recipe={recipe} controls={offers.controls} family={family} all={all} onAll={setAll} set={set} />
            )}
          </div>
        )
      })}
    </>,
  ]
  return { bodies, vae }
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
