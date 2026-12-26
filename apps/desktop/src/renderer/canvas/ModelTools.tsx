import type { ControlChoice } from '@picreation/plugin-api'
import {
  capabilitiesOf,
  controlFor,
  offersFor,
  readImage,
  shownResult,
  type CastMember,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { snapbackPatch } from '@picreation/kernel/shared/regions'
import type { TextMode } from '@picreation/kernel/shared/text'
import { useState } from 'react'
import type { RecipeEdit } from '../actions'
import { applyMap } from '../actions/incoming'
import { Pencil } from '../icons'
import { useStore, type Store } from '../store'
import type { LinkedInput } from './CardControls'
import { Chip, MenuItem } from './controls'
import { ControlStudio } from './ControlStudio'
import { LayoutButton } from './LayoutEditor'
import { Transparent } from './Transparent'

interface Props {
  store: Store
  target: Parameters<typeof applyMap>[1]
  recipe: Recipe
  edit: RecipeEdit
  inputs: LinkedInput[]
  cast: readonly CastMember[]
  asset?: string | undefined
  words: string
  from: string | undefined
  mode: TextMode | undefined
}

/** The canvas has one prompt row. Show only tools the selected model can actually use with these inputs. */
export function ModelTools({ target, inputs, cast, asset, ...props }: Props) {
  const { recipe, edit, store } = props
  const backend = useStore(store, (s) => s.backend)
  if (recipe.output !== 'image') return null
  const able = capabilitiesOf(backend, recipe.model)
  if (able.includes('ideogram-layout')) {
    if (inputs.some((i) => i.role === 'init'))
      return (
        <span className="layout-trigger" data-tip="使用底图重绘时，布局和配色暂不生效">
          底图重绘
        </span>
      )
    const refs = inputs.filter((i) => i.role === 'reference')
    const count = refs.length + cast.reduce((n, c) => n + c.adds.length, 0)
    return count ? (
      <Background store={store} recipe={recipe} edit={edit} count={count} first={refs[0]?.from} />
    ) : (
      <LayoutButton {...props} ideogram />
    )
  }
  if (able.includes('moss-layout')) return <LayoutButton {...props} />
  const adapter = able.includes('control-studio') && controlFor(backend, recipe.model, offersFor(backend, recipe.model).controls)
  return (
    <>
      {adapter && (
        <Draw store={store} target={target} recipe={recipe} adapter={adapter} source={inputs.find((i) => i.role === 'control')} />
      )}
      {able.includes('transparent-image') && <Transparent recipe={recipe} edit={edit} asset={asset} />}
    </>
  )
}

function Background({
  store,
  recipe,
  edit,
  count,
  first,
}: Pick<Props, 'store' | 'recipe' | 'edit'> & { count: number; first: string | undefined }) {
  const same = useStore(store, (s) => {
    const source = first && readImage(s.doc.nodes[first])
    const image = source && shownResult(source)
    return !!image && image.width === recipe.width && image.height === recipe.height
  })
  const mode = recipe.plugins?.['picreation.diffusion-servers']?.['snapback']
  const label = mode === 'on' ? '保留背景' : mode === 'off' ? '整图重绘' : '背景自动'
  return (
    <Chip label={label} name="背景处理" warn={mode === 'on' && !same} title="参考图编辑不使用布局和配色">
      {(close) => (
        <>
          <p className="quiet">参考图编辑只使用编辑指令，已保存的布局和配色暂不生效。</p>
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
              {...(value === 'on' && !same && { unsupported: '请连接与输出同尺寸的首张参考图' })}
              onPick={() => {
                edit.set(snapbackPatch(recipe, value), { plugins: recipe.plugins })
                close()
              }}
            >
              {title}
            </MenuItem>
          ))}
          <p className="quiet">{count > 1 ? '多图默认整图重绘。保留背景以首张参考图为准。' : '单图同尺寸时，自动保留未修改的背景。'}</p>
        </>
      )}
    </Chip>
  )
}

function Draw({
  store,
  target,
  recipe,
  adapter,
  source,
}: Pick<Props, 'store' | 'target' | 'recipe'> & { adapter: ControlChoice; source: LinkedInput | undefined }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="layout-trigger"
        aria-haspopup="dialog"
        aria-label="构图"
        data-tip="摆姿势、画草图，或从图片提取轮廓和深度"
        onClick={() => setOpen(true)}
      >
        <Pencil /> 构图
      </button>
      {open && (
        <ControlStudio
          store={store}
          recipe={recipe}
          adapter={adapter}
          source={source?.still}
          close={() => setOpen(false)}
          apply={(file, kind, strength) =>
            applyMap(store, target, recipe, source, file, { adapter: adapter.id, kind, strength, start: 0, end: 1 })
          }
        />
      )}
    </>
  )
}
