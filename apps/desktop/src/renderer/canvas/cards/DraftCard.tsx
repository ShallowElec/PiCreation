import { thumbUrl } from '@picreation/kernel/shared/api'
import type { CreativeSource } from '@picreation/kernel/shared/creativePlan'
import type { CreativeInput } from '@picreation/plugin-api'
import {
  currentResult,
  fitChange,
  inputSlot,
  modelInputs,
  offersFor,
  placeOf,
  PROMPT,
  readImage,
  shownResult,
  takes,
  type Role,
} from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { readsNoChinese, sentRecipe } from '@picreation/kernel/shared/promptLanguage'
import { roleHue } from '@picreation/kernel/shared/roles'
import { withoutSetting } from '@picreation/kernel/shared/shotPlaces'
import { withAvoided, withSettings } from '@picreation/kernel/shared/shotWords'
import { composePrompt, readText } from '@picreation/kernel/shared/text'
import { recipeTriggers } from '@picreation/kernel/shared/triggers'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import * as act from '../../actions'
import type { Draft, ModelPick } from '../../actions'
import { draftKey, reviewStart } from '../../actions/translation'
import { StartProgress } from '../../firstRun/start'
import { CancelButton, ChevronDown, Film, Picture, Settings } from '../../icons'
import { isTyping } from '../../keys'
import { creationTitle, modelTitle, tierName } from '../../labels'
import { holds, useStore, type Store } from '../../store'
import { Stat } from '../../ui/labels'
import type { Rect } from '../camera'
import { addsOnly, CardInputs, ControlRow, DraftGo, PromptWith, type LinkedInput } from '../CardControls'
import { choicesOf } from '../cardControls/RecipeChips'
import { Chip, Text } from '../controls'
import { DRAFT, draftKeepsModel, keepDraftEnglish, ownWordsShown, type NotMade } from '../hooks/useDraft'
import { useNewPicture } from '../hooks/useNewPicture'
import type { DropZones } from '../ImageNode'
import { ModelTools, planForCard } from '../ModelTools'
import { placeName } from '../ModelPicker'
import { InputPorts } from '../Ports'
import { revealRunPrice, type SaidCost } from '../prices'
import {
  CompareMenu,
  CountItems,
  FpsItems,
  othersOf,
  OutputItems,
  outputsOf,
  SeedItems,
  SizeItems,
  TierItems,
  Triggers,
  useRefusedPick,
} from '../RecipeBar'
import { portName } from '../wires'
import { EnglishPrompt } from '../EnglishPrompt'
import { CloseCard, placed, SnippetPort, TitleRow } from './CardFrame'
import { MakingBadge, NotMadeBand } from './CreationStatus'
import { ShotBadge } from './ShotBadge'

/**
 * The card of a new picture not made yet, where it will be: its picture empty, its description to write, focused, for a
 * model that takes one, and the control row and run button of the card it becomes, the settings the inspector would hold
 * in ⚙'s menu. 生成 or Enter makes it, 关闭 closes it, keeping what was typed for the next new picture, and Esc leaves it
 * as a press away from it does, which keeps it as a picture not run. It is the page's own until made, so a picture
 * nobody went on to write never reaches the project, its undo or the others on it. While nothing can run, its 生成 offers
 * the ways to start; a start asked for there shows in place of its empty picture, and the card runs once something can.
 * Kept as a picture not run, that picture waits on the start in its place; 关闭 drops it. While the kernel is asked for
 * it (`making`), the card stays as it was written, says so once that takes a while, and takes no press or key; not made,
 * it is written on again, with why on it (`notMade`).
 */
export function DraftCard({
  store,
  draft,
  rect,
  takes: dragTakes = null,
  drop = null,
  making = false,
  notMade,
  change,
  create,
  cancel,
  leave,
  runKey,
}: {
  store: Store
  draft: Draft
  /** Where its picture will be, in the world. */
  rect: Rect
  /** While a wire is drawn on the canvas: the ports it may land on here, space-separated; null otherwise. */
  takes?: string | null | undefined
  /** A wire or file dragged onto the draft card. */
  drop?: DropZones | null | undefined
  making?: boolean
  notMade?: NotMade | undefined
  change(update: (draft: Draft) => Draft): void
  /** Makes it, with `start` running it with its own model and each of `others`. */
  create(start: boolean, others: ModelPick[], cost?: SaidCost): void
  cancel(): void
  leave(): void
  /** Takes what its 生成 button does while it shows, so Ctrl+Enter does it too with the keys elsewhere. */
  runKey?: RefObject<(() => void) | null> | undefined
}) {
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const doc = useStore(store, (s) => s.doc)
  const library = useStore(store, (s) => s.models.models)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const { recipe } = draft
  // A text the draft was drawn from joins its words to the draft's own, as on the picture it becomes.
  const fromText = draft.inputs.find((i) => i.role === PROMPT)?.from
  const pictures = draft.inputs.flatMap(({ from, role }) => (role === PROMPT ? [] : [{ from, role }]))
  const roles = pictures.map((i) => i.role)
  const edit: act.RecipeEdit = {
    set: (patch) => change((d) => act.patchDraft(store, d, patch)),
    roles: () => roles,
    inputs: () => draft.inputs.map((i) => i.role),
  }
  const others = othersOf(draft.also, recipe, backend, roles)
  const outputs = outputsOf(backend, recipe)
  const of = act.draftOf(doc, draft)
  const cast = act.newCast({ doc, backend }, of, draft.inputs, recipe)
  const spec = modelInputs(backend, recipe.model, recipe.output)
  const takesPrompt = spec.prompt
  const linkedInputs: (LinkedInput & CreativeSource)[] = pictures.map((input, index) => {
    const source = readImage(doc.nodes[input.from])
    const shown = source && shownResult(source)
    return {
      key: `draft-${input.from}-${input.role}-${index}`,
      role: input.role,
      from: input.from,
      name: source?.name ?? '?',
      still: shown ? stillOf(shown) : undefined,
      empty: !shown,
      ...(shown && { width: shown.width, height: shown.height }),
      ...(input.role === 'control' && shown && 'drawing' in shown && shown.drawing?.kind === recipe.control.kind && { editable: true }),
      remove: () => change((d) => ({ ...d, inputs: d.inputs.filter((x) => !(x.from === input.from && x.role === input.role)) })),
    }
  })
  const words = act.draftPrompt(doc, draft)
  const joined = fromText ? composePrompt(words, readText(doc.nodes[fromText])?.text ?? '', act.draftTextMode(draft)) : words
  const settingsOfDraft = cast.length ? act.newSettings(doc, of, recipe) : cast
  const prompt = settingsOfDraft.length ? withSettings(joined, settingsOfDraft) : joined
  const runs = { ...recipe, prompt, negative: withAvoided(recipe.negative, settingsOfDraft) }
  const planned = planForCard(backend, runs, linkedInputs, cast)
  const modelMenu = useState(false)
  const target = draftKey(draft)
  const translating = useStore(store, (s) => s.translating.has(target))
  const {
    blocked,
    issue,
    starts,
    choosing,
    menu,
    go,
    cost,
    ready,
    draft: plan,
  } = useNewPicture({
    store,
    target,
    recipe,
    picked: draftKeepsModel(draft),
    chooseModel: () => modelMenu[1](true),
    others,
    inputs: draft.inputs,
    of,
    creativeProblem: planned.plan.problem,
    change: (update) => change((d) => act.patchDraft(store, d, update(d.recipe))),
    create: (cost) => create(true, others, cost),
    runKey,
  })
  // The start is the new picture's still being written, not of one the kernel is asked for.
  const awaited = useStore(store, (s) => (!making && s.awaitingStart?.picture === undefined ? s.awaitingStart : null))
  // As a lost connection comes back, not before it is: the start would be spent on a run that is refused.
  const online = useStore(store, (s) => s.online)
  // The start the person asked for is ready once something can run and the draft has its model: it runs, once, as they
  // asked, through the spend gate as any run. A model they picked meanwhile that still cannot run is left to its badge,
  // with nothing opened by itself. The store is read as it is, so the run is not asked twice.
  useEffect(() => {
    const asked = store.state.awaitingStart
    if (making || !asked || asked.cancellation || asked.picture !== undefined || !ready || !online || translating) return
    store.set({ awaitingStart: null })
    if (!blocked && !issue && !reviewStart(store, runs)) create(true, others)
  })
  const video = recipe.output === 'video'
  const { model, tiered } = choicesOf(backend, recipe)
  // It has the keys as it opens; not made, it takes them back unless another field has them by then.
  const [takesKeys, setTakesKeys] = useState(!making)
  useEffect(() => setTakesKeys(!making && !isTyping(document.activeElement)), [making])
  const setPrompt = (prompt: string) => edit.set({ prompt })
  const liveWords = !!awaited?.unreadBy || readsNoChinese(model) || !!recipe.english?.length || translating
  const field = (
    <Text
      className="card2d-field"
      value={words}
      placeholder="描述你想要的画面，回车生成"
      focus={takesKeys}
      onCommit={setPrompt}
      onDraft={fromText || liveWords ? setPrompt : undefined}
      onSubmit={go}
      deferSubmit={() => revealRunPrice(store, 'draft')}
      onEscape={leave}
    />
  )
  // Written in its picture's place, unless something else is said there.
  const writes = takesPrompt && !notMade && !(awaited && starts)
  const comparing = others.length > 0 ? `对比 ${others.length}` : undefined
  // A run refused for a model picked in 对比 flashes ⚙, which holds 对比, and its menu marks the model.
  const refused = useRefusedPick(store, DRAFT, others)
  // Only the settings its model takes, as the inspector shows them: a workflow keeps the rest as it has them.
  const taken = takes(backend, recipe)
  // A draft has no inspector, so what its row does not hold is set in this menu.
  const settings = (
    <Chip
      label={
        <>
          <Settings />
          {comparing && <span className="card2d-value">{comparing}</span>}
        </>
      }
      name={others.length ? undefined : '更多设置'}
      title="更多设置"
      warn={!!refused}
      pulse={refused?.n}
    >
      {(close) => (
        <>
          {outputs.length > 1 && (
            <MenuGroup name="类型">
              <OutputItems outputs={outputs} recipe={recipe} set={(patch) => edit.set(fitChange(recipe, patch, backend))} close={close} />
            </MenuGroup>
          )}
          {tiered && (
            <MenuGroup name="质量">
              <TierItems model={model} recipe={recipe} set={edit.set} close={close} />
            </MenuGroup>
          )}
          <MenuGroup name="数量">
            <CountItems recipe={recipe} set={edit.set} close={close} />
          </MenuGroup>
          {/* On the card a video's length takes its shape's place, so its shape is set here. */}
          {video && taken.size && (
            <MenuGroup name="比例">
              <SizeItems model={model} recipe={recipe} set={edit.set} close={close} />
            </MenuGroup>
          )}
          {video && taken.duration && (
            <MenuGroup name="帧率">
              <FpsItems model={model} recipe={recipe} set={edit.set} close={close} />
            </MenuGroup>
          )}
          {taken.negative && (
            <MenuGroup name="反向提示词">
              <div className="menu-field">
                <Text
                  className="card2d-field"
                  value={recipe.negative}
                  placeholder="例如：文字、水印"
                  onCommit={(negative) => edit.set({ negative })}
                  onDraft={liveWords ? (negative) => edit.set({ negative }) : undefined}
                />
              </div>
            </MenuGroup>
          )}
          {taken.seed && (
            <MenuGroup name="种子">
              <SeedItems recipe={recipe} set={edit.set} lastSeed={undefined} sameSeed={draft.sameSeed ?? undefined} />
            </MenuGroup>
          )}
          {pictures.length > 0 && (
            <MenuGroup name="输入">
              {pictures.map((input) => {
                const source = readImage(doc.nodes[input.from])
                const r = source && currentResult(source)
                const still = r && stillOf(r)
                const name = source?.name ?? '?'
                return (
                  <div key={input.from} className="input-row menu-field">
                    {still ? <img src={thumbUrl(still)} alt="" /> : <span className="thumb-empty" />}
                    <span className="input-name" data-tip={name} aria-description={name}>
                      {name}
                    </span>
                    <span className="role-tag" style={{ '--hue': roleHue[input.role] } as CSSProperties}>
                      <span className="role-dot" />
                      {inputSlot(backend, recipe.model, spec, input.role)?.name ?? portName[input.role]}
                    </span>
                    <CancelButton
                      small
                      label={`断开「${name}」`}
                      onClick={() => change((d) => ({ ...d, inputs: d.inputs.filter((x) => x.from !== input.from) }))}
                    />
                  </div>
                )
              })}
            </MenuGroup>
          )}
          <MenuGroup name="对比">
            <CompareMenu
              backend={backend}
              envs={envs}
              recipe={recipe}
              roles={draft.inputs.map((input) => input.role)}
              also={others}
              refused={refused}
              toggle={(pick) =>
                change((d) => ({
                  ...d,
                  also: others.some((o) => o.model === pick.model && o.tier === pick.tier)
                    ? others.filter((o) => o.model !== pick.model || o.tier !== pick.tier)
                    : [...others, pick],
                }))
              }
            />
          </MenuGroup>
          <DraftSubmitPreview
            prompt={takesPrompt ? planned.plan.prompt : null}
            negative={taken.negative ? sentRecipe(runs).negative.trim() || null : null}
            modelName={modelTitle(backend, library, recipe)}
            place={
              placeOf(backend, recipe.model) === undefined ? '未选择运行位置' : placeName(backend, placeOf(backend, recipe.model)!).name
            }
            inputs={[
              ...linkedInputs.map(({ key, role, name }) => ({
                key,
                role,
                name,
                label: inputSlot(backend, recipe.model, spec, role)?.name ?? portName[role],
              })),
              ...cast.flatMap((member) =>
                member.adds.map((asset) => ({
                  key: `${member.entityId}-${asset}`,
                  role: 'reference' as const,
                  label: '设定图',
                  name: member.name,
                })),
              ),
            ]}
            params={[
              { label: '数量', value: `${recipe.count} ${video ? '段' : '张'}`, mono: true },
              ...(taken.size ? [{ label: '尺寸', value: `${recipe.width} × ${recipe.height}`, mono: true }] : []),
              ...(video && taken.duration
                ? [
                    { label: '时长', value: `${recipe.duration} 秒`, mono: true },
                    { label: '帧率', value: `${recipe.fps} fps`, mono: true },
                  ]
                : []),
              ...(model && model.tiers.length > 1 ? [{ label: '质量', value: tierName(recipe.tier, model) }] : []),
              ...(spec.strength && pictures.some((i) => i.role === 'init')
                ? [{ label: '重绘幅度', value: recipe.strength.toFixed(2), mono: true }]
                : []),
              ...creationParams(planned.plan.creation),
              ...(taken.seed
                ? [{ label: '种子', value: recipe.seed === null || recipe.seed < 0 ? '随机' : String(recipe.seed), mono: true }]
                : []),
            ]}
          />
        </>
      )}
    </Chip>
  )
  const inputs = (
    <CardInputs
      store={store}
      model={recipe.model}
      takesNegative={taken.negative}
      output={recipe.output}
      linked={linkedInputs}
      cast={cast}
      takeOff={(entityId) => change((d) => ({ ...d, ...withoutSetting(act.draftOf(store.state.doc, d), entityId) }))}
      hasPromptLink={!!fromText}
      expanded
      mayEdit
    />
  )
  const addsInChips = addsOnly(backend, recipe, { linked: linkedInputs, cast, hasPromptLink: !!fromText })
  return (
    <div
      className={`card2d selected ${making ? 'making-card' : 'draft-card'}`}
      data-node={making ? undefined : DRAFT}
      data-tier="full"
      style={placed(rect, 'full')}
    >
      <TitleRow icon={video ? <Film /> : <Picture />} name={creationTitle(recipe) ?? (video ? '新建视频' : '新建图片')}>
        {!making && of.shotId && <ShotBadge store={store} shot={of.shotId} />}
        {!making && <CloseCard close={cancel} />}
      </TitleRow>
      <div className="card2d-stack">
        <div className="card2d-box" inert={making}>
          <div className="card2d-media" style={{ height: rect.h }}>
            {awaited && starts ? (
              <StartProgress store={store} />
            ) : (
              !writes && <span className="card2d-empty">{video ? <Film /> : <Picture />}</span>
            )}
            {notMade && <NotMadeBand notMade={notMade} />}
          </div>
          <div
            className={writes ? 'card2d-body in-place' : 'card2d-body'}
            style={writes ? ({ '--media-h': `${rect.h}px` } as CSSProperties) : undefined}
          >
            <div className="card2d-line">
              {fromText ? (
                <PromptWith
                  store={store}
                  target={DRAFT}
                  onMode={(textMode) => change((d) => ({ ...d, textMode }))}
                  from={fromText}
                  mode={act.draftTextMode(draft)}
                  prompt={words}
                  settings={cast}
                  own={field}
                  invalid={!takesPrompt ? '当前工作流不接收提示词' : undefined}
                  unlink={() => change(({ textMode: _kept, ...d }) => ({ ...d, inputs: d.inputs.filter((i) => i.role !== PROMPT) }))}
                />
              ) : (
                takesPrompt && field
              )}
            </div>
            {takesPrompt && ownWordsShown(store, draft) && (
              <Triggers
                words={recipeTriggers(offersFor(backend, recipe.model).loras, library, recipe.loras)}
                prompt={words}
                setPrompt={setPrompt}
              />
            )}
            {!making && (
              <EnglishPrompt
                store={store}
                runs={runs}
                unreadBy={awaited?.unreadBy}
                target={{
                  key: target,
                  put: (words) => keepDraftEnglish(store, draft.at, runs, words, change),
                  drop: () => edit.set({ english: [] }),
                }}
              />
            )}
            {!addsInChips && inputs}
            <div className="card2d-controls">
              <ControlRow
                store={store}
                edit={edit}
                recipe={recipe}
                run={
                  <DraftGo
                    store={store}
                    recipe={recipe}
                    draft={plan}
                    cost={cost}
                    blocked={blocked}
                    issue={issue}
                    go={go}
                    menu={menu}
                    apart
                    put={(model) => edit.set(fitChange(recipe, { model }, backend))}
                  />
                }
                draft={plan}
                choosing={choosing}
                modelMenu={modelMenu}
                tools={
                  <>
                    {addsInChips && inputs}
                    {takesPrompt && !fromText && <SnippetPort />}
                    {!making && mayEdit && (
                      <ModelTools
                        store={store}
                        recipe={recipe}
                        edit={edit}
                        words={words}
                        from={fromText}
                        mode={act.draftTextMode(draft)}
                        target={{ draft, rect, change }}
                        planned={planned}
                      />
                    )}
                  </>
                }
                settings={settings}
                count
              />
            </div>
          </div>
          {/* Its ports end the lines drawn into the draft, which are named after the picture they come from. */}
          <InputPorts
            store={store}
            model={recipe.model}
            output={recipe.output}
            h={rect.h}
            wired={draft.inputs.map((i) => `${i.role}:draft-${i.from}`).join(' ')}
            takes={dragTakes}
            drop={drop}
          />
        </div>
        {making && <MakingBadge />}
      </div>
    </div>
  )
}

/** Only what the plan sends, never hidden boxes or settings retained for a different model. */
function creationParams(value: CreativeInput | undefined) {
  const params: { label: string; value: string }[] = []
  if (value?.regions?.length) params.push({ label: '画面布局', value: `${value.regions.length} 个区域` })
  if (value?.style) {
    const { palette, ...look } = value.style
    if (palette?.length) params.push({ label: '全图配色', value: `${palette.length} 色` })
    if (Object.keys(look).length) params.push({ label: '背景与风格', value: '已设置' })
  }
  if (value?.snapback) params.push({ label: '背景处理', value: value.snapback === 'on' ? '保留背景' : '整图重绘' })
  if (value?.transparent) params.push({ label: '透明背景', value: '开' })
  return params
}

/** A titled group of a menu's items. */
function MenuGroup({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="menu-group">
      <div className="menu-head">{name}</div>
      {children}
    </div>
  )
}

/**
 * Collapsible preview of what a draft would submit, kept inside the draft's 更多设置 menu so the card face stays clean
 * and un-sent drafts never claim anything was already sent.
 */
function DraftSubmitPreview({
  prompt,
  negative,
  modelName,
  place,
  inputs,
  params,
}: {
  prompt: string | null
  negative: string | null
  modelName: string
  place: string
  inputs: readonly { key: string; role: Role; label: string; name: string }[]
  params: readonly { label: string; value: string; mono?: boolean }[]
}) {
  const [open, setOpen] = useState(false)
  const groupRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const reveal = () => {
      const body = bodyRef.current
      if (!body) return
      const menu = body.closest?.('.menu') as HTMLElement | null | undefined
      if (!menu || !menu.clientHeight) {
        body.scrollIntoView?.({ block: 'nearest' })
        return
      }
      const menuRect = menu.getBoundingClientRect()
      const bodyRect = body.getBoundingClientRect()
      const groupRect = groupRef.current?.getBoundingClientRect() ?? bodyRect
      if (bodyRect.bottom > menuRect.bottom) {
        const needed = bodyRect.bottom - menuRect.bottom + 8
        const maxUp = Math.max(0, groupRect.top - menuRect.top)
        menu.scrollTop += Math.min(needed, maxUp)
      }
    }
    reveal()
    // Re-check after Popover's own rAF placement pass in case menu maxHeight adjusted on expansion.
    const frame = requestAnimationFrame(reveal)
    return () => cancelAnimationFrame(frame)
  }, [open])
  return (
    <div ref={groupRef} className="menu-group draft-submit-preview">
      <button type="button" className="draft-submit-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span>提交内容</span>
        <ChevronDown />
      </button>
      {open && (
        <div ref={bodyRef} className="draft-submit-body" role="region" aria-label="提交内容">
          <Stat label="提示词">
            <span className="draft-submit-prompt">{prompt === null ? '当前工作流不接收提示词' : prompt.trim() || '无'}</span>
          </Stat>
          {negative && (
            <Stat label="反向提示词">
              <span className="draft-submit-prompt">{negative}</span>
            </Stat>
          )}
          <div className="draft-submit-grid">
            <Stat label="模型">{modelName}</Stat>
            <Stat label="运行位置">{place}</Stat>
          </div>
          <Stat label="输入图片">
            {inputs.length ? (
              <span className="draft-submit-inputs">
                {inputs.map((item) => (
                  <span key={item.key} className="draft-submit-input" style={{ '--hue': roleHue[item.role] } as CSSProperties}>
                    <span className="role-dot" />
                    <span>{`${item.label}：${item.name}`}</span>
                  </span>
                ))}
              </span>
            ) : (
              '无'
            )}
          </Stat>
          <div className="draft-submit-grid">
            {params.map((item) => (
              <Stat key={item.label} label={item.label} {...(item.mono ? { mono: true } : {})}>
                {item.value}
              </Stat>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
