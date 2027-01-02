/** One projection from editable intent to a model at a particular running place. No files or plugin code required. */
import type { ControlChoice, CreativeInput, CreativeTools, ModelChoice } from '@picreation/plugin-api'
import type { Offering, Recipe } from './image'
import { sentRecipe } from './promptLanguage'
import { regionProblem, type Motion } from './regions'
import { costsNothing } from './models'
import { studioInstructions, studioProblem, studioSize, studioTitle } from './studio'

export interface CreativeSource {
  role: string
  width?: number
  height?: number
  /** The input is a drawing that can be rendered again at the requested size. */
  editable?: boolean
}
export interface CreativePlan {
  tools: CreativeTools
  references: number
  matchesFirst?: boolean
  creation?: CreativeInput
  /** The selected drawable adapter, never a tile upscaler. */
  adapter?: ControlChoice
  /** The adapter of a connected map. A separately selected upscaler may differ from the drawing tool. */
  control?: ControlChoice
  prompt: string
  problem?: string
  inactive: string[]
}

/** Use the same wording in the preview, the request that is priced and the one ultimately sent. */
export function motionWords({ subject, points }: Motion, duration: number): string {
  const time = (t: number) => Number((t * duration).toFixed(3))
  const position = ({ x, y }: Motion['points'][number]) => `画面左起${Math.round(x * 100)}%、上起${Math.round(y * 100)}%`
  const segments = points.slice(1).map((point, i) => {
    const start = points[i]!
    const dx = point.x - start.x,
      dy = point.y - start.y
    const way = (dx < 0 ? '左' : dx > 0 ? '右' : '') + (dy < 0 ? '上' : dy > 0 ? '下' : '')
    return `${time(start.t)}–${time(point.t)} 秒${way ? `向${way}移动到${position(point)}` : '停留在原位'}`
  })
  return `运动提示：${subject}从${position(points[0]!)}开始，${segments.join('；')}。`
}

/** Model families can share one catalog. Only an adapter that actually understands a declared drawing kind is a default. */
export function drawingAdapter(model: ModelChoice, controls: readonly ControlChoice[], selected?: string, kind?: string) {
  const drawing = model.creative?.drawing
  if (!drawing) return
  const accepts = (c: ControlChoice) => (!c.family || c.family === model.family) && drawing.kinds.some((k) => c.kinds.includes(k))
  return (
    (selected && controls.find((c) => c.id === selected && accepts(c))) ||
    (kind && controls.find((c) => accepts(c) && c.kinds.includes(kind))) ||
    controls.find(accepts)
  )
}

function differentSize(source: CreativeSource, recipe: Recipe) {
  return (source.width !== undefined && source.width !== recipe.width) || (source.height !== undefined && source.height !== recipe.height)
}

function planControl(
  plan: CreativePlan,
  model: ModelChoice,
  controls: readonly ControlChoice[],
  recipe: Recipe,
  source: CreativeSource | undefined,
) {
  const { adapter, kind, start, end } = recipe.control
  const drawing = model.creative?.drawing
  if (drawing) {
    const match = drawingAdapter(model, controls, adapter, kind)
    if (match) {
      plan.adapter = match
      const kinds = drawing.kinds.filter((k) => controls.some((c) => (!c.family || c.family === model.family) && c.kinds.includes(k)))
      plan.tools.drawing = { ...drawing, kinds }
    }
  }
  if (!source) return
  const choice = adapter ? controls.find((c) => c.id === adapter) : drawing ? plan.adapter : controls[0]
  if (choice) plan.control = choice
  if (!drawing && !choice?.fullRange && !choice?.matchSize) return
  if (!choice) {
    plan.problem = '当前引擎没有可用的 ControlNet，请安装对应控制模型或断开构图'
  } else if (drawing && choice.family && choice.family !== model.family) {
    plan.problem = '当前模型与 ControlNet 不匹配，请更换控制模型'
  } else if (!choice.kinds.includes(kind)) {
    plan.problem = '当前控制模型不支持这张构图的类型，请更换模型或重新制作控制图'
  } else if ((choice.fullRange || drawing?.fullRange) && (start !== 0 || end !== 1)) {
    plan.problem = '当前模型的构图仅支持全程生效，请将介入和终止时机设为 0 和 1'
  } else if (choice.matchSize && !source.editable && differentSize(source, recipe)) {
    plan.problem = `请使用与生成尺寸 ${recipe.width}×${recipe.height} 相同的控制图`
  }
}

/** Also used with just the input roles while planning. Dimensions, when known, are those of the original, not a thumbnail. */
export function creativePlan(info: Offering | undefined, asked: Recipe, inputs: readonly CreativeSource[], backend?: string): CreativePlan {
  const recipe = sentRecipe(asked)
  const plan: CreativePlan = { tools: {}, prompt: recipe.prompt, inactive: [], references: 0 }
  const model = info?.models.find((m) => m.id === recipe.model && (backend === undefined || !('backends' in info) || m.backend === backend))
  const stated = model?.creative
  const design = recipe.creation
  if (stated && model && (model.unfit || model.lacking?.length)) {
    plan.problem = model.unfit ?? model.note ?? `缺少${model.lacking!.join('、')}`
    return plan
  }
  const { tools, inactive } = plan
  const studio = design?.studio
  if (stated?.studio) tools.studio = stated.studio
  if (studio) {
    const place = info && 'backends' in info ? info.backends.find((b) => b.id === model?.backend) : info
    if (!tools.studio || !place?.local || !model || !costsNothing(place, model) || ('machine' in place && place.machine)) {
      plan.problem = `「${studioTitle[studio.spec.kind]}」需要支持此功能的本机模型，请在创作工具箱中重新选择`
      return plan
    }
    if (inputs.length) plan.problem = '创作工具使用已保存的素材，请先断开额外的图片连线'
    if (studio.spec.kind === 'voice' && (!recipe.prompt.trim() || recipe.prompt.length > 1500 || recipe.prompt.includes('\0')))
      plan.problem ??= '声音设计需要 1–1500 字符的台词'
    const problem = studioProblem(studio, tools.studio, recipe.output)
    if (problem) plan.problem ??= problem
    const size = studioSize(studio)
    if (
      size.width !== recipe.width ||
      size.height !== recipe.height ||
      (size.fps !== undefined && size.fps !== recipe.fps) ||
      (size.duration !== undefined && size.duration !== recipe.duration)
    )
      plan.problem ??= '素材或镜头与卡片尺寸、时长不一致，请在创作工具箱中重新保存'
    if ('steps' in studio.spec && studio.spec.steps !== recipe.steps) plan.problem ??= '请在创作工具箱中设置采样步数'
    if (plan.problem) return plan
    const { spec, prompt } = studioInstructions(studio, recipe.prompt)
    plan.prompt = prompt
    plan.creation = { studio: spec }
    if (design.transparent && spec.kind === 'annotate' && stated?.transparent) plan.creation.transparent = true
    if (design.regions?.length || design.style || design.motion || design.snapback) inactive.push('其他创作设置')
    return plan
  }
  if (model?.capabilities?.some((c) => c === 'studio-image' || c === 'studio-video' || c === 'studio-audio')) {
    plan.problem = '请用「创作工具箱」添加素材并设置参数'
    return plan
  }
  if (recipe.output === 'image' && model && info) {
    const ref = inputs.find((i) => i.role === 'reference')
    if (ref) {
      plan.references = inputs.reduce((n, i) => n + Number(i.role === 'reference'), 0)
      if (ref.width !== undefined && ref.height !== undefined) plan.matchesFirst = !differentSize(ref, recipe)
    }
    const mode = inputs.some((i) => i.role === 'init') ? 'redraw' : ref ? 'reference' : 'generate'
    if (stated?.layout?.modes.includes(mode)) tools.layout = stated.layout
    if (stated?.transparent) tools.transparent = true
    if (stated?.background && mode === 'reference' && ref) {
      tools.background = stated.background
      if (design?.snapback === 'on' && differentSize(ref, recipe))
        plan.problem = '保留背景要求输出尺寸与第一张参考图相同，请调整尺寸或关闭保留背景'
    }
    const source = inputs.find((i) => i.role === 'control')
    if (stated?.drawing || source) {
      const controls = 'backends' in info ? info.backends.find((b) => b.id === model.backend)?.offers.controls : info.controls
      planControl(plan, model, controls ?? [], recipe, source)
    }
  } else if (recipe.output === 'video' && stated?.motion) tools.motion = stated.motion
  if (!design) return plan
  const { regions, style, snapback, transparent, motion } = design
  const active: CreativeInput = {}
  if (regions?.some((r) => !r.hidden)) {
    if (!tools.layout) inactive.push('布局')
    else {
      const issue = regionProblem(regions)
      if (issue) plan.problem ??= issue
      const visible: NonNullable<CreativeInput['regions']> = []
      const limit = tools.layout.palette?.region
      let skippedPalette = false
      for (const region of regions) {
        if (region.hidden) continue
        const { label, caption, bbox, text, palette } = region
        const item: (typeof visible)[number] = { label, caption, bbox }
        if (label === 'text' && text !== undefined) item.text = text
        if (palette?.length) {
          if (!limit) skippedPalette = true
          else if (palette.length > limit) plan.problem ??= `每个区域最多使用 ${limit} 种颜色`
          else item.palette = palette
        }
        visible.push(item)
      }
      active.regions = visible
      if (skippedPalette) inactive.push('区域配色')
    }
  }
  if (style) {
    const { palette, ...look } = style
    const hasStyle = Object.values(look).some((v) => v?.trim())
    if (hasStyle && tools.layout?.style) active.style = look
    else if (hasStyle) inactive.push('背景与风格')
    if (palette?.length) {
      const limit = tools.layout?.palette?.global
      if (!limit) inactive.push('全图配色')
      else if (palette.length > limit) plan.problem ??= `全图最多使用 ${limit} 种颜色`
      else active.style = { ...active.style, palette }
    }
  }
  if (snapback) {
    if (tools.background) active.snapback = snapback
    else inactive.push('背景处理')
  }
  if (transparent) {
    if (tools.transparent) active.transparent = true
    else inactive.push('透明背景')
  }
  if (motion) {
    if (tools.motion) plan.prompt = (recipe.prompt && recipe.prompt + '\n') + motionWords(motion, recipe.duration)
    else inactive.push('运动提示')
  }
  if (Object.keys(active).length) plan.creation = active
  return plan
}
