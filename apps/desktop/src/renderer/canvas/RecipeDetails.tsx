/**
 * A picture's settings beyond its card, as the inspector (Inspector.tsx) shows them in its sections: sampling, LoRA
 * and inputs, each by the part of the recipe it sets, then the detail sections the contributions index lists,
 * such as the read-only 流程, drawn by the page or by the plugin that declares them.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ControlChoice, ModelRef } from '@picreation/plugin-api'
import { thumbUrl, type Contribution } from '@picreation/kernel/shared/api'
import { creativePlan } from '@picreation/kernel/shared/creativePlan'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import {
  creativeInputs,
  inputEdges,
  inputSlot,
  modelInputs,
  offersFor,
  outputName,
  PROMPT,
  promptOf,
  promptSource,
  readImage,
  readsDepth,
  shownResult,
  takes,
  withLayout,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { kindOf, stillOf, type MediaAsset } from '@picreation/kernel/shared/media'
import { shotAt } from '@picreation/kernel/shared/shotPlaces'
import type { Worded } from '@picreation/kernel/shared/reason'
import { addTriggers, droppedTriggers, dropTriggers, loraTriggers } from '@picreation/kernel/shared/triggers'
import * as act from '../actions'
import { api } from '../bridge'
import { kindName } from '../film/shotSettings'
import { CancelButton, Text as TextGlyph } from '../icons'
import { Said } from '../said'
import { byFamily, familyNames, loraName } from '../labels'
import { PluginMount } from '../plugins/PluginMount'
import { useWhenContext, visible } from '../registry'
import { holds, useStore, type Store } from '../store'
import { stateTip, Chip as Tag } from '../ui/labels'
import { Chip, Choice, Field, MenuItem, NameChip, Slider } from './controls'
import { DenoiseEnds, hueOf, RoleItems, RoleTag } from './EdgeChip'
import { castLack, castTip, chooseModel, mostReferences, OlderVersion } from './CardControls'
import { updateOnCard } from '../film/settingPictures'
import { useCast } from './hooks/useCast'
import { FirstUse, useTaskNeed } from './FirstUse'
import { PipelineView } from './PipelineView'
import { RemovePart } from './RecipeBar'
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
 * A LoRA or VAE picture `id`'s recipe names that no file here answers to, as an imported picture brings one: greyed in
 * its place, with its weight to read, a badge of the one thing it lacks, and the one way forward, its removal
 * (RemovePart), never a download.
 */
function LackedRow({ store, id, part }: { store: Store; id: string; part: ModelRef & { kind: 'lora' | 'vae' } }) {
  const kind = part.kind === 'lora' ? 'LoRA' : 'VAE'
  return (
    <div className="lora-row missing">
      <span className="lora-name" data-tip={part.name} aria-description={part.name}>
        {part.name}
      </span>
      <span className="lora-missing">
        {part.kind === 'lora' && <span className="ui-mono">{(part.strength ?? 1).toFixed(2)}</span>}
        <Tag tone="warn" tip={stateTip('缺 1 项', `模型库里没有这个 ${kind}`)}>
          缺 1 项
        </Tag>
      </span>
      <RemovePart store={store} ids={[id]} part={{ kind: part.kind, ref: part }} />
    </div>
  )
}

/**
 * The settings of picture `id`'s own parts of the recipe, by index (1 sampling, 2 LoRA, 4 inputs; 0, the picture
 * itself, and 3, the model, whose chips are its card's, have none), and its VAE field, which the inspector holds; each
 * with only the fields the model takes (`takes`); null for a picture without a recipe. `lackedVae`: the field is the
 * row of a VAE the recipe names that no file here answers to, which the inspector keeps in sight.
 */
export function useDetailBodies(store: Store, id: string): { bodies: ReactNode[]; vae: ReactNode; lackedVae: boolean } | null {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const families = familyNames(useStore(store, (s) => s.contributions).entries)
  // One switch for the picture's LoRA, VAE and adapter pickers: whether they list those made for other base models.
  const [all, setAll] = useState(false)
  const cast = useCast(store, id)
  const p = readImage(doc.nodes[id])
  if (!p?.recipe) return null
  const recipe = p.recipe
  const set = (patch: Parameters<typeof act.setRecipe>[2]) => act.setRecipe(store, id, patch)
  // It goes by settings of its own while its shot has others to go back to.
  const apart = (p.cast || p.castOut?.length) && p.shotId !== undefined && !!shotAt(doc.nodes, p.shotId)?.settings.length
  const inputs = inputEdges(doc, id)
  const inputSpec = modelInputs(backend, recipe.model, recipe.output)
  const text = promptSource(doc, id)
  // The pickers list what the backend that runs the recipe's model offers, which need not be the active one.
  const offers = offersFor(backend, recipe.model)
  const model = backend.models.find((m) => m.id === recipe.model)
  const family = model?.family
  const control = inputs.some((i) => i.role === 'control')
    ? creativePlan(backend, recipe, creativeInputs(doc, id, recipe, backend)).control
    : undefined
  const drawing = model?.creative?.drawing
  const unused = byFamily(
    offers.loras.filter((l) => !recipe.loras.some((x) => x.id === l.id)),
    family,
    all,
  )
  const vaes = byFamily(offers.vaes, family, all, recipe.vae)
  // A LoRA's trigger words come and go with it in the same change, so one undo takes back both. The description goes
  // along only when the words change it.
  const setLoras = (loras: Recipe['loras'], rewrite: (prompt: string) => string) => {
    const before = promptOf(store.state.doc, id).text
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
  // As LoRA, a field the model does not take is left out: a cloud platform offers no VAE or sampler to pick.
  const taken = takes(backend, recipe)
  const lacking = (kind: 'lora' | 'vae') => recipe.refs.filter((r): r is ModelRef & { kind: typeof kind } => r.kind === kind)
  const [lackedVae] = lacking('vae')
  // One the recipe names that no file answers to shows wherever it came in, to be taken out.
  const vae = (taken.vae || lackedVae) && (
    <Field label="VAE">
      {lackedVae ? (
        <LackedRow store={store} id={id} part={lackedVae} />
      ) : (
        <>
          <Choice
            value={recipe.vae}
            options={[
              { value: '', label: '模型自带' },
              ...vaes.shown.map(({ choice: v, other }) => ({
                value: v.id,
                label: <NameChip name={v.name} chip={familyChip(families, v.family, other)} />,
              })),
            ]}
            onChange={(vae) => set({ vae })}
          />
          <ShowAll others={vaes.others} all={all} onChange={setAll} />
        </>
      )}
    </Field>
  )

  const bodies: ReactNode[] = [
    null,
    <>
      {taken.sampler && (
        <>
          <Field label="采样器">
            <Choice
              value={recipe.sampler}
              options={keeping(offers.samplers, recipe.sampler).map((s) => ({ value: s, label: s }))}
              onChange={(sampler) => set({ sampler })}
            />
          </Field>
          <Field label="调度器">
            <Choice
              value={recipe.scheduler}
              options={keeping(offers.schedulers, recipe.scheduler).map((s) => ({ value: s, label: s }))}
              onChange={(scheduler) => set({ scheduler })}
            />
          </Field>
        </>
      )}
      {taken.steps && (
        <Field label="步数">
          <Slider
            name="步数"
            value={recipe.steps}
            min={limits?.steps?.min ?? 1}
            max={limits?.steps?.max ?? 60}
            step={1}
            onCommit={(steps) => set({ steps })}
          />
        </Field>
      )}
      {taken.cfg && (
        <Field label="CFG">
          <Slider name="CFG" value={recipe.cfg} min={0} max={12} step={0.5} format={fixed(1)} onCommit={(cfg) => set({ cfg })} />
        </Field>
      )}
      {taken.sampler && (
        <Field label="偏移">
          <Slider name="偏移" value={recipe.shift} min={1} max={12} step={0.5} format={fixed(1)} onCommit={(shift) => set({ shift })} />
        </Field>
      )}
    </>,
    <>
      {recipe.loras.length === 0 && lacking('lora').length === 0 && <p className="quiet">未使用 LoRA</p>}
      {recipe.loras.map((lora, i) => (
        <div key={lora.id} className="lora-row">
          <span className="lora-name" data-tip={loraName(offers, lora.id)} aria-description={loraName(offers, lora.id)}>
            {loraName(offers, lora.id)}
          </span>
          <Slider
            name={`${loraName(offers, lora.id)} 权重`}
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
      {lacking('lora').map((ref) => (
        <LackedRow key={`${ref.name} ${ref.strength}`} store={store} id={id} part={ref} />
      ))}
      {taken.loras && (unused.shown.length > 0 || unused.others > 0) && (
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
                    <NameChip name={l.name} chip={familyChip(families, l.family, other)} />
                  </MenuItem>
                ))
              }
            </Chip>
          )}
          <ShowAll others={unused.others} all={all} onChange={setAll} />
        </div>
      )}
    </>,
    null,
    <>
      {inputs.length === 0 && !text && cast.length === 0 && (
        <div className="inspector-empty">
          <b>没有输入</b>
          <span>
            从其他图片的输出点连线到这{recipe.output === 'image' ? '张' : '段'}
            {outputName[recipe.output]}。
          </span>
        </div>
      )}
      {/* The text that feeds its prompt is one of its inputs, as its 3D view shows it. */}
      {text && (
        <div className="input-row">
          <span className="thumb-empty" aria-label="提示词片段">
            <TextGlyph />
          </span>
          <span className="input-name" data-tip={text.text.name} aria-description={text.text.name}>
            {text.text.name}
          </span>
          <RoleTag role={PROMPT} />
          <CancelButton small label={`断开「${text.text.name}」`} onClick={() => void act.disconnect(store, text.edge.id)} />
        </div>
      )}
      {/* Each input with its role to change and, under it, how strongly that role steers the picture. */}
      {inputs.map(({ edge, role }) => {
        const source = readImage(doc.nodes[edge.from.node])
        const r = source && shownResult(source)
        const still = r && stillOf(r)
        const name = source?.name ?? '?'
        const roleSpec = inputSlot(backend, recipe.model, inputSpec, role)
        const label = roleSpec?.name ?? portName[role]
        return (
          <div key={edge.id} className="input-item">
            <div className="input-row">
              {still ? <img src={thumbUrl(still)} alt="" /> : <span className="thumb-empty" />}
              <span className="input-name" data-tip={name} aria-description={name}>
                {name}
              </span>
              <span className="role-chip" style={hueOf(role)}>
                <Chip label={label} title="换作用">
                  {(close) => (
                    <RoleItems
                      store={store}
                      edge={edge.id}
                      to={id}
                      role={role}
                      roles={inputSpec.images.map((input) => input.role)}
                      close={close}
                    />
                  )}
                </Chip>
              </span>
              <CancelButton small label={`断开「${name}」`} onClick={() => void act.disconnect(store, edge.id)} />
            </div>
            {role === 'init' && inputSpec.strength && (
              <Field label="重绘幅度">
                <Slider
                  name="重绘幅度"
                  value={recipe.strength}
                  min={0}
                  max={1}
                  step={0.05}
                  format={fixed(2)}
                  onCommit={(strength) => set({ strength })}
                />
              </Field>
            )}
            {role === 'init' && inputSpec.strength && <DenoiseEnds />}
            {role === 'control' && (
              <ControlFields
                store={store}
                recipe={recipe}
                input={r}
                controls={drawing ? offers.controls.filter((c) => !c.family || c.family === family) : offers.controls}
                fullRange={!!(drawing?.fullRange || control?.fullRange)}
                adapter={control}
                family={family}
                all={all}
                onAll={setAll}
                set={set}
              />
            )}
          </div>
        )
      })}
      {cast.map((one) => {
        const lack = castLack(one, mostReferences(backend, recipe))
        const [still] = one.pictures
        return (
          <div key={one.entityId} className="input-row">
            {still ? (
              <img src={thumbUrl(still)} alt="" />
            ) : (
              <span className="thumb-empty">
                <TextGlyph />
              </span>
            )}
            <span className="input-name" data-tip={castTip(one, taken.negative)} aria-description={castTip(one, taken.negative)}>
              {one.name}
            </span>
            <span className="input-cast">
              <Tag>{kindName[one.kind]}</Tag>
              {!lack && one.pictures.length > 1 && <Tag>{one.pictures.length} 张</Tag>}
              {lack && (
                <Tag {...(lack.tone && { tone: lack.tone })} tip={lack.tip}>
                  {lack.badge}
                </Tag>
              )}
              {one.older && <OlderVersion name={one.name} update={() => updateOnCard(store, id, one.entityId)} />}
            </span>
            <CancelButton small label={`去掉「${one.name}」`} onClick={() => void act.takeSettingOff(store, id, one.entityId)} />
          </div>
        )
      })}
      {cast.some((one) => one.lacks === 'unsupported') && (
        <p className="quiet">
          这个模型不支持参考图{' '}
          <button type="button" className="link" onClick={() => chooseModel(store, id)}>
            换模型
          </button>
        </p>
      )}
      {apart && (
        <button type="button" className="link" onClick={() => void act.followSettings(store, id)}>
          恢复镜头的参考
        </button>
      )}
    </>,
  ]
  return { bodies, vae, lackedVae: lackedVae !== undefined }
}

/** The chip of a choice made for another base model than the recipe's model, once 显示全部 lists it: which one, as `families` name it. */
const familyChip = (families: ReadonlyMap<string, string>, family: string | undefined, other: boolean): string | undefined =>
  other && family ? (families.get(family) ?? family) : undefined

/**
 * The values a picker of the recipe's sampler or scheduler offers: those its model's backend does, and the recipe's
 * own, which a model no backend offers, as one not installed, still runs with once it is, so the field shows it.
 */
const keeping = (offered: readonly string[], value: string): string[] =>
  value && !offered.includes(value) ? [...offered, value] : [...offered]

/** Lists the choices made for other base models too, or hides them again; only there while a picker hides some. */
function ShowAll({ others, all, onChange }: { others: number; all: boolean; onChange(all: boolean): void }) {
  if (!others) return null
  return (
    <button
      className="show-all"
      role="switch"
      aria-checked={all}
      data-tip={`另有 ${others} 个是为其他基础模型做的`}
      onClick={() => onChange(!all)}
    >
      显示全部
    </button>
  )
}

/** What an engine must do for a layout that is a photo to be followed. */
const DEPTH = ['depth']

/**
 * The depth map a run follows in place of layout input `photo` (`readsDepth`), small. Reading it takes an engine
 * seconds, once for each picture; what that lacks the first time stands in its place (`FirstUse`). Where no engine here
 * can and none is to be fetched, all that is left is a map made elsewhere: `onMap` takes the input for one.
 */
function DepthMap({ store, photo, onMap }: { store: Store; photo: MediaAsset; onMap(): void }) {
  const may = useStore(store, (s) => holds(s, 'edit'))
  const need = useTaskNeed(store, DEPTH)
  const lacking = need !== undefined
  const [read, setRead] = useState<{ map?: string; problem?: Worded }>()
  const [tries, setTries] = useState(0)
  useEffect(() => {
    if (!may) return
    let live = true
    setRead(undefined)
    api.depthMap(photo.asset).then(
      (map) => live && setRead({ map }),
      (error: unknown) => live && setRead({ problem: act.wordsOf(error) }),
    )
    return () => {
      live = false
    }
  }, [may, photo.asset, lacking, tries])
  if (!may) return null
  if (!read?.map && need?.setup) return <FirstUse store={store} tasks={DEPTH} name="生成深度图" />
  if (!read?.map && need)
    return (
      <div className="first-use">
        <span>{need.why}</span>
        <button className="pill" onClick={onMap}>
          改用深度图
        </button>
      </div>
    )
  if (read?.problem)
    return (
      <div className="first-use">
        <span className="bad" role="alert">
          {read.problem.message}
        </span>
        <button className="pill primary" onClick={() => setTries((n) => n + 1)}>
          重试
        </button>
        <Said text={read.problem.detail} />
      </div>
    )
  return (
    <span className="depth-map" style={{ aspectRatio: photo.width / photo.height }}>
      {read?.map ? <img src={thumbUrl(read.map)} alt="深度图" /> : '生成中…'}
    </span>
  )
}

/**
 * How layout input `input` steers the picture: which adapter, which kind of control image, whether the input is one or a
 * photo to read it from, how strongly, and when. The adapters listed are those for the model's base-model `family`
 * unless `all`.
 */
function ControlFields({
  store,
  recipe,
  input,
  controls,
  fullRange,
  adapter,
  family,
  all,
  onAll,
  set,
}: {
  store: Store
  recipe: Recipe
  input: MediaAsset | null | undefined
  controls: ControlChoice[]
  fullRange: boolean
  adapter: ControlChoice | undefined
  family: string | undefined
  all: boolean
  onAll(all: boolean): void
  set(patch: Partial<Recipe>): void
}) {
  const listed = byFamily(controls, family, all, adapter?.id)
  const families = familyNames(useStore(store, (s) => s.contributions).entries)
  const change = (patch: Partial<Recipe['control']>) => set({ control: { ...recipe.control, ...patch } })
  const takeFor = (from: 'picture' | 'map') => set({ control: withLayout(recipe, from).control })
  return (
    <>
      {(controls.length > 1 || (controls.length === 1 && controls[0]?.id !== adapter?.id)) && (
        <Field label="ControlNet">
          <Choice
            value={adapter?.id ?? ''}
            options={listed.shown.map(({ choice: c, other }) => ({
              value: c.id,
              label: <NameChip name={c.name} chip={familyChip(families, c.family, other)} />,
            }))}
            onChange={(id) => change({ adapter: id })}
          />
          <ShowAll others={listed.others} all={all} onChange={onAll} />
        </Field>
      )}
      {adapter && !adapter.kinds.includes(recipe.control.kind) && (
        <p className="quiet" role="status">
          当前权重不支持「{controlKindName[recipe.control.kind] ?? recipe.control.kind}」，请选择控制类型。
        </p>
      )}
      <Field label="控制类型">
        <Choice
          value={recipe.control.kind}
          options={(adapter?.kinds ?? []).map((k) => ({ value: k, label: controlKindName[k] ?? k }))}
          onChange={(kind) => change({ kind })}
        />
      </Field>
      {recipe.control.kind === 'depth' && (
        <Field label="输入图片">
          <Choice
            value={readsDepth(recipe) ? 'picture' : 'map'}
            options={[
              { value: 'picture', label: '照片' },
              { value: 'map', label: '深度图' },
            ]}
            onChange={(v) => takeFor(v === 'picture' ? v : 'map')}
          />
          {readsDepth(recipe) && input && kindOf(input) === 'image' && (
            <DepthMap store={store} photo={input} onMap={() => takeFor('map')} />
          )}
        </Field>
      )}
      <Field label="构图权重">
        <Slider
          name="构图权重"
          value={recipe.control.strength}
          min={0}
          max={2}
          step={0.05}
          format={fixed(2)}
          onCommit={(strength) => change({ strength })}
        />
      </Field>
      {fullRange ? (
        recipe.control.start !== 0 || recipe.control.end !== 1 ? (
          <button type="button" className="link" onClick={() => change({ start: 0, end: 1 })}>
            改为全程生效
          </button>
        ) : (
          <p className="quiet">构图全程生效</p>
        )
      ) : (
        <>
          <Field label="介入时机">
            <Slider
              name="介入时机"
              value={recipe.control.start}
              min={0}
              max={1}
              step={0.05}
              format={fixed(2)}
              onCommit={(start) => change({ start: Math.min(start, recipe.control.end) })}
            />
          </Field>
          <Field label="终止时机">
            <Slider
              name="终止时机"
              value={recipe.control.end}
              min={0}
              max={1}
              step={0.05}
              format={fixed(2)}
              onCommit={(end) => change({ end: Math.max(end, recipe.control.start) })}
            />
          </Field>
        </>
      )}
    </>
  )
}

const controlKindName: Record<string, string> = {
  depth: '深度',
  color: '颜色',
  pose: '姿态',
  scribble: '涂鸦',
  canny: '轮廓',
  lineart: '线稿',
  gray: '灰度',
  hed: '柔和边缘',
  mlsd: '直线',
  'tile-upscale': '分块放大',
}
