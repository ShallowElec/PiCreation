import { equal } from '@picreation/core'
import type { BackendInfo, BackendModel, BackendSummary, EnvInfo } from '@picreation/kernel/shared/api'
import { creativePlan } from '@picreation/kernel/shared/creativePlan'
import {
  connectedSockets,
  IMAGE,
  nameFromPrompt,
  placeOf,
  readImage,
  shownResult,
  studioRecipe,
  type ImageParams,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { costsNothing } from '@picreation/kernel/shared/models'
import { placeBlocker } from '@picreation/kernel/shared/standing'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { studioMedia, studioNeedsPrompt, studioTitle, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioData, StudioTool } from '@picreation/plugin-api'
import { NODE_SIZE, allRects, newRecipe, run, wordsOf } from '../../actions'
import { createdId, send } from '../../actions/commands'
import { cardsSaved } from '../../film/project'
import { holds, lostJob, type State, type Store } from '../../store'
import { toast } from '../../toast'
import { besides, draftSize, nodeRect, placeAround } from '../geometry'
import { busy } from '../cardControls/run'

export interface Choice {
  key: string
  model: BackendModel
  engine: BackendSummary
  tool: StudioTool
  blocked: string | undefined
  choose: boolean
}

const reconstructionRank = ({ tool }: Choice) => (tool.reconstruction === 'trellis2' ? 0 : tool.reconstruction === 'pixal3d' ? 1 : 2)

/** A tool is an offer by a particular local backend, not a property of every model with the same id. */
export function studioChoices(info: BackendInfo, envs: EnvInfo[]): Choice[] {
  const choices: Choice[] = []
  for (const model of info.models) {
    const tool = model.creative?.studio
    if (!tool) continue
    const engine = info.backends.find((b) => b.id === model.backend)
    if (!engine?.local || engine.machine || !costsNothing(engine, model)) continue
    const stop = placeBlocker(info, envs, model.id, model.backend)
    const blocked =
      model.unfit ??
      (!engine.ready ? engine.problem : undefined) ??
      stop?.why ??
      (model.lacking?.length ? model.note || `缺少${model.lacking.join('、')}` : undefined)
    choices.push({
      model,
      engine,
      tool,
      key: JSON.stringify([model.offer ?? model.id, model.backend]),
      blocked,
      choose: placeOf(info, model.id) !== model.backend,
    })
  }
  return choices.sort(
    (a, b) =>
      Number(!!a.blocked) - Number(!!b.blocked) || Number(a.choose) - Number(b.choose) || reconstructionRank(a) - reconstructionRank(b),
  )
}

export type Request = NonNullable<State['studio']>

export const is3d = (kind: StudioTool['kind']) => kind === 'model3d' || kind === 'scene3d'

/** Freeze both the displayed result and the card recipe. Neither is necessarily the other's source. */
export function startStudio(store: Store, request: Request) {
  if (!holds(store.state, 'edit')) return null
  const { id } = request
  const session = { visit: store.operation(), cuts: store.cuts }
  if (id === null) return { ...session, id, picture: undefined, index: -1, result: undefined, source: undefined, base: newRecipe(store) }
  const picture = readImage(store.state.doc.nodes[id])
  if (!picture) return null
  const index = request.result ?? picture.current
  const result = picture.results[index]
  if (request.result !== undefined && !result && picture.results.length) return null
  const shown = index === picture.current ? shownResult(picture) : result
  return {
    id,
    index,
    result,
    picture,
    source: shown ? studioMedia(shown) : undefined,
    base: picture.recipe ?? newRecipe(store),
    ...session,
  }
}
export type StudioStart = NonNullable<ReturnType<typeof startStudio>>
export type Start = Extract<StudioStart, { id: string }>

export interface Draft {
  studio: Studio
  key: string
  prompt: string
  transparent: boolean
  review?: StudioData | undefined
}

export function planStudio(base: Recipe, draft: Draft, choice: Choice | undefined, info: BackendInfo) {
  const { studio, prompt, transparent } = draft
  const { spec } = studio
  if (!choice) return { problem: '请选择支持此工具的本地模型' }
  if (draft.review)
    return {
      problem:
        spec.kind === 'manga' ? '请先追加分镜或导出校对结果，还原识别结果后可保存参数' : '请先导出或使用校对后的台词，再还原时码以保存参数',
    }
  if (spec.kind === 'voice') {
    if (!prompt.trim()) return { problem: '请填写配音台词' }
    if (!spec.description.trim()) return { problem: '请填写声音描述' }
  }
  if (spec.kind === 'align' && !spec.transcript.trim()) return { problem: '请填写对齐台词' }
  if (spec.kind === 'pins' && !spec.points.length) return { problem: '请在第一帧选择追踪点' }
  if (studioNeedsPrompt(spec.kind) && !prompt.trim()) return { problem: '请填写全局提示词' }
  if (spec.kind === 'direct' && (!spec.segments.length || spec.segments.some((s) => !s.prompt.trim())))
    return { problem: '请添加至少两张关键帧，并填写各段动作' }
  if (spec.kind === 'annotate' && (!spec.marks.length || spec.marks.some((mark) => !mark.text.trim())))
    return { problem: '请标记要修改的位置，并写下每处的要求' }
  if (spec.kind === 'move' && !spec.tracks.length) return { problem: '请绘制一条轨迹或复用已有轨迹' }
  if (spec.kind === 'track' && !spec.points.length) return { problem: '请在第一帧点选追踪目标' }
  if (spec.kind === 'retype' && (!spec.edits.length || spec.edits.some((edit) => !edit.text.trim())))
    return { problem: '请框选文字，并填写替换内容' }
  if (spec.kind === 'concept' && !spec.query.trim()) return { problem: '请用英文短语描述要选择的主体' }
  if (spec.kind === 'fusion' && spec.roles.some((role) => !role.trim())) return { problem: '请分别填写每张参考图的用途' }
  if (spec.kind === 'remake' && !spec.frames.length) return { problem: '请选择关键帧并添加修改后的图片' }
  try {
    // A remote copy may precede the selected local model under the same id.
    const catalog = is3d(spec.kind) ? { models: [choice.model], backends: [choice.engine] } : info
    const recipe = studioRecipe(base, choice.model.id, studio, prompt, catalog)
    if (spec.kind === 'annotate' && recipe.creation) {
      if (transparent && choice.model.creative?.transparent) recipe.creation.transparent = true
      else delete recipe.creation.transparent
    }
    const plan = creativePlan(info, recipe, [], choice.engine.id)
    if (plan.problem) return { problem: plan.problem }
    return { recipe, plan }
  } catch (error) {
    return { problem: wordsOf(error, '请检查创作参数').message }
  }
}

export function updateProblem(state: State, start: Start): string | undefined {
  const { id, picture } = start
  const current = readImage(state.doc.nodes[id])
  if (!picture.recipe?.creation?.studio || !equal(current?.recipe, picture.recipe)) return '卡片已更改，请另存为新卡或重新打开'
  if (connectedSockets(state.doc, id).length) return '当前卡有外部连线，请断开输入或另存为新卡'
  if (busy(state.runs.get(id)) || state.starting.has(id) || lostJob(state, id)) return '当前卡有未结束的任务，可另存为新卡'
}

/** A replacement can have the same preview, but a different model and generation recipe. */
export function sourceProblem(start: StudioStart, current: ImageParams | null, checkResult = true) {
  if (start.id !== null && !current) return '原卡片已移除，请重新选择素材'
  if (checkResult && start.result && !equal(current?.results[start.index], start.result)) return '原结果已更改，请重新打开创作工具箱'
}

function assertAccess(start: StudioStart) {
  const { store, here } = start.visit
  if (!here() || store.cuts !== start.cuts || !store.state.online || !holds(store.state, 'edit'))
    throw new Error('页面、连接或编辑权限已更改，请重新打开创作工具箱')
}

type Save = { recipe: Recipe; choice: Choice; update: boolean; generate: boolean } | { media: StudioMedia; name: string; lineart?: boolean }

/** The existing command and queue paths own undo, revision checks, billing and cancellation. */
export async function saveStudio(start: StudioStart, save: Save, requestId: string, stillOpen: () => boolean): Promise<void> {
  const { id, visit } = start
  const { store } = visit
  const update = start.id !== null && 'recipe' in save && save.update ? start : undefined
  const generate = 'recipe' in save && save.generate
  if (update) await cardsSaved(store, [update.id])
  if (!stillOpen()) return
  assertAccess(start)
  const state = store.state
  const node = id !== null ? state.doc.nodes[id] : undefined
  const source = readImage(node)
  const three = 'recipe' in save && is3d(save.choice.tool.kind)
  const stale = sourceProblem(start, source, three || 'media' in save)
  if (stale) throw new Error(stale)
  const canRun = (choice: Choice) => {
    const current = studioChoices(store.state.backend, store.state.envs).find((c) => c.key === choice.key)
    return (
      current &&
      current.model.id === choice.model.id &&
      !current.blocked &&
      !current.choose &&
      equal(current.tool, choice.tool) &&
      holds(store.state, 'run')
    )
  }
  if (update) {
    const problem = updateProblem(state, update)
    if (problem) throw new Error(problem)
    if (generate && stepsOf(source!).some((step) => step.on)) throw new Error('这张卡还有编辑步骤，请先更新参数，再从卡片确认运行')
  }
  if (generate && !canRun(save.choice)) throw new Error('运行权限或本地模型已更改，请重新预检')
  const recipe = 'recipe' in save ? save.recipe : null
  let problem: string | undefined
  const operation = store.operation()
  const options = {
    ...operation,
    id: requestId,
    refused: (why: { message: string }) => {
      problem = why.message
    },
  }
  let target: string
  if (update && equal(recipe, update.picture.recipe)) target = update.id
  else {
    const add = () => {
      const size = draftSize('media' in save ? save.media : save.recipe)
      const taken = allRects(store)
      const position = node && source ? besides(nodeRect(node, source), size, taken) : placeAround([size], { x: 0, y: 0 }, taken)[0]!
      const name =
        'media' in save
          ? save.name
          : save.recipe.prompt.trim()
            ? nameFromPrompt(save.recipe.prompt)
            : studioTitle[save.recipe.creation!.studio!.spec.kind]
      const params: ImageParams = {
        name,
        recipe,
        results:
          'media' in save
            ? [save.lineart ? { ...save.media, drawing: { kind: 'lineart', base: save.media.asset, strokes: [] } } : save.media]
            : [],
        current: 0,
        steps: [],
        outputs: {},
        size: NODE_SIZE,
      }
      return send('node.create', { type: IMAGE, position, params }, options)
    }
    const outcome = update
      ? await send(
          'image.setRecipe',
          { id: update.id, recipe: { ...recipe, plugins: recipe?.plugins ?? {}, modelFields: recipe?.modelFields ?? {} } },
          options,
        )
      : await add()
    if (!outcome.ok) throw new Error(problem ?? (outcome.code === 'stale' ? '项目刚有变化，请确认参数后再保存' : '未保存参数，请检查连接'))
    target = update ? update.id : createdId(outcome)!
    if (!(await store.received(operation.documentId, outcome.rev)) || !visit.here() || !stillOpen()) return
  }
  const saved = readImage(store.state.doc.nodes[target])
  if (!saved) {
    toast('卡片已移除，未运行')
    return
  }
  store.set({ showNode: target })
  if (generate) {
    if (
      store.cuts !== start.cuts ||
      !store.state.online ||
      !holds(store.state, 'edit') ||
      (three && id !== null && sourceProblem(start, readImage(store.state.doc.nodes[id]))) ||
      !canRun(save.choice) ||
      !equal(saved.recipe, recipe) ||
      busy(store.state.runs.get(target)) ||
      connectedSockets(store.state.doc, target).length ||
      stepsOf(saved).some((step) => step.on)
    ) {
      toast('卡片、连接或运行条件已更改，未运行')
      return
    }
    await run(store, [target], {})
  }
}
