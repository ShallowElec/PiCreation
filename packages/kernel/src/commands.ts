/** Commands the app adds to the core's: edits to pictures, and edits of several records that undo as one step. */
import { CommandError, defineCommand, equal, removeAt, type ProjectDocument, type Sender, type Transaction } from '@picreation/core'
import { stepTitles, type EditStepContribution } from '@picreation/plugin-api'
import { shotPlaces, withoutSetting } from './shared/shotPlaces'
import { z } from 'zod'
import { OWNER } from './shared/calls/worker'
import { boardPlaces, type BoardCard } from './shared/board'
import { filmPlace, filmTypeNames, readFilm, replaceEpisode, type FilmEdit } from './shared/film'
import { FRAME, readFrame } from './shared/frame'
import { CAST_ROW, NODE_SIZE, placeAround } from './shared/layout'
import { panelPixels } from './shared/mangaShots'
import { PICTURE_ID } from './shared/mediaId'
import { filmChange } from './shared/reviews'
import { storySchema } from './shared/story'
import { studioProblem } from './shared/studio'
import { FILM_TYPES } from './shared/nodeTypes'
import {
  cardRects,
  IMAGE,
  imageParamsSchema,
  inputEdges,
  nameFromPrompt,
  NOTHING_OFFERED,
  keptRecipe,
  recipeSchema,
  OUT,
  PROMPT,
  readImage,
  replacedLine,
  runRecipe,
  shownResult,
  stepChain,
  storedTextMode,
  type Recipe,
  type Result,
  type Role,
  type Socket,
} from './shared/image'
import { kindOf, mediaAssetSchema } from './shared/media'
import { cardToMake, latestSince, takesOver } from './shared/shots'
import { shotDisplayNumber, shotPicture } from './shared/storyboard'
import { choicesOf, placeAfter, stepsOf, toolSchema, withDrafts, type Step } from './shared/steps'
import { TEXT_MODES, TEXT_OUT, type TextMode } from './shared/text'
import { editBoard, removedCards, shotCommands, shotEdit, storeFilm, takeOver } from './shotCommands'

const castArgs = z.strictObject({ cast: imageParamsSchema.shape.cast, castOut: imageParamsSchema.shape.castOut })

/** Has picture `id` go by the settings of its shot, less those of `castOut`, or by those of `cast` in their place. */
function putCast(tx: Transaction, id: string, { cast, castOut }: z.infer<typeof castArgs>): void {
  const node = tx.node(id)
  if (!readImage(node)?.recipe) throw new CommandError('this picture has no recipe')
  const { cast: _cast, castOut: _out, ...params } = node.params
  tx.put('nodes', { ...node, params: { ...params, ...(cast && { cast }), ...(castOut?.length && { castOut }) } })
}

/** Which settings a picture is made with: what is its own of them, all of it, so that an empty one follows its shot again. */
const setCast = defineCommand({
  id: 'image.setCast',
  title: '修改参考',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: castArgs.extend({ id: z.string() }),
  run(tx, { id, ...cast }) {
    putCast(tx, id, cast)
  },
})

/** Has one setting go along no more with a picture, whatever was taken off it since the page last heard. */
const takeSettingOff = defineCommand({
  id: 'image.takeSettingOff',
  title: '修改参考',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ id: z.string(), entityId: z.string() }),
  run(tx, { id, entityId }) {
    putCast(tx, id, withoutSetting(readImage(tx.node(id)) ?? {}, entityId))
  },
})

/** Has one setting of a picture that has its own go along as the version it is at, whatever changed since the page last heard. */
const updateSetting = defineCommand({
  id: 'image.updateSetting',
  title: '修改参考',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ id: z.string(), entityId: z.string() }),
  run(tx, { id, entityId }) {
    const { cast } = readImage(tx.node(id)) ?? {}
    const entity = readFilm(tx.document.nodes).film.entities.find((one) => one.id === entityId)
    if (!cast || !entity) throw new CommandError('this picture has no such setting of its own')
    putCast(tx, id, { cast: cast.map((ref) => (ref.entityId === entityId ? { entityId, revisionId: entity.current } : ref)) })
  },
})

/**
 * Puts `recipe`'s fields over those of picture `id`'s recipe as the kernel's document has it, and names it `name` if given.
 * The file the recipe's model was brought in by (`Recipe.source`) goes once the recipe names another model, in the same
 * step, so one undo brings back both: kept, it would still offer the old model to everyone in the project. An empty set
 * of plugins' values is left out, as a recipe that never held any leaves it: 用这张的参数 of a result made with none sends
 * one, and the recipe is then the result's again, which is up to date only when the two are alike to the field. A card of
 * a shot set to just what its shot says goes on following it (`keptRecipe`), and another prompt is no longer the last its
 * shot said.
 */
function mergeRecipe(tx: Transaction, id: string, recipe: Record<string, unknown>, name?: string, cast?: z.infer<typeof castArgs>): void {
  // Before the prompt, as what a card says that follows its shot tells of the settings it goes by.
  if (cast) putCast(tx, id, cast)
  const node = tx.node(id)
  const p = readImage(node)
  if (!p?.recipe) throw new CommandError('this picture has no recipe')
  const merged: Record<string, unknown> = { ...keptRecipe(tx.document, id, { ...p.recipe, ...recipe } as Recipe) }
  // A partial model/output edit must not carry the old permission to speak into a different task.
  if (p.recipe.speech && (merged['output'] !== 'audio' || (merged['model'] !== p.recipe.model && !recipe['speech'])))
    delete merged['speech']
  for (const key of ['plugins', 'modelFields', 'creation']) if (equal(merged[key], {})) delete merged[key]
  if (equal(merged['english'], [])) delete merged['english']
  const { source, ...rest } = merged
  const left = typeof source === 'object' && source !== null && (source as { model?: unknown }).model !== merged['model']
  const { lastWords, ...params } = node.params
  const kept = lastWords !== undefined && merged['prompt'] === p.recipe.prompt ? { lastWords } : {}
  tx.put('nodes', { ...node, params: { ...params, ...kept, recipe: left ? rest : merged, ...(name === undefined ? {} : { name }) } })
}

/**
 * Changes some fields of a picture's recipe and keeps the rest as they are in the kernel's document, so two quick edits made
 * from the page's slightly older copy never undo each other.
 */
const setRecipe = defineCommand({
  id: 'image.setRecipe',
  title: '修改参数',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({
    id: z.string(),
    recipe: z.record(z.string(), z.json()),
    name: z.string().optional(),
    /** What is the picture's own of its settings from then on (`image.setCast`), as it takes back an older result's; left as it is without. */
    cast: castArgs.optional(),
  }),
  run(tx, { id, recipe, name, cast }) {
    mergeRecipe(tx, id, recipe, name, cast)
  },
})

/** Changes fields of several pictures' recipes, each as `image.setRecipe` does, as one undo step: an edit of a selection. */
const setRecipes = defineCommand({
  id: 'image.setRecipes',
  title: '修改参数',
  effect: 'edit',
  about: { at: 'canvas', risks: [], note: '一次改几张图片，撤销也是一步' },
  args: z.strictObject({ items: z.array(setRecipe.args).min(1) }),
  run(tx, { items }) {
    for (const { id, recipe, name, cast } of items) mergeRecipe(tx, id, recipe, name, cast)
  },
})

/** What the plugin of step kind `kind` declares it as, which names changes to such steps in the undo history; none when unknown. */
export type StepKindOf = (kind: string) => Pick<EditStepContribution, 'name' | 'settings'> | null

/**
 * A change of the settings `keys` of a step of `kind`, as the undo history names it: by the title of the one it changed,
 * which may begin with 修改 itself, as 修改内容 does.
 */
function settingsLabel(kindOf: StepKindOf, kind: unknown, keys: readonly string[]): string {
  const declared = typeof kind === 'string' && keys.length === 1 ? kindOf(kind) : null
  const titled = declared && stepTitles(declared)[keys[0]!]
  if (!titled) return '修改步骤设置'
  const title = typeof titled === 'string' ? titled : titled.title
  return title.startsWith('修改') ? title : `修改${title}`
}

/** A step as sent: any JSON, which the session checks once the command has run. */
type Sent = { id?: unknown; on?: unknown; draft?: unknown; kind?: unknown; settings?: Record<string, unknown> }

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** A step sent as anything but an object, which the session refuses, reads as one with no fields. */
const sent = (s: unknown): Sent => (s !== null && typeof s === 'object' && !Array.isArray(s) ? s : {})

/**
 * What replacing a picture's steps `before` with `after` did, as one undo step's name: a step added, removed or moved,
 * turned on or off, or its settings changed (`settingsLabel`).
 */
function stepsLabel(before: readonly Sent[], after: readonly Sent[], kindOf: StepKindOf): string {
  const was = new Map(before.map((s) => [s.id, s]))
  const now = new Set(after.map((s) => s.id))
  if (after.some((s) => !was.has(s.id))) return '添加步骤'
  if (before.some((s) => !now.has(s.id))) return '删除步骤'
  const changed = after.filter((s) => !same(s, was.get(s.id)))
  if (changed.length === 0)
    return same(
      before.map((s) => s.id),
      after.map((s) => s.id),
    )
      ? '修改编辑步骤'
      : '移动步骤'
  const [step] = changed
  const old = was.get(step?.id)
  if (changed.length > 1 || !step || !old) return '修改编辑步骤'
  if (step.on !== old.on) return step.on ? '启用步骤' : '停用步骤'
  const keys = Object.keys({ ...old.settings, ...step.settings }).filter((k) => !same(old.settings?.[k], step.settings?.[k]))
  return settingsLabel(kindOf, step.kind, keys)
}

/** Whose drafts a sender's are: on a server those of the person it is for, an agent's and a plugin's too; elsewhere the owner's. */
const personOf = ({ account }: Sender): string => account ?? OWNER.id

/**
 * Replaces a picture's edit steps; adding, changing, moving, turning off and removing one are all this, so each is one
 * undo step, named for which it was (`stepsLabel`). People's drafts (`Step.draft`) are none of these and stay
 * (`withDrafts`), but the sender's own, which one among `steps` takes the place of. Outputs stay: a step put back by undo
 * finds its output current again. Main checks the steps themselves.
 */
const setSteps = (kindOf: StepKindOf) =>
  defineCommand({
    id: 'image.setSteps',
    title: '修改编辑步骤',
    label: ({ id, steps }, document) => {
      const now = steps.map(sent).filter((s) => s.draft === undefined)
      return stepsLabel(stepsOf(readImage(document.nodes[id]) ?? { steps: [] }), now, kindOf)
    },
    effect: 'edit',
    about: { at: 'canvas', risks: [] },
    args: z.strictObject({ id: z.string(), steps: z.array(z.json()) }),
    run(tx, { id, steps }, sender) {
      const by = personOf(sender)
      const node = tx.node(id)
      const p = readImage(node)
      if (!p) throw new CommandError('this node is not a picture')
      const next = steps.map(sent).filter((s) => s.draft === undefined || s.draft === by)
      const had = next.some((s) => s.draft !== undefined) ? p.steps.filter((s) => s.draft !== by) : p.steps
      tx.put('nodes', { ...node, params: { ...node.params, steps: withDrafts(next, had) } })
    },
  })

/**
 * Puts in what the tool in the sender's hand is set to, after step `after` or before the first: off, it is kept as their
 * draft (`Step.draft`); on, it is the step the draft becomes as it runs. Either takes the place of the draft they had,
 * and nobody else's. The undo step is named for the setting `set` a draft got, or for the tool that runs, at once with a
 * draft that names no setting.
 */
const putStep = (kindOf: StepKindOf) =>
  defineCommand({
    id: 'image.putStep',
    title: '添加步骤',
    label: ({ step, set }) =>
      step.on || set === undefined ? (kindOf(step.kind)?.name ?? '添加步骤') : settingsLabel(kindOf, step.kind, [set]),
    effect: 'edit',
    about: { at: 'canvas', risks: [] },
    args: z.strictObject({ id: z.string(), ...toolSchema.shape, set: z.string().optional() }),
    run(tx, { id, after, step: { draft: _draft, ...step } }, sender) {
      const by = personOf(sender)
      const node = tx.node(id)
      const p = readImage(node)
      if (!p) throw new CommandError('this node is not a picture')
      const steps = p.steps.filter((s) => s.draft !== by)
      const at = placeAfter(steps, after)
      if (at < 0) throw new CommandError(`this picture has no step ${after}`)
      const put: Step = step.on ? step : { ...step, draft: by }
      tx.put('nodes', { ...node, params: { ...node.params, steps: steps.toSpliced(at, 0, put) } })
    },
  })

/**
 * Chooses the result `asset` of an edit step, of those made from the picture it reads now, for the picture, the steps
 * after it and every line leaving it to go by, and gives the step back the words, mask and settings that made it. Of
 * two that are the same file, `at` says of which run (`StepResult.made`).
 */
const chooseVariant = defineCommand({
  id: 'image.chooseVariant',
  title: '选择结果',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ id: z.string(), step: z.string(), asset: z.string(), at: z.int().optional() }),
  run(tx, { id, step, asset, at }) {
    const node = tx.node(id)
    const p = readImage(node)
    if (!p) throw new CommandError('this node is not a picture')
    const link = stepChain(p).find((l) => l.step.id === step)
    const chosen = link && choicesOf(link).find((r) => r.asset === asset && (at === undefined || r.made.at === at))
    if (!chosen) throw new CommandError(`this step made no ${asset} from the picture it reads`)
    const variants = link.output?.variants
    const outputs = { ...p.outputs, [step]: { ...chosen, ...(variants ? { variants } : {}) } }
    const steps = p.steps.map((s) => (s.id === step ? { ...s, ...chosen.made.step } : s))
    tx.put('nodes', { ...node, params: { ...node.params, steps, outputs } })
  },
})

/** Shows another of a picture's results: an undo step of its own, named for what the person did rather than 修改. */
const setCurrent = defineCommand({
  id: 'image.setCurrent',
  title: '设为当前',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ id: z.string(), index: z.int().min(0) }),
  run(tx, { id, index }) {
    const node = tx.node(id)
    const p = readImage(node)
    if (!p) throw new CommandError('this node is not a picture')
    if (!p.results[index]) throw new CommandError(`this picture has no result ${index}`)
    tx.put('nodes', { ...node, params: { ...node.params, current: index } })
  },
})

/**
 * Puts another file in an imported picture's place, for its edit steps and the lines leaving it to start from. The one
 * it had stays among its results, so choosing between them is never a second import.
 */
const replacePicture = defineCommand({
  id: 'image.replace',
  title: '替换图片',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ id: z.string(), asset: z.string(), width: z.int().min(1), height: z.int().min(1) }),
  run(tx, { id, ...file }) {
    const node = tx.node(id)
    const p = readImage(node)
    if (!p || p.recipe) throw new CommandError('this node is not an imported picture')
    const had = p.results.findIndex((r) => r.asset === file.asset)
    const [results, current] = had < 0 ? [[...p.results, file], p.results.length] : [p.results, had]
    tx.put('nodes', { ...node, params: { ...node.params, results, current } })
  },
})

/**
 * Removes results of a picture, as one undo step: 删除这张 one, 只保留喜欢的 those not liked. They are named by their
 * files and, where two designs share a preview, the time each was made. Places shift as results go:
 * a request sent from a copy that is behind, as a second click before the first removal
 * reaches the page, would take whatever result moved into the place. One no longer there is refused. The one shown
 * stays shown; when it goes, the newest one left is. Their files stay in assets/, where only 清理未使用的文件 takes
 * what nothing uses, so undo brings them back as they were. An imported picture keeps its one result, as it can never
 * be made again.
 */
const removeResults = defineCommand({
  id: 'image.removeResults',
  title: '删除结果',
  effect: 'destructive',
  about: { at: 'canvas', risks: [], note: '共享项目里删除别人做的图片时，只有删除的人能撤销' },
  args: z.strictObject({
    id: z.string(),
    assets: z.array(z.union([z.string(), z.strictObject({ asset: z.string(), at: z.int().nullable() })])).min(1),
  }),
  run(tx, { id, assets }) {
    const node = tx.node(id)
    const p = readImage(node)
    if (!p) throw new CommandError('this node is not a picture')
    const gone = new Set<Result>()
    for (const target of assets) {
      const asset = typeof target === 'string' ? target : target.asset
      let found: Result | undefined
      for (const result of p.results) {
        if (result.asset !== asset || (typeof target !== 'string' && (result.made?.at ?? null) !== target.at)) continue
        if (found) throw new CommandError('多份结果使用同一张预览图，请重新选择要删除的结果')
        found = result
      }
      if (!found) throw new CommandError(`this picture has no result ${asset}`)
      gone.add(found)
    }
    const results = p.results.filter((r) => !gone.has(r))
    if (!p.recipe && results.length === 0) throw new CommandError('an imported picture keeps its result')
    const shown = results.findIndex((r) => r === p.results[p.current])
    const current = shown >= 0 ? shown : Math.max(results.length - 1, 0)
    tx.put('nodes', { ...node, params: { ...node.params, results, current } })
  },
})

/** Likes or unlikes results of one or more pictures, as one undo step: liking a whole selection is one action. */
const like = defineCommand({
  id: 'image.like',
  title: '标记喜欢',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ items: z.array(z.strictObject({ id: z.string(), index: z.int().min(0) })).min(1), liked: z.boolean() }),
  run(tx, { items, liked }) {
    for (const { id, index } of items) {
      const node = tx.node(id)
      const p = readImage(node)
      if (!p) throw new CommandError('this node is not a picture')
      if (!p.results[index]) throw new CommandError(`this picture has no result ${index}`)
      const results = p.results.map((r, i) => (i === index ? { ...r, liked } : r))
      tx.put('nodes', { ...node, params: { ...node.params, results } })
    }
  },
})

const position = z.strictObject({ x: z.number(), y: z.number() })

/**
 * Has picture `id` join the words of the text that feeds its 文本 port by `mode` (`ImageParams.textMode`); with none,
 * as a line drawn before lines chose.
 */
function joinBy(tx: Transaction, id: string, mode: TextMode | undefined): void {
  const node = tx.node(id)
  if (!readImage(node)) throw new CommandError('only a picture takes a text')
  const { textMode: _was, ...params } = node.params
  tx.put('nodes', { ...node, params: mode === undefined ? params : { ...params, textMode: mode } })
}

/**
 * Connects text `from` to picture `to`'s 文本 port, its words joining the picture's own prompt by `mode`, as one step:
 * the line and how it joins, which the picture keeps as a line holds nothing, come and go together. With `replace`, the
 * line already there goes in the same step, as `edge.connect` replaces one.
 */
const connectText = defineCommand({
  id: 'edge.connectText',
  title: '连线',
  effect: 'edit',
  about: { at: 'canvas', risks: [], note: '把提示词片段连到图片' },
  args: z.strictObject({ from: z.string(), to: z.string(), mode: z.enum(TEXT_MODES), replace: z.string().optional() }),
  run(tx, { from, to, mode, replace }) {
    tx.node(from)
    if (from === to) throw new CommandError('a node cannot connect to itself')
    if (replace !== undefined) removeAt(tx, replace, { node: to, port: PROMPT })
    if (Object.values(tx.document.edges).some((e) => e.from.node === from && e.to.node === to && e.to.port === PROMPT))
      throw new CommandError('this text already feeds this picture')
    joinBy(tx, to, mode)
    const id = tx.newId()
    tx.add('edges', { id, from: { node: from, port: TEXT_OUT }, to: { node: to, port: PROMPT } })
    return { id }
  },
})

/** The port a layout input arrives at. */
const LAYOUT: Role = 'control'

/** Has picture `id` take its layout input for what `from` says it is (`Recipe.control`); with none, for a map. */
function layoutIs(tx: Transaction, id: string, from: Recipe['control']['from']): void {
  const node = tx.node(id)
  const recipe = readImage(node)?.recipe
  if (!recipe) throw new CommandError('only a picture made from a recipe takes a layout')
  const { from: _was, ...control } = recipe.control
  tx.put('nodes', { ...node, params: { ...node.params, recipe: { ...recipe, control: from ? { ...control, from } : control } } })
}

/**
 * Connects picture `from` to picture `to` as its layout, taken for a picture whose depth is read first, as one step: the
 * line and what it is taken for, which the picture's recipe keeps, come and go together. With `replace`, the line already
 * there goes in the same step, and the new one is taken for what that one was.
 */
const connectLayout = defineCommand({
  id: 'edge.connectLayout',
  title: '连线',
  effect: 'edit',
  about: { at: 'canvas', risks: [], note: '把图片连成另一张图片的构图' },
  args: z.strictObject({ from: z.string(), to: z.string(), replace: z.string().optional() }),
  run(tx, { from, to, replace }) {
    tx.node(from)
    if (from === to) throw new CommandError('a node cannot connect to itself')
    if (replace === undefined) layoutIs(tx, to, 'picture')
    else removeAt(tx, replace, { node: to, port: LAYOUT })
    if (Object.values(tx.document.edges).some((e) => e.from.node === from && e.to.node === to && e.to.port === LAYOUT))
      throw new CommandError('this picture is its layout already')
    const id = tx.newId()
    tx.add('edges', { id, from: { node: from, port: OUT }, to: { node: to, port: LAYOUT } })
    return { id }
  },
})

/**
 * Adds copied pictures and the connections among them, as one step: undo takes the whole paste back. Each pasted
 * picture has a `key` that the connections use to name it, since its id is only made here. A connection may also come
 * from or go to a node already there, by its id, so pictures made beside another can take its inputs in the same step,
 * and a text made for a picture can feed its prompt, joining it by the connection's `mode`. A pasted picture's recipe
 * says what its layout is; one that becomes the layout of a picture already there is taken for what a line drawn there
 * is (`edge.connectLayout`). With `replace`, the line already arriving where a connection goes leaves in the same step,
 * as `edge.connect` replaces one; without, one is refused at a port of a picture already there that takes one line and
 * has it, as what is asked for did not know of that. A picture of a shot comes to it now, whatever it was copied from,
 * and a video in `use` is what its shot shows from now on (`takeOver`). One sent with an id names its nodes by that, so
 * that sent again to a kernel started since, whose bus remembers no answer, it finds them there and adds none.
 */
const paste = defineCommand({
  id: 'canvas.paste',
  title: '粘贴',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({
    nodes: z.array(z.strictObject({ key: z.string(), type: z.string().min(1), position, params: z.record(z.string(), z.json()) })).min(1),
    edges: z.array(
      z.strictObject({
        from: z.string(),
        to: z.string(),
        port: z.string().min(1),
        fromPort: z.string().min(1),
        replace: z.string().optional(),
        mode: z.enum(TEXT_MODES).optional(),
        control: recipeSchema.shape.control.omit({ from: true }).strict().optional(),
      }),
    ),
    use: z.array(z.string()).optional(),
  }),
  // A variant of a shot's picture that nothing feeds comes this way for its time alone.
  label: ({ nodes, edges }) => (nodes.length === 1 && !edges.length && nodes[0]?.params['shotId'] !== undefined ? '添加卡片' : '粘贴'),
  run(tx, { nodes, edges, use = [] }, { named: name }) {
    const asked = name?.()
    const named = asked === undefined ? [] : nodes.map((_, i) => `${asked}-${i}`)
    if (named.some((id) => tx.document.nodes[id])) return { ids: named }
    const ids = new Map<string, string>()
    let since = latestSince(tx.document.nodes)
    for (const [i, { key, type, position, params }] of nodes.entries()) {
      const id = named[i] ?? tx.newId()
      ids.set(key, id)
      const ofShot = params['shotId'] !== undefined
      if (ofShot) since = Math.max(since + 1, Date.now())
      tx.add('nodes', { id, type, position, params: ofShot ? { ...params, shotSince: since } : params })
      // One of a shot whose prompt is just what the shot says follows it, as after an edit.
      if (ofShot && readImage(tx.node(id))?.recipe) mergeRecipe(tx, id, {})
    }
    for (const edge of edges) {
      const from = ids.get(edge.from) ?? tx.node(edge.from).id
      const to = ids.get(edge.to) ?? tx.node(edge.to).id
      if (edge.replace !== undefined) removeAt(tx, edge.replace, { node: to, port: edge.port })
      else if (!ids.has(edge.to) && replacedLine(tx.document, to, edge.port as Socket))
        throw new CommandError('this input has a line already')
      if (edge.mode !== undefined && edge.port !== PROMPT) throw new CommandError('only a line into a prompt port joins a prompt')
      if (edge.mode !== undefined) joinBy(tx, to, edge.mode)
      if (edge.control) {
        // Pasting a drawn map and replacing its settings are one undo step. A pasted target already has its own recipe.
        if (
          edge.port !== LAYOUT ||
          edge.fromPort !== OUT ||
          !ids.has(edge.from) ||
          ids.has(edge.to) ||
          !readImage(tx.node(from))?.results.length
        )
          throw new CommandError('a drawn control map must feed an existing picture')
        mergeRecipe(tx, to, { control: edge.control })
      } else if (edge.port === LAYOUT && edge.replace === undefined && !ids.has(edge.to)) layoutIs(tx, to, 'picture')
      tx.add('edges', { id: tx.newId(), from: { node: from, port: edge.fromPort }, to: { node: to, port: edge.port } })
    }
    for (const key of use) takeOver(tx, ids.get(key) ?? key)
    return { ids: [...ids.values()] }
  },
})

/** Only a stored manga result can supply the layout. No arbitrary nodes, recipe data or replacements in this import. */
export const importManga = (hasAsset?: (asset: string) => boolean) =>
  defineCommand({
    id: 'shot.importManga',
    title: '漫画追加到分镜',
    effect: 'edit',
    about: { at: 'film', risks: [], note: '按阅读顺序追加镜头、对白和漫画原图裁片，不替换已有分镜' },
    args: z.strictObject({
      episode: z.string().min(1),
      source: z.string().min(1),
      result: z.int().nonnegative(),
      preview: z.string().regex(PICTURE_ID),
      frames: z
        .array(
          z.strictObject({
            page: z.int().min(0).max(11),
            shot: storySchema.shape.shots.element.extend({ id: z.string().min(1).max(256), imageIds: z.array(z.string()).length(0) }),
            asset: z.string().regex(PICTURE_ID),
            width: z.int().positive(),
            height: z.int().positive(),
          }),
        )
        .min(1)
        .max(12 * 129),
    }),
    run(tx, { episode, source, result, preview, frames }, sender) {
      const doc = tx.document
      const card = tx.node(source)
      const made = readImage(card)?.results[result]
      const studio = made?.made?.recipe.creation?.studio
      const pages = made?.studioData?.pages
      if (
        !pages ||
        made?.asset !== preview ||
        studio?.spec.kind !== 'manga' ||
        pages.length !== studio.media.length - studio.spec.names.length ||
        studioProblem(studio, { kind: 'manga' }, 'image')
      )
        throw new CommandError('漫画结果已更改，请重新打开工具箱')
      const { film } = readFilm(doc.nodes)
      const current = film.episodes.find((item) => item.id === episode)
      if (!current) throw new CommandError('找不到这一集')
      const occupied = new Set(shotPlaces(doc.nodes).keys())
      for (const { params } of Object.values(doc.nodes)) if (typeof params.shotId === 'string') occupied.add(params.shotId)
      for (const { shot } of frames) {
        if (occupied.has(shot.id)) throw new CommandError('镜头 ID 重复')
        occupied.add(shot.id)
      }
      const annotated = new Set([preview, ...(made.extras ?? []).map(({ asset }) => asset)])
      const assets = new Set([preview])
      let at = 0
      for (const [page, { panels, dialogue }] of pages.entries()) {
        const original = studio.media[page]!
        assets.add(original.asset)
        const take = ({ width, height }: { width: number; height: number }) => {
          const frame = frames[at++]
          const whole = width === original.width && height === original.height
          if (
            !frame ||
            frame.page !== page ||
            width !== frame.width ||
            height !== frame.height ||
            (whole
              ? frame.asset !== original.asset
              : !frame.asset.endsWith('.png') || annotated.has(frame.asset) || frame.asset === original.asset)
          )
            throw new CommandError('原图和分格不符，请重新打开工具箱')
          assets.add(frame.asset)
        }
        for (const box of panels) take(panelPixels(box, original))
        // A review may move dialogue to or from a panel, leaving one extra whole page for unassigned lines.
        if (!panels.length || (dialogue.length && frames[at]?.page === page)) take(original)
      }
      if (at !== frames.length || !hasAsset || ![...assets].every(hasAsset)) throw new CommandError('缺少漫画原图或裁片，请检查项目素材')
      const story = { ...current.story, shots: [...current.story.shots, ...frames.map(({ shot }) => shot)] }
      storeFilm(tx, filmChange(doc, film, replaceEpisode(film, { ...current, story }), NOTHING_OFFERED, Date.now()))
      const places = shotPlaces(tx.document.nodes)
      const sizes = frames.map(({ shot, width, height }) => ({
        w: NODE_SIZE,
        h: (NODE_SIZE * height) / width + places.get(shot.id)!.settings.length * CAST_ROW,
      }))
      const positions = placeAround(sizes, card.position, cardRects(doc))
      const nodes = frames.map(({ shot, asset, width, height }, i) => ({
        key: shot.id,
        type: IMAGE,
        position: positions[i]!,
        params: { name: shot.action, shotId: shot.id, size: NODE_SIZE, recipe: null, current: 0, results: [{ asset, width, height }] },
      }))
      return paste.run(tx, { nodes, edges: [] }, sender)
    },
  })

/** A card a shot gets: one to be made with `recipe`, or a copy of the picture or video that card `picture` shows. */
const shotCard = z.union([
  z.strictObject({
    shot: z.string(),
    recipe: recipeSchema,
    /** The picture a video starts from. */
    first: z.string().optional(),
    /** Only while the shot has no card: once it has one, as someone else may have added it just now, that one is meant. */
    missing: z.literal(true).optional(),
  }),
  z.strictObject({ shot: z.string(), picture: z.string() }),
])

/** The card of a shot that shows what card `id` does now: a copy, as the picture may stand for something else as well. */
function pictureCopy(doc: ProjectDocument, id: string) {
  const p = readImage(doc.nodes[id])
  const shown = p && shownResult(p)
  if (!shown || kindOf(shown) === 'audio') throw new CommandError('这张卡片没有可用的画面')
  const made = p.results[p.current]
  // What its edit steps made of it no recipe makes again.
  if (made !== shown || !p.recipe) return { recipe: null, result: mediaAssetSchema.parse(shown), edges: [] }
  const recipe = { ...p.recipe, prompt: runRecipe(doc, id, p.recipe, []).prompt }
  return { recipe, result: made, edges: inputEdges(doc, id).map(({ edge, role }) => ({ from: edge.from.node, role })) }
}

/**
 * A storyboard edit, including the cards its shots get, is one transaction. An explicit removal list lets the gate weigh
 * other people's pictures even when a join moves their cards onto a shot that a later operation deletes. No other card may
 * go. The cards go into the storyboard's frame (`boardPlaces`), whoever adds them: `ids` are those of the shots asked for,
 * in that order, also of one that was there already. One sent with an id names the cards by it, as `canvas.paste` does.
 */
export const editShots = defineCommand({
  id: 'shot.edit',
  title: '编辑分镜',
  // What it is called where it only adds cards.
  label: ({ steps, cards }) =>
    steps.length || !cards.length ? '编辑分镜' : cards.every((card) => 'picture' in card) ? '选择画面' : '生成画面',
  effect: 'destructive',
  about: { at: 'film', risks: [], note: '按顺序编辑同一集的镜头，可同时添加画布卡片；删除镜头时需列出随之移除的卡片' },
  args: z.strictObject({
    episode: z.string(),
    steps: z.array(shotEdit),
    ...removedCards.shape,
    cards: z.array(shotCard),
  }),
  run(tx, { episode, steps, removing, cards }, sender) {
    const before = tx.document
    editBoard(tx, episode, steps, sender)
    if (steps.some((step) => 'delete' in step || 'replace' in step)) {
      const allowed = new Set(removing)
      for (const { id, params } of Object.values(before.nodes))
        if (!tx.document.nodes[id] && params['shotId'] !== undefined && !allowed.has(id))
          throw new CommandError('要删除的卡片已变，请重新查看分镜')
    }
    if (!cards.length) return { ids: [] }
    const doc = tx.document
    const board = readFilm(doc.nodes).film.episodes.find((item) => item.id === episode)
    const there = cards.map((card) => ('missing' in card && card.missing ? cardToMake(doc, card.shot, card.recipe.output) : undefined))
    const added = cards.flatMap((card, i) => {
      if (there[i] !== undefined) return []
      const at = board?.story.shots.findIndex(({ id }) => id === card.shot) ?? -1
      const row = board?.story.shots[at]
      if (!row) throw new CommandError('找不到这个镜头')
      const key = `shot-${i}`
      if ('picture' in card) {
        const { recipe, result, edges } = pictureCopy(doc, card.picture)
        return {
          key,
          shape: result,
          params: { name: nameFromPrompt(''), shotId: row.id, recipe, results: [result], current: 0, size: NODE_SIZE },
          edges: edges.map(({ from, role }) => ({ from, to: key, port: role, fromPort: OUT })),
          use: true,
          shot: row.id,
        }
      }
      const { recipe, first } = card
      if (recipe.output === 'audio' || (first && recipe.output !== 'video')) throw new CommandError('请为镜头选择图片或视频')
      if (!first && row.imageIds.some((id) => !doc.nodes[id]))
        throw new CommandError(`镜头 ${shotDisplayNumber(row, at)} 的参考图已失效，请重新选择`)
      const { params, edges } = shotPicture(doc, row, recipe, key, first)
      const use =
        !!first && readImage(doc.nodes[first])?.shotId === row.id && takesOver(doc, recipe.output, [{ from: first, role: 'first' }])
      return { key, shape: recipe, params, edges, use, shot: row.id }
    })
    if (!added.length) return { ids: there as string[] }
    const placed: BoardCard[] = added.map(({ shot, shape }) => ({ shot, shape }))
    const { positions, frames } = boardPlaces(doc, board!, placed)
    const args = paste.args.safeParse({
      nodes: added.map(({ key, params }, i) => ({ key, type: IMAGE, position: positions[i]!, params })),
      edges: added.flatMap(({ edges }) => edges),
      use: added.flatMap(({ key, use }) => (use ? [key] : [])),
    })
    if (!args.success) throw new CommandError('无法添加镜头，请检查生成参数')
    const { ids } = paste.run(tx, args.data, sender)
    // Asked again of a kernel started since, it adds none, and its frame is there with them.
    if (ids.some((id) => doc.nodes[id])) return { ids }
    for (const { id, box } of frames) {
      const { x, y, w, h } = box
      // In a collapsed one they would be out of sight.
      if (id !== undefined) tx.put('nodes', { ...tx.node(id), params: { ...tx.node(id).params, w, h, collapsed: false } })
      else {
        const name = board!.story.title.trim() || board!.name
        tx.add('nodes', { id: tx.newId(), type: FRAME, position: { x, y }, params: { name, w, h, collapsed: false } })
      }
    }
    const made = ids[Symbol.iterator]()
    return { ids: there.map((id) => id ?? made.next().value!) }
  },
})

/**
 * Moves the end of a line to another picture or role, as one step, so undo puts it back rather than taking it away.
 * With `replace`, the line already there goes in the same step, as `edge.connect` replaces one. A text's line moved to
 * another picture joins it the way it joined the first: by the mode that one stores, or by none, as a line drawn before
 * lines chose. A layout's is taken there for what it was taken for before, and a line that becomes a layout for what a
 * new one is (`edge.connectLayout`).
 */
const rewire = defineCommand({
  id: 'edge.rewire',
  title: '改接连线',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({
    id: z.string(),
    to: z.strictObject({ node: z.string(), port: z.string().min(1) }),
    replace: z.string().optional(),
  }),
  run(tx, { id, to, replace }) {
    const edge = tx.edge(id)
    tx.node(to.node)
    if (edge.from.node === to.node) throw new CommandError('a node cannot connect to itself')
    if (replace === id) throw new CommandError('a line cannot replace itself')
    if (replace !== undefined) removeAt(tx, replace, to)
    if (edge.to.port === PROMPT && to.port === PROMPT && edge.to.node !== to.node)
      joinBy(tx, to.node, storedTextMode(tx.node(edge.to.node)))
    if (to.port === LAYOUT && replace === undefined)
      layoutIs(tx, to.node, edge.to.port === LAYOUT ? readImage(tx.node(edge.to.node))?.recipe?.control.from : 'picture')
    tx.put('edges', { ...edge, to })
  },
})

/**
 * Moves pictures and grows frames to hold them, as one step: a tidy a frame was too small for (shared/tidy.ts
 * `tidyGrowing`), which one undo takes back with the frames' sizes. A frame keeps its top-left.
 */
const arrange = defineCommand({
  id: 'canvas.arrange',
  title: '整理',
  effect: 'edit',
  about: { at: 'canvas', risks: [], note: '按来源和画框排开所选卡片' },
  args: z.strictObject({
    moves: z.array(z.strictObject({ id: z.string(), position })),
    frames: z.array(z.strictObject({ id: z.string(), w: z.number().positive(), h: z.number().positive() })).min(1),
  }),
  run(tx, { moves, frames }) {
    for (const { id, position } of moves) tx.put('nodes', { ...tx.node(id), position })
    for (const { id, w, h } of frames) {
      const node = tx.node(id)
      if (!readFrame(node)) throw new CommandError(`node ${id} is not a frame`)
      tx.put('nodes', { ...node, params: { ...node.params, w, h } })
    }
  },
})

/** What an edit of a film changed, as its undo step's name: 编辑剧本, 编辑分镜, 编辑剪辑, 编辑设定. */
function filmLabel({ put, remove, joined }: FilmEdit, before: ProjectDocument): string {
  if (joined?.length) return '合并镜头'
  const ids = [...put.map((record) => record.id), ...remove]
  const type = FILM_TYPES.find((type) => ids.some((id) => filmPlace(id)?.type === type))!
  if (type !== 'story') return `编辑${filmTypeNames[type]}`
  const words = put.some(
    ({ id, params }) =>
      filmPlace(id)?.type === type && ['title', 'script'].some((key) => params[key] !== (before.nodes[id]?.params[key] ?? '')),
  )
  return words ? '编辑剧本' : '编辑分镜'
}

const filmRecord = z.string().refine((id) => filmPlace(id) !== null, 'not the id of a film record')

/** Stores and removes the records of a film an edit changed (`shared/film.ts` `filmEdit`), as one step. */
const saveFilm = defineCommand({
  id: 'film.save',
  title: '编辑影片',
  label: filmLabel,
  effect: 'edit',
  about: { at: 'film', risks: [], note: '剧本、分镜、设定和剪辑的每一处修改，包括其中的删除，都是一步可撤销的操作' },
  args: z.strictObject({
    put: z.array(z.strictObject({ id: filmRecord, params: z.record(z.string(), z.json()) })),
    remove: z.array(filmRecord),
    joined: z.array(z.strictObject({ shot: z.string(), to: z.string() })).optional(),
  }),
  run: storeFilm,
})

/** The app's commands, which name changes of steps in the undo history by what `kindOf` says of their kinds. */
export const appCommands = (kindOf: StepKindOf, hasAsset?: (asset: string) => boolean) => [
  saveFilm,
  setRecipe,
  setRecipes,
  setCast,
  takeSettingOff,
  updateSetting,
  setSteps(kindOf),
  putStep(kindOf),
  chooseVariant,
  setCurrent,
  replacePicture,
  removeResults,
  paste,
  importManga(hasAsset),
  editShots,
  connectText,
  connectLayout,
  rewire,
  like,
  arrange,
  ...shotCommands,
]
