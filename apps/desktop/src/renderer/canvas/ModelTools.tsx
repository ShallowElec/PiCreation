import { creativePlan, type CreativePlan, type CreativeSource } from '@picreation/kernel/shared/creativePlan'
import { readImage, shownResult, type CastMember, type Offering, type Recipe } from '@picreation/kernel/shared/image'
import type { ControlChoice, CreativeTools } from '@picreation/plugin-api'
import { snapbackPatch } from '@picreation/kernel/shared/regions'
import type { TextMode } from '@picreation/kernel/shared/text'
import { useMemo, useState } from 'react'
import type { RecipeEdit } from '../actions'
import { applyMap } from '../actions/incoming'
import { Pencil } from '../icons'
import { useStore, type Store } from '../store'
import type { LinkedInput } from './CardControls'
import { Chip, MenuItem } from './controls'
import { ControlStudio } from './ControlStudio'
import { LayoutButton } from './LayoutEditor'
import { MotionButton } from './MotionEditor'
import { StudioButton } from './studio/Studio'
import { Transparent } from './Transparent'

interface Props {
  store: Store
  target: Parameters<typeof applyMap>[1]
  recipe: Recipe
  edit: RecipeEdit
  planned: ReturnType<typeof planForCard>
  asset?: string | undefined
  hasResult?: boolean
  words: string
  from: string | undefined
  mode: TextMode | undefined
}

/** A setting contributes only pictures a run would add, after explicit inputs. Their sizes aren't known here. */
export function planForCard(backend: Offering, recipe: Recipe, inputs: (LinkedInput & CreativeSource)[], cast: readonly CastMember[]) {
  const sources: CreativeSource[] = cast.length ? [...inputs] : inputs
  for (const member of cast) for (const _asset of member.adds) sources.push({ role: 'reference' })
  const plan = creativePlan(backend, recipe, sources)
  const frame = plan.tools.motion
    ? (inputs.find((i) => i.role === 'first')?.still ??
      inputs.find((i) => i.role === 'reference')?.still ??
      cast.find((c) => c.adds.length)?.adds[0])
    : undefined
  const control = plan.tools.drawing ? inputs.find((i) => i.role === 'control') : undefined
  return { plan, sources, frame, control }
}

/** Each editor is independent. The same catalog and plan drive a draft and a saved card. */
export function ModelTools({ target, planned, asset, hasResult, ...props }: Props) {
  const { recipe, edit, store } = props
  const studio = typeof target === 'string' && (hasResult || recipe.creation?.studio) && <StudioButton store={store} id={target} />
  if (recipe.creation?.studio) return studio || null
  const { plan, sources, frame, control } = planned
  const { tools, adapter, problem, inactive } = plan
  if (!studio && !Object.keys(tools).length && !problem && !inactive.length) return null
  const mode = sources.some((s) => s.role === 'init') ? '底图重绘' : plan.references ? '参考图编辑' : '当前模式'
  const why = inactive.length ? `当前模型在${mode}下不使用${inactive.join('、')}，设置已保留。` : ''
  return (
    <span className="creative-tools" role="group" aria-label="创作工具">
      {studio}
      {tools.layout && <LayoutButton {...props} tool={tools.layout} />}
      {tools.background && <Background recipe={recipe} edit={edit} plan={plan} />}
      {tools.drawing && adapter && (
        <Draw store={store} target={target} recipe={recipe} tool={tools.drawing} adapter={adapter} sources={sources} source={control} />
      )}
      {tools.transparent && <Transparent recipe={recipe} edit={edit} asset={asset} />}
      {tools.motion && <MotionButton store={store} recipe={recipe} edit={edit} asset={frame} />}
      {(problem || why) && (
        <Chip
          name="创作设置提示"
          label={problem ? '待调整' : '未生效'}
          title={[problem, why].filter(Boolean).join('\n')}
          warn
          menuClass="creative-message"
        >
          {() => (
            <>
              {problem && <p role="alert">{problem}</p>}
              {why && <p role="status">{why}</p>}
            </>
          )}
        </Chip>
      )}
    </span>
  )
}

function Background({ recipe, edit, plan }: Pick<Props, 'recipe' | 'edit'> & { plan: CreativePlan }) {
  const mode = recipe.creation?.snapback
  const unavailable =
    plan.matchesFirst === undefined
      ? '首张参考图尺寸未知，暂不能确认能否保留背景'
      : !plan.matchesFirst
        ? '请连接与输出同尺寸的首张参考图'
        : undefined
  const pending = mode === 'on' && !!unavailable
  const label = pending ? '背景待确认' : mode === 'on' ? '保留背景' : mode === 'off' ? '整图重绘' : '背景自动'
  return (
    <Chip label={label} name="背景处理" warn={pending} title={unavailable ?? '选择如何处理首张参考图的背景'}>
      {(close) => (
        <>
          {(
            [
              ['自动', undefined],
              ['保留背景', 'on'],
              ['整图重绘', 'off'],
            ] as const
          ).map(([title, value]) => (
            <MenuItem
              key={title}
              picked={mode === value}
              {...(value === 'on' && unavailable && { unsupported: unavailable })}
              onPick={() => {
                edit.set(snapbackPatch(recipe, value), { creation: recipe.creation })
                close()
              }}
            >
              {title}
            </MenuItem>
          ))}
          <p className="quiet">
            {unavailable ?? (plan.references > 1 ? '多图默认整图重绘。保留背景以首张参考图为准。' : '单图同尺寸时，自动保留未修改的背景。')}
          </p>
        </>
      )}
    </Chip>
  )
}

function Draw({
  store,
  target,
  recipe,
  tool,
  adapter,
  sources,
  source,
}: Pick<Props, 'store' | 'target' | 'recipe'> & {
  tool: NonNullable<CreativeTools['drawing']>
  adapter: ControlChoice
  sources: CreativeSource[]
  source: LinkedInput | undefined
}) {
  const [open, setOpen] = useState(false)
  const node = useStore(store, (s) => (open && source ? s.doc.nodes[source.from] : undefined))
  const drawing = useMemo(() => {
    const picture = readImage(node)
    const image = picture && shownResult(picture)
    return image && image.asset === source?.still && 'drawing' in image ? image.drawing : undefined
  }, [node, source?.still])
  return (
    <>
      <button
        type="button"
        className="layout-trigger"
        aria-haspopup="dialog"
        aria-label="构图"
        data-tip="制作或修改控制图"
        onClick={() => setOpen(true)}
      >
        <Pencil /> 构图
      </button>
      {open && (
        <ControlStudio
          store={store}
          recipe={recipe}
          adapter={{ ...adapter, kinds: tool.kinds }}
          fullRange={tool.fullRange || !!adapter.fullRange}
          source={source?.still}
          drawing={drawing}
          close={() => setOpen(false)}
          apply={(file, kind, strength, drawing) => {
            // A second installed adapter may supply the chosen kind. Resolve it again before creating the map.
            const control = {
              adapter: adapter.kinds.includes(kind) ? adapter.id : '',
              kind,
              strength,
              start: recipe.control.start,
              end: recipe.control.end,
            }
            const next = creativePlan(store.state.backend, { ...recipe, control }, sources)
            if (!next.adapter?.kinds.includes(kind) || !next.tools.drawing?.kinds.some((k) => k === kind))
              throw new Error('当前模型不再支持这种构图，请重新打开构图工具')
            control.adapter = next.adapter.id
            if (next.tools.drawing.fullRange || next.adapter.fullRange) {
              control.start = 0
              control.end = 1
            }
            return applyMap(store, target, recipe, source, file, control, drawing)
          }}
        />
      )}
    </>
  )
}
