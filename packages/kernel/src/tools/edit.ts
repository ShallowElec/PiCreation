/**
 * The tools agents change the canvas with: add pictures, change their recipes, lines and edit steps, arrange, like and
 * delete them, and show them on a page. Each writes through the session's bus as the caller, in its turn, so the bus
 * checks it as it checks the person's writes and a turn undoes as one step; and each write is checked against what the
 * caller last read of what it relies on, so it never writes over an edit it has not seen.
 */
import { randomInt } from 'node:crypto'
import { equal, type Change, type EdgeRecord, type NodeRecord, type Outcome, type ProjectDocument } from '@picreation/core'
import { assetFields, settingsSchema, stepKind } from '@picreation/plugin-api'
import { IN_ENGLISH } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import { OWNER, requireScope } from '../auth'
import { chooseModel, computeRefusal, matchesCompute, selectedOffering } from '../computeTarget'
import type { EditSteps } from '../editSteps'
import { nameIn } from '../plain'
import type { PreparedDownloads } from '../routes/delivery'
import type { BackendInfo, Contribution } from '../shared/api'
import { studioNativeSize, studioSummary, studioTitle, type StudioMedia } from '../shared/studio'
import { FRAME, frameBox, readFrame, type Box } from '../shared/frame'
import {
  canMake,
  canMakeFromText,
  cardRects,
  connectBlocker,
  currentResult,
  fitChange,
  IMAGE,
  initialSampling,
  inputEdges,
  nameFromPrompt,
  nodeRect,
  offersFor,
  OUT,
  PROMPT,
  promptOf,
  promptSource,
  readImage,
  recipeSchema,
  replacedLine,
  roles,
  sameShot,
  samplingControls,
  shotPrompt,
  sockets,
  storedTextMode,
  takes,
  titleAt,
  videoOf,
  withLayout,
  type ImageParams,
  type Offering,
  type Recipe,
  type Role,
  roleName,
  type Socket,
} from '../shared/image'
import { aligned, besides, bounds, distributed, intersects, NODE_SIZE, placeAround, type Alignment } from '../shared/layout'
import { mediaKinds } from '../shared/media'
import { fieldPatch, fieldsProblemInEnglish, type FieldValue } from '../shared/modelFields'
import { KernelError } from '../shared/rpc'
import { cardSettings, withoutSetting } from '../shared/shotPlaces'
import { shotRecipe } from '../shared/shotRecipe'
import { takesOver } from '../shared/shots'
import { stepsOf, type Step } from '../shared/steps'
import {
  NEW_TEXT_MODE,
  nextTextName,
  readText,
  repeats,
  replacesOwn,
  TEXT,
  TEXT_MODES,
  TEXT_ROOM,
  textBox,
  TEXT_OUT,
  type TextMode,
  type TextParams,
} from '../shared/text'
import { frameAroundCards, tidyMoves } from '../shared/tidy'
import { othersPictures } from '../othersPictures'
import type { Views } from '../views'
import { billing, locationTitle, takesFrom, type Act } from './acts'
import { asked, type Words } from './asked'
import { creationFields, creationNote, motionCard, splitCreation, withCreation } from './creation'
import { alreadyDrawn, controlDraft, drawingStillCurrent, drawInput, renderControl } from './drawControl'
import { handle } from './handles'
import { exportLayers, layerCards, layerImage, layersInput } from './layers'
import { studioDraft, studioFacts, studioInput, studioSelection, studioTargets } from './studio'
import { exportStudio } from './studioDownload'
import { extraOf, requireFile } from './studioMedia'
import { sendView } from './pageActions'
import { boxText, excerpt, nodeHandle, promptJoin, shotNames } from './read'
import { overwrites, type Overwrites } from './fresh'
import { MAX_IMAGES, type ToolContext, type ToolDef, type ToolResult } from './registry'
import { MAX_TEXT } from './dispatcher'

type Catalog = Offering & Partial<Pick<BackendInfo, 'runsOn'>>

export interface EditToolsOptions {
  views: Pick<Views, 'of' | 'active' | 'command'>
  prepared: Pick<PreparedDownloads, 'add'>
  mediaInfo(session: ToolContext['session'], asset: string): Promise<StudioMedia>
  /** What the backends offer `account`: a recipe is fitted to it and a line is checked against it, as on their page. */
  catalog(account: string): Catalog
  /** The recipe a new picture with `prompt` starts from: `account`'s defaults where the backend offers them. */
  newRecipe(prompt: string, account: string): Recipe
  /** The plugin of `backend`, under whose id a recipe keeps the values of its models' own fields; undefined when unknown. */
  pluginOf(backend: string): string | undefined
  /**
   * The source of model `model` from `account`'s copy of its file, put into the open project, which a recipe set to it
   * carries, as a page's change does (`withKeptSources`); undefined when they keep none.
   */
  keptSource(model: string, account: string): Promise<Recipe['source']>
  /** Runs `model` on `backend` from now on for `account`, as their 运行于 control does. */
  runOn(model: string, backend: string, account: string): Promise<void>
  /** The name of `backend` when it runs on a machine billed by the time; undefined for any other. */
  billed(backend: string): string | undefined
  /** Makes ids for edit steps. */
  newId(): string
  /** The edit steps of the plugins turned on. */
  steps(): Contribution<'editSteps'>[]
  currentSettings: EditSteps['currentSettings']
}

const MEDIA_WORDS = { image: '图片', video: '视频', audio: '音频' }

/** The names of the models and backends of `offering`, by their ids. */
const offeringWords = (offering: Offering, places?: ReadonlyMap<string, string>): Words => {
  const names = new Map<string, string>()
  for (const { id, name, backend } of offering.models) {
    if (!names.has(id) || places?.get(id) === backend) names.set(id, name)
  }
  if ('backends' in offering) for (const { id, name } of offering.backends) if (name) names.set(id, name)
  return (text) => names.get(text)
}

/** The names of the `kinds` of edit steps and of their settings, by their ids. */
export function stepWords(kinds: readonly Contribution<'editSteps'>[]): Words {
  const names = new Map(
    kinds.flatMap((kind) => [
      ...Object.entries(kind.data.settings).flatMap(([key, field]) => ('title' in field ? [[key, field.title] as const] : [])),
      ...[kind.id, kindOf(kind)].map((id) => [id, kind.data.name] as const),
    ]),
  )
  return (text) => names.get(text)
}

const picture = handle('p')
const pictures = z.array(picture).min(1)
const text = handle('x')
const pictureOrFrame = z.union([picture, handle('f')])

const STALE =
  'Not changed: what this changes was changed since you last looked at it, by the person or by a run storing its pictures. Look at it again (canvas_view or inspect_item), then change what is there now.'

/** Why a bus write did not happen, for the model: what to do about it. */
function refusal(outcome: Extract<Outcome, { ok: false }>): KernelError {
  switch (outcome.code) {
    case 'stale':
      return new KernelError('conflict', STALE)
    case 'invalid_args':
      return new KernelError('invalid', `Not changed: ${outcome.message}`)
    case 'denied':
      return new KernelError('forbidden', `Not changed: ${outcome.message}`)
    case 'failed':
      return new KernelError('refused', `Not changed: ${outcome.message}`)
    // The tools send only commands there are, without an id, and never undo or redo.
    case 'unknown_command':
    case 'forgotten':
    case 'nothing_to_undo':
    case 'nothing_to_redo':
    case 'other_step':
    case 'conflict':
      throw new Error(`${outcome.code}: ${outcome.message}`)
  }
}

/** The person a call acts for, whose 运行于 choices it reads and keeps: the owner's when it names no one. */
const personOf = (ctx: ToolContext): string => ctx.account ?? OWNER

/** The handle a record goes by, as the read tools give it (`nodeHandle`); an answer names any other as a picture. */
export function handleOf(ctx: ToolContext, id: string): string {
  return nodeHandle(ctx.session.bus.document, id, ctx.handles) ?? ctx.handles.of('p', id)
}

/**
 * What an answer says of line `edge`, which a new line took the place of, as a drop on the canvas replaces the line in a
 * socket that takes one: the model hears what it undid.
 */
function replacing(ctx: ToolContext, edge: EdgeRecord): string {
  return `replacing the ${edge.to.port} line from ${handleOf(ctx, edge.from.node)} into ${handleOf(ctx, edge.to.node)}`
}

/** `edges` without line `id`, the one a new line takes the place of, if any. */
function without(edges: ProjectDocument['edges'], id: string | undefined): ProjectDocument['edges'] {
  if (id === undefined) return edges
  const { [id]: _, ...rest } = edges
  return rest
}

/** The picture `id`, or an error naming its handle when it is none. */
export function pictureOf(ctx: ToolContext, id: string): ImageParams {
  const p = readImage(ctx.session.bus.document.nodes[id])
  if (!p) throw new KernelError('invalid', `${handleOf(ctx, id)} is not a picture.`)
  return p
}

/**
 * `recipe` with `patch`, fitted to what the backends offer; refused when the patch names a model none offers or one
 * that cannot make it.
 */
function fitted(recipe: Recipe, patch: Partial<Recipe>, catalog: Offering): Recipe {
  const { model } = patch
  if (model !== undefined && !catalog.models.some((m) => m.id === model))
    throw new KernelError('invalid', `There is no model ${model}. Call find_models for the models there are.`)
  const fit = fitChange(recipe, patch, catalog)
  // With no compatible offer, fitChange keeps the requested model rather than substituting one.
  if (model !== undefined && (fit.model !== model || (!fit.speech && !fit.creation?.studio && !canMake(catalog, model, fit.output))))
    throw new KernelError('invalid', `Model ${model} cannot make ${fit.output}. Call find_models for one that can.`)
  return fit
}

/** `recipe` with `patch`, fitted only when what it is fitted to changes, as the recipe bar does: new words keep every LoRA. */
function changedRecipe(recipe: Recipe, patch: Partial<Recipe>, catalog: Offering): Recipe {
  if ([patch.model, patch.output, patch.width, patch.height].some((v) => v !== undefined)) return fitted(recipe, patch, catalog)
  const next = { ...recipe, ...patch }
  if (patch.duration !== undefined || patch.fps !== undefined) {
    // Picking timing changes only the requested fields, even if some other settings are no longer offered.
    const fit = fitChange(recipe, patch, catalog)
    if (fit.model === recipe.model) {
      if (patch.duration !== undefined) next.duration = fit.duration
      if (patch.fps !== undefined) next.fps = fit.fps
    }
  }
  return next
}

/** The fields of `fields` that were given; a seed of null is one, for a new seed every run. */
const given = <T extends object>(fields: T): Partial<T> =>
  Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<T>

/** Node `id` as it is given `params`. */
function paramsSet(ctx: ToolContext, id: string, params: Record<string, unknown>): Change {
  const before = ctx.session.bus.document.nodes[id]
  if (!before) throw new KernelError('not-found', `${id} is not on the canvas.`)
  return { table: 'nodes', id, before, after: { ...before, params: { ...before.params, ...params } } }
}

const samplingKeys = ['steps', 'cfg', 'sampler', 'scheduler'] as const
const samplingFor = (offering: Offering, id: string) => {
  const model = offering.models.find((m) => m.id === id)
  return model && samplingControls(model, offersFor(offering, id))
}

const describe = (r: Recipe, offering: Offering) => {
  const sampling = samplingFor(offering, r.model)
  const length = r.output !== 'image' && sampling && takes(offering, r).duration
  return [
    r.model,
    r.output === 'audio' ? 'audio' : `${r.width}×${r.height}`,
    ...(length ? [`${r.duration} s`] : []),
    ...(r.output === 'video' && (length || offering.models.find((m) => m.id === r.model)?.limits?.fps?.length) ? [`${r.fps} fps`] : []),
    `${r.count} per run`,
    ...samplingKeys.flatMap((key) => (sampling?.[key] ? [`${key} ${excerpt(String(r[key]))}`] : [])),
  ].join(', ')
}

/** Where the models of the pictures run from now on, kept for each model as the person's 运行于 is. */
const runsOnField = asked(
  '运行于',
  z
    .string()
    .min(1)
    .optional()
    .describe(
      'Backend id from find_models. Omit if already selected. A new choice is saved for this model, including for the person. No separate runOn action is needed.',
    ),
  { named: true },
)

/** As in the page's catalog, look up a model on its chosen backend first, before the choice is saved. */
function onBackend(catalog: Offering, backend: string | undefined): Offering {
  if (!backend) return catalog
  const selected = { ...catalog }
  selected.models = catalog.models.toSorted((a, b) => Number(b.backend === backend) - Number(a.backend === backend))
  return selected
}

function checkSelection(catalog: Offering, recipe: Recipe, backend: string | undefined, patch: Partial<Recipe>, textOnly: boolean): void {
  const { model } = recipe
  if (backend && !catalog.models.some((m) => m.id === model && m.backend === backend))
    throw new KernelError('invalid', `Backend ${backend} does not offer ${model}. Call find_models for where it runs.`)
  if (textOnly && recipe.output === 'image' && 'backends' in catalog) {
    const offer = catalog.models.find((m) => m.id === model)
    if (offer && !canMakeFromText(offer, recipe.output))
      throw new KernelError('invalid', `Model ${model} cannot make an image from words alone. Call find_models for text-to-image.`)
  }
  if (patch.duration !== undefined && !takes(catalog, recipe).duration)
    throw new KernelError('invalid', `Model ${model} does not take a duration. Omit duration or choose another model with find_models.`)
  if (!samplingKeys.some((key) => patch[key] !== undefined)) return
  const controls = samplingFor(catalog, model)
  for (const key of samplingKeys) {
    const value = patch[key]
    if (value === undefined) continue
    const allowed = controls?.[key]
    if (!allowed) throw new KernelError('invalid', `Model ${model} does not take ${key} here. Check find_models.`)
    const fits = Array.isArray(allowed)
      ? typeof value === 'string' && allowed.includes(value)
      : typeof value === 'number' && value >= allowed.min && value <= allowed.max
    if (!fits) throw new KernelError('invalid', `Invalid ${key} for ${model} here. See find_models for supported values.`)
  }
}

/** The fields of a recipe a tool may set as they are; the description has its own patch. */
const recipeFields = {
  negative: asked(
    '反向提示词',
    z.string().optional().describe('Unwanted content only. Avoid naming required subjects here, even as unwanted duplicates.'),
  ),
  model: asked('模型', z.string().optional().describe('A model id from find_models.'), { named: true }),
  output: asked('类型', z.enum(mediaKinds).optional().describe('What a run makes.'), { words: MEDIA_WORDS }),
  width: asked('宽度', z.int().optional()),
  height: asked('高度', z.int().optional()),
  duration: asked(
    '时长（秒）',
    recipeSchema.shape.duration
      .unwrap()
      .optional()
      .describe('Video or audio length in seconds. Fitted to the nearest duration unless forCut; overrides the storyboard shot’s default.'),
  ),
  fps: asked('帧率', recipeSchema.shape.fps.unwrap().optional().describe('Video frames per second. See find_models.')),
  count: asked('数量', z.int().optional().describe('Pictures per run, 1–4.')),
  steps: asked('步数', recipeSchema.shape.steps.optional().describe('Sampling steps within the range in find_models.')),
  cfg: asked('CFG', recipeSchema.shape.cfg.optional().describe('Guidance scale, if listed in find_models.')),
  sampler: asked('采样器', z.string().min(1).optional().describe('Sampler name from find_models.')),
  scheduler: asked('调度器', z.string().min(1).optional().describe('Scheduler name from find_models.')),
  seed: asked('种子', z.int().nullable().optional().describe('null draws a new seed for every run.'), { words: { null: '每次随机' } }),
}

const ROLES =
  'reference: a picture to take style or content from; init: the picture to redraw; control: a layout picture or depth map (use draw_control to make or reuse a pose, scribble or line drawing); first, last: the frames a video starts and ends on.'
const lineRoles = asked('用作', z.enum(roles).describe(ROLES), { words: roleName })
const layoutField = asked(
  '输入图片',
  z
    .enum(['picture', 'map'])
    .optional()
    .describe(
      "What a control line's picture is: a picture, such as a photo, whose depth is read first (a new line's way), or the depth map already.",
    ),
  { words: { picture: '普通图片', map: '深度图' } },
)
/** Why a line of another role is refused with a `layout`. */
const NO_LAYOUT = 'only control lines have a layout.'

const createInput = z.strictObject({
  forCut: asked(
    '独立剪辑候选',
    z
      .boolean()
      .optional()
      .describe(
        'Create independent cut candidates without changing the storyboard or a following clip. Choose a model from find_models or reuse a recipe with variantOf. Apply with edit_timeline after reviewing the run.',
      ),
  ),
  alternatives: asked(
    '其他候选提示词',
    z
      .array(z.string().trim().min(1))
      .min(1)
      .max(MAX_IMAGES - 1)
      .optional()
      .describe(
        'Auto: for one fresh text-to-image brief, give additional full prompts exploring distinct compositions. Choose how many from experience, prices and budget. Each creates one more card with its own seed. Omit for a fixed seed or single attempt.',
      ),
  ),
  pictures: z
    .array(
      z.strictObject({
        prompt: asked(
          '提示词',
          z
            .string()
            .min(1)
            .optional()
            .describe(
              "What the picture shows. Left out, a variant keeps its original's, and a video that starts on a storyboard shot's picture follows the shot's words.",
            ),
        ),
        name: asked(
          '名称',
          z
            .string()
            .optional()
            .describe(
              'Left out, a variant is named after its original and a video after the picture it starts on, all else after the prompt.',
            ),
        ),
        variantOf: asked(
          '变体，来自',
          picture
            .optional()
            .describe(
              'Makes it another version of this picture, for the same storyboard shot. The prompt, recipe fields and inputs left out are then those of this picture. A text that adds words to its prompt adds them to this one too: leave them out of prompt.',
            ),
        ),
        ...recipeFields,
        ...creationFields,
        runsOn: runsOnField,
        inputs: z
          .array(z.strictObject({ from: asked('输入', picture), role: lineRoles, layout: layoutField }))
          .optional()
          .describe(
            'Pictures that feed it, by line role. Of two in a role that takes one line (init, control, first, last), the later is kept. [] for none in a variant.',
          ),
      }),
    )
    .min(1),
  beside: asked(
    '放在旁边',
    pictures.optional().describe('Place the new pictures beside these; left out, in the middle of the page’s view.'),
  ),
})

const PROMPT_HELP = 'Choose exactly one prompt edit: {set}, {append} or {replace: {find, with}}. Use separate calls for successive edits.'

// Stripping extra fields from a union branch would silently discard the other edits.
const promptPatch = z.union(
  [
    z.strictObject({ set: asked('提示词', z.string()) }),
    z.strictObject({ append: asked('提示词末尾加上', z.string()) }),
    z.strictObject({
      replace: z.strictObject(
        { find: asked('提示词里的', z.string().min(1)), with: asked('换成', z.string()) },
        {
          error:
            'replace takes only find and with and changes every literal match. To change one occurrence, inspect_item and set the full prompt of the picture itself.',
        },
      ),
    }),
  ],
  { error: PROMPT_HELP },
)

const editInput = z.strictObject({
  // A preview starts from the original recipe; repeating an append when writing would go beyond that preview.
  items: asked(
    '',
    pictures
      .transform((ids) => {
        if (ids.length === 1) return ids
        const selected = new Set(ids)
        return selected.size === ids.length ? ids : [...selected]
      })
      .describe('Each picture is edited once per call, in the order first listed.'),
  ),
  prompt: promptPatch
    .optional()
    .describe(
      "Edit only the picture's own words, without the connected text: set them, append as given (including any separator), or replace every occurrence of a phrase. A picture follows its storyboard shot until this changes its words, and again when set to an empty string.",
    ),
  ...recipeFields,
  ...creationFields,
  runsOn: runsOnField,
  strength: asked('重绘幅度', z.number().optional().describe('How far a redraw may move from its init picture, 0–1.')),
  fields: z
    .record(z.string(), z.json())
    .optional()
    .describe("Values for the fields of the picture's model's own, by id, as inspect_item lists them; a field left out keeps its value."),
  settings: asked(
    '带上的设定',
    z
      .union([z.literal('shot'), z.strictObject({ takeOff: asked('去掉的设定', z.array(z.string().min(1)).min(1)) })])
      .optional()
      .describe(
        'The people, places and the like that go along by the storyboard, as inspect_item lists them: takeOff leaves those of these names out of this picture alone, and "shot" follows its shot again.',
      ),
    { words: { shot: '跟随镜头' } },
  ),
})

type CastArgs = Pick<ImageParams, 'cast' | 'castOut'>

const LINK_HELP = 'Give from, to and role to connect or change a line. To remove it, give only from, to and disconnect:true.'

// Dropping an unexpected disconnect flag would turn removal into a connection, possibly replacing another line.
const connectInput = z.strictObject({
  links: z
    .array(
      z.union(
        [
          z.strictObject({
            from: asked('从', z.union([picture, text])),
            to: asked('连到', picture),
            role: asked(
              '用作',
              z
                .enum(sockets)
                .describe(
                  `${ROLES} prompt: a text's words join the picture's own prompt; only a text feeds prompt, and a text feeds nothing else.`,
                ),
              { words: { ...roleName, prompt: '提示词' } },
            ),
            strength: asked('强度', z.number().optional().describe('For init (0–1, how far the redraw may move) and control (0–2) lines.')),
            layout: layoutField,
            join: asked(
              '和原提示词',
              z
                .enum(TEXT_MODES)
                .optional()
                .describe(
                  "For a prompt line: the text's words go after the picture's own prompt (a new line's way), before it, or replace it. Where the text says {prompt}, the picture's own prompt goes there, whichever the join.",
                ),
              { words: { after: '加在后面', before: '加在前面', replace: '替换' } },
            ),
          }),
          z.strictObject({
            from: asked('从', z.union([picture, text])),
            to: asked('连到', picture),
            disconnect: asked('断开', z.literal(true)),
          }),
        ],
        { error: LINK_HELP },
      ),
    )
    .min(1),
})

const TEXT_SCOPE =
  'Use {item, text} to change the words for every picture the item feeds. For selected pictures only, use {create, feeds} without item. Use connect to change links.'

// Ignoring misplaced feeds would apply a local edit to every picture sharing the text.
const textScopeError = {
  error: (issue: z.core.$ZodRawIssue) => (issue.code === 'unrecognized_keys' && issue.keys.includes('feeds') ? TEXT_SCOPE : undefined),
}

const newText = z.strictObject({
  create: asked('新的提示词片段', z.string().describe('The words of a new text.')),
  name: asked('名称', z.string().min(1).optional().describe('Left out, 提示词片段 and a number.')),
  feeds: asked(
    '连到',
    pictures
      .optional()
      .describe(
        'Replaces any previous prompt line on these pictures. The new line uses join "after"; each {prompt} in the text inserts the picture’s own words instead.',
      ),
  ),
})

const textUpdate = z.strictObject(
  {
    item: asked('提示词片段', text),
    text: asked('内容', z.string().optional().describe('Its new words, which join the prompt of every picture it feeds.')),
    name: asked('名称', z.string().min(1).optional()),
  },
  textScopeError,
)

const textsInput = z.strictObject({ texts: z.array(z.union([newText, textUpdate], { error: TEXT_SCOPE })).min(1) }, textScopeError)

const ALIGNMENTS = ['left', 'center', 'right', 'top', 'middle', 'bottom'] as const satisfies readonly Alignment[]

const arrangeInput = z.object({
  items: asked('', z.array(pictureOrFrame).min(1).describe('Pictures; a frame only to tidy or rename it.')),
  tidy: asked(
    '整理',
    z
      .literal(true)
      .optional()
      .describe(
        'Lays the items out again without overlaps, as tidying on the canvas does: pictures joined by lines left to right along them, the rest in rows in reading order. A frame among them moves with what is in it; one frame alone has what is in it tidied.',
      ),
  ),
  move: z
    .object({ x: asked('移到横向', z.number()), y: asked('移到纵向', z.number()) })
    .optional()
    .describe(
      'Moves the top-left of the combined picture bounds here, leaving the frame in place. For separate positions in one call, use do_actions with node.move and a moves array of {id, position: {x, y}}.',
    ),
  align: asked('对齐', z.enum(ALIGNMENTS).optional(), {
    words: { left: '左', center: '水平居中', right: '右', top: '上', middle: '垂直居中', bottom: '下' },
  }),
  distribute: asked('等距', z.enum(['horizontal', 'vertical']).optional().describe('Equal gaps between three or more items.'), {
    words: { horizontal: '水平', vertical: '垂直' },
  }),
  frame: asked(
    '放进新画框',
    z.string().min(1).optional().describe('Groups the pictures in a new named frame with padding around their titles, ports and controls.'),
  ),
  rename: asked('改名为', z.string().min(1).optional().describe('Renames the one item.')),
})

const settings = z
  .record(z.string(), z.json())
  .describe(
    "Settings by the fields of the step's kind, laid over what it has (a new step's defaults); inspect_item shows a step's settings. Color fields take #RRGGBB. A field that names a file, such as a painted mask, is the person's to set.",
  )

const stepsInput = z.object({
  item: asked('', picture),
  ops: z
    .array(
      z.union([
        z.object({
          add: asked(
            '添加步骤',
            z
              .string()
              .min(1)
              .describe('The kind of step: <plugin>:<step>, or the step alone when one plugin offers it, such as upscale or inpaint.'),
            { named: true },
          ),
          settings: settings.optional(),
          at: asked('位置', z.int().min(1).optional().describe('Position, from 1; left out, last.')),
        }),
        z.object({
          change: asked('修改第几步', z.int().min(1).describe('The step’s position, from 1.')),
          settings: settings.optional(),
          on: asked('启用', z.boolean().optional()),
        }),
        z.object({ remove: asked('移除第几步', z.int().min(1).describe('The step’s position, from 1.')) }),
      ]),
    )
    .min(1)
    .describe('Applied in order; each position counts the steps as the ops before it left them.'),
})

export const kindOf = (c: Contribution<'editSteps'>) => stepKind(c.plugin, c.id)

/** The kinds a new step may be of: a retired one only stays for the steps that have it. */
export const notRetired = (kinds: Contribution<'editSteps'>[]) => kinds.filter((c) => !c.data.retired)

/** The step `name` names among `offered`: by its whole kind, or by its id when only one plugin offers that id. */
function contributionNamed(name: string, offered: Contribution<'editSteps'>[]): Contribution<'editSteps'> {
  const named = offered.filter((c) => kindOf(c) === name || c.id === name)
  if (named.length === 1 && named[0]) return named[0]
  const list = (named.length ? named : offered).map((c) => `${kindOf(c)} (${c.data.name})`).join(', ') || 'none'
  throw new KernelError(
    'invalid',
    named.length ? `More than one plugin offers ${name}; name one: ${list}.` : `No plugin offers the edit step ${name}. Offered: ${list}.`,
  )
}

/**
 * `step` with `changes` laid over its settings, checked against its kind's fields; refused in words that name it. A
 * setting that holds a file of the project, such as a painted mask, is refused too: only the person makes one, on the
 * picture, and every agent write of step settings comes through here.
 */
export function changedStep(
  step: Step,
  kind: Contribution<'editSteps'> | undefined,
  changes: Record<string, unknown> | undefined,
  at: number,
): Step {
  if (!changes) return step
  if (!kind) throw new KernelError('invalid', `Step ${at} (${step.kind}): its plugin is missing or off, so its settings cannot change.`)
  const painted = assetFields(kind.data).filter((key) => key in changes)
  if (painted.length)
    throw new KernelError(
      'invalid',
      `Step ${at} (${step.kind}): the person paints ${painted.join(', ')} on the picture, so it cannot be set here. Leave it out.`,
    )
  const parsed = settingsSchema(kind.data).safeParse({ ...step.settings, ...changes }, IN_ENGLISH)
  if (!parsed.success) throw new KernelError('invalid', `Step ${at} (${step.kind}): ${z.prettifyError(parsed.error)}`)
  return { ...step, settings: parsed.data as Step['settings'] }
}

/** Where a card is and how large; one that is no picture or frame is as large as its words make it. */
function boxOf(node: NodeRecord): unknown {
  const p = readImage(node)
  if (p) return nodeRect(node, p)
  const frame = readFrame(node)
  return frame ? { ...node.position, w: frame.w, h: frame.h } : [node.position, node.params]
}

const encloses = (a: Box, b: Box) => a.x <= b.x && a.y <= b.y && a.x + a.w >= b.x + b.w && a.y + a.h >= b.y + b.h

/** Offer a pair to tidy only if the canvas can separate them without changing any frame's members. */
function frameHint(ctx: ToolContext, id: string, box: Box): string {
  const { bus } = ctx.session
  const { handles } = ctx
  for (const node of Object.values(bus.document.nodes)) {
    if (node.id === id) continue
    const frame = readFrame(node)
    if (!frame) continue
    const other = frameBox(node, frame)
    if (!intersects(box, other) || encloses(box, other) || encloses(other, box)) continue
    // Try just one pair: tidy checks the members of every frame on the canvas.
    const ids = [node.id, id]
    const moves = tidyMoves(bus.document, { ids })
    if (!moves?.length) return ''
    // Nested frames may both move but stay together.
    const after = (key: string, area: Box) => ({ ...area, ...moves.find((m) => m.id === key)?.position })
    if (intersects(after(id, box), after(node.id, other))) return ''
    const items = ids.map((key) => handleOf(ctx, key))
    const overlap = ` ${items[1]} overlaps ${items[0]}.`
    const at = handles.readAt(ids)
    const stale =
      !equal(handles.seen(node.id), node) || moves.some((m) => bus.writtenAt('nodes', m.id) > Math.max(at, handles.readAt([m.id])))
    const read = stale ? `read_app {"reads":[{"id":"document","args":{"handle":"${items[0]}"}}]}, then ` : ''
    return `${overlap} To separate them with their contents, call ${read}arrange ${JSON.stringify({ items, tidy: true })}.`
  }
  return ''
}

/** What a tool says of a write that did not happen, with what the model is told of it beside the person's words. */
const told = ({ message, detail }: KernelError): string => (detail === undefined ? message : `${message}: ${detail}`)

/**
 * Runs `command` as the caller in its turn. `read` names the pictures the write relies on: every picture it changes or
 * changes a line of, and those it takes from, since a line counts as read with the pictures at its ends. It is refused
 * when it changes a field of one of them that someone wrote after the caller last read it (`overwrites`), or when one it
 * relies on but leaves alone, or takes away, is not as the caller read it. Another record it changes, as a line or what a
 * frame carries along, is refused when it was written after that; `lines` narrows this to the pictures the lines it
 * changes arrive at, where a picture's inputs are read, for a write that changes only lines. A write that only places
 * cards (`places`) relies on nothing of them but where they are and how large.
 */
export function write(
  ctx: ToolContext,
  command: string,
  args: unknown,
  read: string[],
  { grant, lines = read, places = false }: { grant?: string; lines?: string[]; places?: boolean } = {},
): unknown {
  const { bus } = ctx.session
  const { handles } = ctx
  let own: readonly Change[] = []
  let over: Overwrites | undefined
  const unseen = (changes: readonly Change[]): string | null => {
    own = changes
    const changed = new Map(changes.flatMap((c) => (c.table === 'nodes' && c.before && c.after ? [[c.id, c]] : [])))
    const whole = read.filter((id) => !changed.has(id) || !handles.seen(id))
    const knows = (id: string) => {
      const [seen, now] = [handles.seen(id), bus.document.nodes[id]]
      return (places && !!seen && !!now && equal(boxOf(seen), boxOf(now))) || handles.knows(id, now, bus.writtenAt('nodes', id))
    }
    if (whole.some((id) => !knows(id))) return STALE
    const others = lines.length ? changes.filter(({ table, id }) => table === 'edges' || !read.includes(id)) : []
    const at = handles.readAt(lines)
    // A line the caller drew or changed itself since is as it left it.
    const isStale = ({ table, id }: Change) => bus.writtenAt(table, id) > Math.max(at, handles.readAt([id]))
    if (others.some((c) => isStale(c) && !(places && c.table === 'nodes' && handles.seen(c.id) && knows(c.id)))) return STALE
    const cards = [...new Set(read)].flatMap((id) => changed.get(id) ?? [])
    over = overwrites(bus, ctx.actor, handles, cards, (id) => handleOf(ctx, id))
    return over?.error.message ?? null
  }
  const outcome = bus.execute({
    command,
    args,
    actor: ctx.actor,
    ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
    ...(ctx.turnLabel === undefined ? {} : { turnLabel: ctx.turnLabel }),
    unseen,
    ...ctx.session.stepAccount(ctx.account),
    ...(grant === undefined ? {} : { grant }),
  })
  if (!outcome.ok) {
    if (outcome.code !== 'stale' || !over) throw refusal(outcome)
    ctx.conflict?.(over)
    throw new KernelError('conflict', over.error.message)
  }
  handles.wrote(own, outcome.rev)
  return outcome.result
}

/** The tools that change the canvas, for the registry. */
export function editTools(options: EditToolsOptions): ToolDef[] {
  const { views, catalog, newRecipe, newId, steps: offered, pluginOf } = options

  /**
   * `recipe` with `values` set for fields of its model's own (`ModelChoice.fields`), as its inspector section sets them;
   * refused, in words that name the field, when the model has no such field or one does not take its value.
   */
  function withFields(recipe: Recipe, values: Record<string, FieldValue>, offering: Offering): Recipe {
    const model = offering.models.find((m) => m.id === recipe.model)
    const own = model?.fields ?? []
    const plugin = model?.backend === undefined ? undefined : pluginOf(model.backend)
    if (!model || plugin === undefined || !own.length)
      throw new KernelError('invalid', `Model ${recipe.model} has no fields of its own here; leave fields out.`)
    const unknown = Object.keys(values).filter((id) => !own.some((f) => f.id === id))
    if (unknown.length)
      throw new KernelError(
        'invalid',
        `Model ${recipe.model} has no field ${unknown.join(', ')}; its fields are ${own.map((f) => f.id).join(', ')}.`,
      )
    const problem = fieldsProblemInEnglish(model, values)
    if (problem) throw new KernelError('invalid', `A field of model ${recipe.model} does not take its value: ${problem}`)
    return own.reduce((r, f) => (Object.hasOwn(values, f.id) ? { ...r, ...fieldPatch(r, plugin, model.id, f, values[f.id]!) } : r), recipe)
  }
  const receipt = (done: string, stop?: string) => (stop ? `${done}\n${stop}` : done)
  /**
   * Runs `ops` one after another, each saying what it did. One that fails stops the rest and the result says what was
   * done before it, which stays done. Where the ops have nothing to do with each other (`apart`), one that someone's change
   * stands in the way of does not, so the model hears of all of those at once.
   */
  function each<T>(
    ops: T[],
    op: (item: T) => string,
    { apart = false, report = receipt }: { apart?: boolean; report?: typeof receipt } = {},
  ): ToolResult {
    const done: string[] = []
    const refused: KernelError[] = []
    for (const item of ops) {
      try {
        done.push(op(item))
      } catch (error) {
        if (!(error instanceof KernelError)) throw error
        if (apart && error.code === 'conflict') refused.push(error)
        else if (!done.length && !refused.length) throw error
        else
          return {
            text: report([...done, ...refused.map(told)].join('\n'), `Then stopped: ${told(error)} The rest was not done.`),
            isError: true,
          }
      }
    }
    const [first] = refused
    if (!first) return { text: report(done.join('\n')) }
    const reasons = new Set(refused.map(told))
    if (!done.length) {
      reasons.delete(first.message)
      throw new KernelError(first.code, first.message, { detail: [...reasons].join('\n') })
    }
    return { text: [...done, ...reasons].join('\n'), isError: true }
  }

  /**
   * `recipe` carrying `kept`, the file its person brought its model in by, when it names that model without its file.
   * Never written by the agent itself: the file is the one its person brought, as on their page (`withKeptSources`).
   */
  const carrying = (recipe: Recipe, kept: Recipe['source']): Recipe =>
    kept && recipe.model === kept.model && recipe.source?.model !== kept.model ? { ...recipe, source: kept } : recipe

  function stillApproved(ctx: ToolContext) {
    if (ctx.signal.aborted || ctx.session.closed || !ctx.stands())
      throw new KernelError('refused', 'Stopped or approval changed. No pictures changed.')
  }

  type NewPicture = z.infer<typeof createInput>['pictures'][number]

  const promptKey = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

  function pictureBatch({ pictures, alternatives }: z.infer<typeof createInput>, ctx: ToolContext): NewPicture[] {
    const base = pictures[0]!
    if (!alternatives) {
      const { comparison } = ctx
      const group = comparison?.candidates
      if (ctx.mode !== 'auto' || !comparison || !group || !pictures.some((p) => p.variantOf && group.has(p.variantOf))) return pictures
      if (ctx.limits?.pictures?.remaining === 0 || ctx.limits?.pictures?.fixedSeed || group.size >= MAX_IMAGES)
        throw new KernelError('refused', 'Keep the current candidates. Recommend the closest one and explain the gap.')
      if (comparison.pendingVariant && ctx.session.bus.document.nodes[comparison.pendingVariant])
        throw new KernelError('refused', 'A revision is already pending. Keep the originals available for comparison.')
      comparison.requirePreviews(ctx.session)
      const source = base.variantOf && pictureOf(ctx, base.variantOf).recipe
      const prompt = promptKey(base.prompt ?? '')
      if (
        pictures.length !== 1 ||
        !source ||
        (base.count ?? 1) !== 1 ||
        base.runsOn ||
        (base.model && base.model !== source.model) ||
        (base.output && base.output !== 'image') ||
        !prompt ||
        [...group.keys()].some((id) => promptKey(pictureOf(ctx, id).recipe?.prompt ?? '') === prompt)
      )
        throw new KernelError('invalid', 'Refine one candidate with a revised prompt, keeping the same model and location.')
      return [{ ...base, model: source.model, count: 1 }]
    }
    if (
      ctx.mode !== 'auto' ||
      pictures.length !== 1 ||
      !base.prompt?.trim() ||
      base.inputs?.length ||
      base.variantOf ||
      (base.output && base.output !== 'image') ||
      base.seed != null ||
      ctx.limits?.pictures?.fixedSeed ||
      (base.count ?? 1) !== 1
    )
      throw new KernelError('invalid', 'Use alternatives only in Auto with one new text-to-image prompt, no fixed seed, count 1.')
    const total = alternatives.length + 1
    const limit = ctx.limits?.pictures
    if (limit?.remaining !== undefined && limit.remaining < total)
      throw new KernelError('refused', `Nothing added: ${total} candidates exceed the remaining ${limit.remaining} images.`)
    const prompts = [base.prompt, ...alternatives]
    if (new Set(prompts.map(promptKey)).size !== total)
      throw new KernelError('invalid', 'Nothing added: give a different prompt for each candidate.')
    const title = base.name?.trim() || nameFromPrompt(base.prompt)
    return prompts.map((prompt, i) => ({ ...base, prompt, name: `${title} · ${i + 1}`, count: 1 }))
  }

  function recipeFor(picture: NewPicture, offering: Offering, ctx: ToolContext, available: Offering): Recipe {
    const {
      changes,
      fields: { prompt, inputs, name: _name, runsOn, variantOf, ...fields },
    } = splitCreation(picture)
    // As 变体 has it, a new seed every run; a picture brought in has no recipe to start from.
    const original = variantOf === undefined ? null : pictureOf(ctx, variantOf).recipe
    const base = original ? { ...original, ...(prompt !== undefined && { prompt }), seed: null } : newRecipe(prompt ?? '', personOf(ctx))
    const patch = given(fields)
    if (ctx.compute && !base.creation?.studio && !base.speech) {
      const lines = inputs ?? (variantOf === undefined ? [] : inputEdges(ctx.session.bus.document, variantOf))
      const wanted = { output: fields.output ?? base.output, model: fields.model, prompt: base.prompt }
      patch.model = chooseModel(
        offering,
        ctx.compute,
        wanted,
        base.model,
        lines.map((l) => l.role),
      )
    }
    const recipe = original ? changedRecipe(base, patch, offering) : fitted(base, patch, offering)
    checkSelection(offering, recipe, runsOn, patch, !ctx.compute && !original && !inputs?.length && !!prompt?.trim())
    return withCreation(original ? recipe : initialSampling(recipe, offering, patch, available.models), changes, ctx)
  }

  function atPlace(picture: NewPicture, backend: string, available: Offering, ctx: ToolContext) {
    const offering = ctx.compute ? selectedOffering(available, ctx.compute, backend) : onBackend(available, backend)
    return recipeFor(picture, offering, ctx, available)
  }

  /** Keep pinned settings without letting an independent candidate take over a following shot. */
  function cutVariant(ctx: ToolContext, id: string) {
    const { nodes } = ctx.session.bus.document
    const cast = cardSettings(nodes, nodes[id]?.params).map(({ entityId, revisionId }) => ({ entityId, revisionId }))
    return { name: pictureOf(ctx, id).name, ...(cast.length && { cast }) }
  }

  const createPictures: ToolDef<z.infer<typeof createInput>> = {
    name: 'create_pictures',
    title: '添加图片',
    description:
      'Adds editable cards without running them. In Auto, explore one image brief with alternatives in the first batch when useful and affordable. Put the required subjects first in each prompt. Pass all returned handles together to generate.',
    effect: 'edit',
    input: createInput,
    source: 'builtin',
    does: ['node.create', 'canvas.paste', 'runOn', 'page.variant'],
    words: (ctx) => offeringWords(catalog(personOf(ctx)), moves.get(ctx)),
    targets: ({ beside, pictures }) => [...(beside ?? []), ...pictures.flatMap((picture) => motionCard(picture) ?? [])],
    acts: (args, ctx) => {
      const wanted = pictureBatch(args, ctx)
      const acts: Act[] = [{ does: 'canvas.paste', readsResults: wanted.some(motionCard) }]
      if (!wanted.some((p) => p.runsOn)) return acts
      const available = catalog(personOf(ctx))
      const choices = wanted.flatMap((p) =>
        p.runsOn ? [{ model: p.model ?? atPlace(p, p.runsOn, available, ctx).model, backend: p.runsOn }] : [],
      )
      const locations = movesTo(ctx, available, choices)
      const [move] = locations
      if (move && args.alternatives?.length) {
        const group = `这组共 ${wanted.length} 张候选图，使用同一模型，每张的提示词和种子都不同。这里只设置运行位置并添加卡片，不会开始生成。`
        move.known = [...(move.known ?? []), { facts: [group] }]
      }
      return [...acts, ...locations]
    },
    async run(args, ctx) {
      const { beside, alternatives, forCut } = args
      const wanted = pictureBatch(args, ctx)
      const available = catalog(personOf(ctx))
      const placed = new Map<string, string>()
      // A backend choice belongs to the model, including cards earlier in the batch that left it out.
      const explicit = new Map<number, Recipe>()
      wanted.forEach((picture, i) => {
        const { runsOn } = picture
        if (!runsOn) return
        const recipe = atPlace(picture, runsOn, available, ctx)
        const other = placed.get(recipe.model)
        if (other && other !== runsOn)
          throw new KernelError('invalid', `Nothing added: choose one runsOn for ${recipe.model}, not both ${other} and ${runsOn}.`)
        placed.set(recipe.model, runsOn)
        explicit.set(i, recipe)
      })
      const offering = ctx.compute ? selectedOffering(available, ctx.compute, placed) : { ...available }
      if (!ctx.compute && placed.size) offering.models = available.models.filter((m) => !placed.has(m.id) || placed.get(m.id) === m.backend)
      const recipes = wanted.map((picture, i) => {
        const recipe = explicit.get(i) ?? recipeFor(picture, offering, ctx, available)
        if (forCut) {
          const { model, variantOf, duration, fps } = picture
          const requested = model ?? (variantOf && pictureOf(ctx, variantOf).recipe?.model)
          if (!requested || recipe.model !== requested || !canMake(offering, requested, recipe.output))
            throw new KernelError('invalid', `Choose a model for ${recipe.output} from find_models. No other model was substituted.`)
          if ((duration !== undefined && recipe.duration !== duration) || (fps !== undefined && recipe.fps !== fps))
            throw new KernelError('invalid', `Unsupported timing for ${requested}. Choose a duration and fps from find_models.`)
        }
        return recipe
      })
      if (alternatives) {
        const controls = takes(offering, recipes[0]!)
        if (!controls.prompt || !controls.seed)
          throw new KernelError('invalid', 'This workflow cannot vary both text and seed. Choose a compatible model or omit alternatives.')
        // Draw only after approval. Adjacent seeds are distinct even at the end of the recipe's range.
        const first = randomInt(2 ** 32)
        for (const [i, recipe] of recipes.entries()) recipe.seed = (first + i) % 2 ** 32
      }
      const kept = await sourcesFor(
        recipes.map((r) => r.model),
        ctx,
      )
      stillApproved(ctx)
      // Read once the files are in, so the lines are checked on the canvas the pictures are added to.
      const doc = ctx.session.bus.document
      const made = wanted.map(({ prompt, name, variantOf, inputs: chosen, width, height, duration }, i) => {
        const inputs: { from: string; role: Role; layout?: 'picture' | 'map' | undefined }[] =
          chosen ?? (variantOf === undefined ? [] : inputEdges(doc, variantOf).map(({ edge, role }) => ({ from: edge.from.node, role })))
        if (inputs.some((l) => l.layout && l.role !== 'control')) throw new KernelError('invalid', `Nothing added: ${NO_LAYOUT}`)
        const hasLayout = (all: { role: Role }[]) => all.some(({ role }) => role === 'control')
        // A variant's layout is what its original says that is; one given anew is taken for a photo, as a line drawn is.
        const same = variantOf !== undefined && hasLayout(inputEdges(doc, variantOf))
        const layout = inputs.findLast((l) => l.role === 'control')?.layout ?? (hasLayout(inputs) && !same ? 'picture' : undefined)
        const asked = recipes[i]!
        const { output } = asked
        const shows = forCut ? {} : videoOf(doc, output, inputs)
        const fresh = variantOf === undefined ? shotRecipe(doc, shows.shotId, asked, offering) : asked
        const sized = width !== undefined || height !== undefined
        const recipe = carrying(
          {
            ...fresh,
            ...(sized && { width: asked.width, height: asked.height }),
            ...(duration !== undefined && { duration: asked.duration }),
            ...(forCut && variantOf && !prompt && { prompt: promptOf(doc, variantOf, asked).text }),
          },
          kept.get(asked.model),
        )
        const params: ImageParams = {
          name: nameFromPrompt(prompt ?? ''),
          recipe: layout ? withLayout(recipe, layout) : recipe,
          results: [],
          current: 0,
          size: NODE_SIZE,
          steps: [],
          outputs: {},
          ...shows,
          ...(variantOf !== undefined && {
            ...(forCut ? cutVariant(ctx, variantOf) : sameShot(pictureOf(ctx, variantOf), recipe.prompt)),
            from: variantOf,
          }),
          ...(name !== undefined && { name }),
        }
        if (
          prompt === undefined &&
          shotPrompt(doc, params.shotId, output) === undefined &&
          (variantOf === undefined || !pictureOf(ctx, variantOf).recipe)
        )
          throw new KernelError(
            'invalid',
            `Nothing added: picture ${i + 1} needs a prompt, as it is no variant and follows no storyboard shot.`,
          )
        const words = variantOf === undefined ? null : promptSource(doc, variantOf)
        const inUse = !forCut && variantOf === undefined && takesOver(doc, output, inputs)
        return { params, size: { w: NODE_SIZE, h: (NODE_SIZE * recipe.height) / recipe.width }, inputs, words, inUse, note: '' }
      })
      const positions = place(
        ctx,
        made.map((m) => m.size),
        beside,
      )
      // Each line is checked on the canvas as it will be, with the new picture and the lines before it in place.
      let ahead: ProjectDocument = doc
      // A picture given two inputs in a role that takes one takes the later, as a second drop on its socket would.
      const replaced: { picture: number; from: string; line: EdgeRecord }[] = []
      const lines = new Map<string, { from: string; to: string; port: string; fromPort: string; mode?: TextMode | undefined }>()
      /** The texts that feed the originals of variants, and why a variant goes without the words of one; null when it takes them. */
      const texts: { picture: number; from: string; name: string; why: string | null }[] = []
      made.forEach(({ params, inputs, words }, i) => {
        const key = `new-${i}`
        ahead = { ...ahead, nodes: { ...ahead.nodes, [key]: { id: key, type: IMAGE, position: positions[i]!, params } } }
        for (const { from, role } of inputs) {
          const blocker = connectBlocker(ahead, from, key, role, offering)
          if (blocker)
            throw new KernelError('invalid', `Nothing added: picture ${i + 1} cannot take ${handleOf(ctx, from)} as ${role}: ${blocker}`)
          const taken = replacedLine(ahead, key, role)
          if (taken) {
            replaced.push({ picture: i, from, line: taken })
            lines.delete(taken.id)
          }
          const edge = { id: `${key}-${from}`, from: { node: from, port: OUT }, to: { node: key, port: role } }
          ahead = { ...ahead, edges: { ...without(ahead.edges, taken?.id), [edge.id]: edge } }
          lines.set(edge.id, { from, to: key, port: role, fromPort: OUT })
        }
        const recipe = params.recipe!
        made[i]!.note = creationNote(ahead, key, recipe, offering, wanted[i]!, placed.get(recipe.model))
        if (!words) return
        const { text, name } = words.text
        const from = words.edge.from.node
        const { prompt } = wanted[i]!
        const why =
          prompt !== undefined && replacesOwn(text, words.mode)
            ? 'they would replace its prompt'
            : prompt !== undefined && repeats(prompt, text)
              ? 'its prompt has them already'
              : connectBlocker(ahead, from, key, PROMPT, offering)
        texts.push({ picture: i, from, name, why })
        if (why === null) lines.set(`${key}-text`, { from, to: key, port: PROMPT, fromPort: TEXT_OUT, mode: words.mode })
      })
      // The creative plan needs every explicit choice. Only changes to the saved locations are writes.
      if (ctx.compute || placed.size) {
        const current = catalog(personOf(ctx))
        if (ctx.compute) {
          const selected = selectedOffering(current, ctx.compute, placed)
          for (const r of recipes) chooseModel(selected, ctx.compute, r)
        }
        for (const [model, backend] of placed) if (!needsMove(ctx, current, model, backend)) placed.delete(model)
      }
      const nodes = made.map(({ params }, i) => ({ key: `new-${i}`, type: IMAGE, position: positions[i]!, params }))
      const edges = [...lines.values()]
      const use = made.flatMap(({ inUse }, i) => (inUse ? [`new-${i}`] : []))
      // The pictures that feed the new ones are read too, as the lines were chosen on what they showed, and so are the
      // originals of variants.
      const sources = [
        ...new Set([
          ...edges.map((e) => e.from),
          ...wanted.flatMap((p) => p.variantOf ?? []),
          ...wanted.flatMap((picture) => motionCard(picture) ?? []),
        ]),
      ]
      // A shot taken over is changed as the storyboard has it now, whoever wrote there since: only its card.
      const { ids } = write(ctx, 'canvas.paste', { nodes, edges, use }, sources, { lines: [] }) as { ids: string[] }
      ctx.handles.saw(ids, ctx.session.bus)
      const shots = shotNames(doc)
      const added = ids.map((id, i) => {
        const { inUse, params, note } = made[i]!
        const { shotId, recipe } = params
        const name = titleAt(ctx.session.bus.document, id)
        const shot = shots.get(shotId ?? '')
        const follows = promptOf(ctx.session.bus.document, id).follows ? ', whose words it follows' : ''
        const shown = inUse ? ', which shows it from now on' : ''
        return `${handleOf(ctx, id)} "${name}"${shot ? ` for ${shot}${follows}${shown}` : ''} (${describe(recipe!, offering)})${note}`
      })
      const instead = replaced.map(
        ({ picture, from, line }) =>
          ` ${handleOf(ctx, ids[picture]!)} takes one ${line.to.port} line: ${handleOf(ctx, from)} replaced ${handleOf(ctx, line.from.node)} there.`,
      )
      const worded = texts.map(({ picture, from, name, why }) => {
        const words = `the words of text ${handleOf(ctx, from)} 「${name}」`
        const own = handleOf(ctx, ids[picture]!)
        return why === null ? ` ${own} takes ${words} too.` : ` ${own} goes without ${words}: ${why}.`
      })
      const said = [...instead, ...worded].join('')
      const location = await runOn(placed, ctx)
      const original = wanted[0]?.variantOf
      const group = ctx.comparison?.candidates
      const refined = ctx.mode === 'auto' && original && group?.has(original)
      if (alternatives && ctx.comparison) {
        ctx.comparison.candidates = new Map(ids.map((id) => [id, 0]))
        ctx.comparison.pendingVariant = undefined
      } else if (refined && ctx.comparison) ctx.comparison.pendingVariant = ids[0]
      const batch =
        alternatives || refined
          ? ` Submit only these new cards: generate ${JSON.stringify({ items: ids.map((id) => handleOf(ctx, id)) })}.`
          : ''
      return { text: `Added ${added.join('; ')}.${said} Nothing is made yet.${location}${batch}` }
    },
  }

  /**
   * Where new pictures of `sizes` go: beside the pictures `beside` in turn, each clear of those placed before it; else
   * around the middle of the free part of the view of the caller's page, or of the page their person used last, clear of
   * what floats over it; with no page, beside all there is.
   */
  function place(ctx: ToolContext, sizes: { w: number; h: number }[], beside: string[] | undefined) {
    const doc = ctx.session.bus.document
    const taken = cardRects(doc)
    const near = beside?.map((id) => nodeRect(doc.nodes[id]!, pictureOf(ctx, id)))
    const page = (ctx.client === undefined ? undefined : views.of(ctx.client)) ?? views.active(personOf(ctx))
    if (page && !near) {
      const { x, y, width, height } = page.view.free ?? page.view.viewport
      return placeAround(sizes, { x: x + width / 2, y: y + height / 2 }, taken, { x, y, w: width, h: height })
    }
    const source = bounds(near ?? taken)
    if (!source) return placeAround(sizes, { x: 0, y: 0 }, taken)
    return sizes.map((size) => {
      const at = besides(source, size, taken)
      taken.push({ ...at, ...size })
      return at
    })
  }

  /** Studio cards snapshot their media, so they never add edges or take over a shot. */
  function derived(
    ctx: ToolContext,
    name: string,
    source: { recipe: Recipe } | { result: ImageParams['results'][number] },
    read: string[],
  ) {
    const recipe = 'recipe' in source ? source.recipe : null
    const { width, height } = 'result' in source ? source.result : source.recipe
    const position = place(ctx, [{ w: NODE_SIZE, h: (NODE_SIZE * height) / width }], read.length ? [read[0]!] : undefined)[0]!
    const params: ImageParams = {
      name,
      recipe,
      current: 0,
      results: 'result' in source ? [source.result] : [],
      steps: [],
      outputs: {},
      size: NODE_SIZE,
    }
    const nodes = [{ key: 'derived', type: IMAGE, position, params }]
    const { ids } = write(
      ctx,
      'canvas.paste',
      { nodes, edges: [] },
      read.filter((id) => ctx.handles.seen(id)),
      { lines: [] },
    ) as { ids: string[] }
    ctx.handles.saw(ids, ctx.session.bus)
    return ids[0]!
  }

  const editStudio: ToolDef<z.infer<typeof studioInput>> = {
    name: 'edit_studio',
    title: '设置创作工具',
    source: 'builtin',
    effect: 'edit',
    input: studioInput,
    description:
      'Use find_models and inspect_item to prepare a local edit. Reuse a recipe or replace ordered inputs via {card,input}, {card,extra} or {card,mask:true}. Voice design takes no media. For shot and setting text use read_film full:true. model3d builds a GLB from one still. For scene3d use GLB cards or {card,result} first, not files; reuse a scene recipe to edit its parts. Call generate, wait_for_run, then inspect_item. To save an extra as a card without running, give only extract and optionally name. Use export_studio for GLB or structured results. Only the person may confirm a model licence.',
    does: ['canvas.paste', 'image.setRecipe', 'runOn'],
    words: (ctx) => offeringWords(catalog(personOf(ctx)), moves.get(ctx)),
    targets: studioTargets,
    acts(args, ctx) {
      const edit: Act = { does: args.item ? 'image.setRecipe' : 'canvas.paste', known: [{ facts: studioFacts(args, ctx) }] }
      if (args.extract) return [edit]
      const available = catalog(personOf(ctx))
      const { model } = studioSelection(ctx, args, available)
      return args.runsOn ? [edit, ...movesTo(ctx, available, [{ model, backend: args.runsOn }])] : [edit]
    },
    async run(args, ctx) {
      if (args.extract) {
        const { name, file } = extraOf(ctx, args.extract)
        requireFile(ctx, file.asset)
        stillApproved(ctx)
        const id = derived(ctx, args.name ?? name, { result: file }, [args.extract.card])
        return { text: `Added ${handleOf(ctx, id)} (${file.kind}). The original result is unchanged. No generation needed.` }
      }
      const { recipe, studio, cards, available, warnings } = await studioDraft(ctx, args, options)
      stillApproved(ctx)
      const { item, name, runsOn } = args
      const move = runsOn && needsMove(ctx, available, recipe.model, runsOn) ? runsOn : undefined
      if (item)
        write(ctx, 'image.setRecipe', { id: item, recipe: { plugins: {}, modelFields: {}, ...recipe }, ...(name && { name }) }, [item])
      const id = item ?? derived(ctx, name ?? studioTitle[studio.spec.kind], { recipe }, cards)
      const handle = handleOf(ctx, id)
      const placed = move ? await runOn(new Map([[recipe.model, move]]), ctx) : ''
      const { width, height, duration, fps } = studioNativeSize(studio)
      const timing = `${duration === undefined ? '' : `, ${duration}s`}${fps === undefined ? '' : `, ${fps} fps`}`
      return {
        text:
          [
            `${item ? 'Updated' : 'Added'} ${handle}: ${studioSummary(studio)} (${recipe.model}, ${width}×${height}${timing}). Saved ${studio.media.length} frozen inputs. Not run yet.`,
            ...warnings,
            `Call generate with items: ["${handle}"].`,
            ...(studio.spec.kind === 'model3d' || studio.spec.kind === 'scene3d'
              ? ['After wait_for_run, use inspect_item for the rendered preview and reusable GLB.']
              : []),
          ].join(' ') + placed,
      }
    },
  }

  const editLayers: ToolDef<z.infer<typeof layersInput>> = {
    name: 'edit_layers',
    title: '编辑并合成图层',
    source: 'builtin',
    effect: 'edit',
    input: layersInput,
    description:
      'Compose the layers shown by inspect_item on a new card, without changing the original or running a model. Adjust, reorder, hide or replace layers, extract one or flatten. Use export_layers to prepare a file.',
    does: ['canvas.paste'],
    targets: layerCards,
    acts: () => [{ does: 'canvas.paste', known: [{ facts: ['将图层合成到新卡片，不修改原结果，不运行模型'] }] }],
    async run(args, ctx) {
      const { name, result } = await layerImage(args, ctx)
      stillApproved(ctx)
      const id = derived(ctx, name, { result }, layerCards(args, ctx))
      return {
        text: `Added ${handleOf(ctx, id)} (${result.width}×${result.height}${result.layers ? `, ${result.layers.length} editable layers` : ''}). The original stack is unchanged.`,
      }
    },
  }

  const editRecipes: ToolDef<z.infer<typeof editInput>> = {
    name: 'edit_recipes',
    title: '修改参数',
    description: `Changes fields of the recipes of pictures, keeping the rest. ${PROMPT_HELP} A new model, output, size or duration is fitted to what the model can do, as the recipe bar does. The words a text on the canvas joins to a picture's prompt, or puts in its place, are changed by edit_texts, not here. Pictures are not made again until generate.`,
    effect: 'edit',
    input: editInput,
    source: 'builtin',
    does: ['image.setRecipe', 'image.setRecipes', 'image.setCast', 'image.takeSettingOff', 'runOn'],
    words: (ctx) => offeringWords(catalog(personOf(ctx)), moves.get(ctx)),
    targets(args) {
      const card = motionCard(args)
      return card ? [...args.items, card] : args.items
    },
    acts: (args, ctx) => {
      const { runsOn, model, items, output, width, height } = args
      const edit: Act = { does: 'image.setRecipes', readsResults: !!motionCard(args) }
      if (!runsOn) return [edit]
      const available = catalog(personOf(ctx))
      if (model !== undefined) return [edit, ...movesTo(ctx, available, [{ model, backend: runsOn }])]
      const fit = !ctx.compute && (output !== undefined || width !== undefined || height !== undefined)
      const offering = fit && onBackend(available, runsOn)
      const choices = items.flatMap((id) => {
        const recipe = pictureOf(ctx, id).recipe
        if (!recipe) return []
        const next = offering ? changedRecipe(recipe, given({ output, width, height }), offering) : recipe
        return [{ model: next.model, backend: runsOn }]
      })
      return [edit, ...movesTo(ctx, available, choices)]
    },
    async would(args, ctx) {
      const { items, runsOn, fields, settings } = args
      const next = await nextRecipes(args, ctx)
      const { nodes } = ctx.session.bus.document
      return {
        changes: items.map((id): Change => {
          const before = nodes[id]!
          return { table: 'nodes', id, before, after: { ...before, params: { ...before.params, recipe: next(id).recipe } } }
        }),
        rest: given({ runsOn, fields, settings, ...splitCreation(args).changes }),
      }
    },
    async run(args, ctx) {
      const { items, prompt, runsOn } = args
      const placed = new Map<string, string>()
      const nextOf = await nextRecipes(args, ctx)
      stillApproved(ctx)
      const current = runsOn && catalog(personOf(ctx))
      const result = each(
        items,
        (id) => {
          const { recipe: next, offering, cast, note } = nextOf(id)
          const p = pictureOf(ctx, id)
          const move = runsOn && current && needsMove(ctx, current, next.model, runsOn) ? runsOn : undefined
          const changed = Object.fromEntries(Object.entries(next).filter(([key, v]) => !equal(p.recipe![key as keyof Recipe], v)))
          if (p.recipe!.creation && !next.creation) changed['creation'] = {}
          const keys = Object.keys(changed)
          if (cast) keys.push('settings')
          if (keys.length) write(ctx, 'image.setRecipe', { id, recipe: changed, ...(cast && { cast }) }, [id])
          if (move) placed.set(next.model, move)
          if (!keys.length) return `${handleOf(ctx, id)}: already ${args.duration === undefined ? 'so' : `at ${next.duration} s`}.${note}`
          if (prompt && !('set' in prompt)) {
            const at = keys.indexOf('prompt')
            if (at !== -1) keys[at] = 'append' in prompt ? 'prompt via append' : 'prompt via replace'
          }
          const said = `${handleOf(ctx, id)}: set ${keys.join(', ')} (${describe(next, offering)}).`
          return said + followsNow(ctx, id, changed) + leftInText(ctx, id, prompt) + note
        },
        { apart: true },
      )
      return { ...result, text: result.text + (await runOn(placed, ctx)) }
    },
  }

  const sourcesFor = async (models: Iterable<string>, ctx: ToolContext) =>
    new Map(await Promise.all([...new Set(models)].map(async (m) => [m, await options.keptSource(m, personOf(ctx))] as const)))

  /** What the recipe of each picture is once `edit_recipes` changed it, or why it cannot. */
  async function nextRecipes(
    { prompt, fields: own, ...args }: z.infer<typeof editInput>,
    ctx: ToolContext,
  ): Promise<(id: string) => { recipe: Recipe; offering: Offering; cast: CastArgs | undefined; note: string }> {
    const {
      changes,
      fields: { items, runsOn, settings, ...fields },
    } = splitCreation(args)
    const { compute } = ctx
    const available = catalog(personOf(ctx))
    const offering = compute ? selectedOffering(available, compute, runsOn) : onBackend(available, runsOn)
    let selected: Map<string, string> | undefined
    if (compute) {
      for (const id of items) {
        const { recipe } = pictureOf(ctx, id)
        if (!recipe || recipe.creation?.studio || recipe.speech) continue
        const roles = inputEdges(ctx.session.bus.document, id).map((l) => l.role)
        const wanted = {
          output: fields.output ?? recipe.output,
          model: fields.model ?? (runsOn ? recipe.model : undefined),
          prompt: patched(ctx, id, recipe.prompt, prompt),
        }
        const model = chooseModel(offering, compute, wanted, recipe.model, roles)
        if (model !== recipe.model || runsOn) (selected ??= new Map()).set(id, model)
      }
    }
    const models = fields.model === undefined ? selected?.values() : [fields.model]
    const kept = models && (await sourcesFor(models, ctx))
    const current = compute && selectedOffering(catalog(personOf(ctx)), compute, runsOn)
    return (id) => {
      const p = pictureOf(ctx, id)
      const { recipe } = p
      if (!recipe) throw new KernelError('invalid', `${handleOf(ctx, id)} was brought in, not made, so it has no recipe.`)
      const patch = given(fields)
      const model = selected?.get(id)
      if (model) patch.model = model
      const fit = changedRecipe(recipe, { ...patch, prompt: patched(ctx, id, recipe.prompt, prompt) }, offering)
      if (compute && current) chooseModel(current, compute, fit)
      const textOnly = !compute && !!prompt && !!fit.prompt.trim() && !inputEdges(ctx.session.bus.document, id).length
      checkSelection(offering, fit, runsOn, patch, textOnly)
      const fielded = own ? withFields(fit, own, offering) : fit
      const next = carrying(withCreation(fielded, changes, ctx), kept?.get(fit.model))
      const cast = settings && castFor(ctx, id, p, settings)
      let doc = ctx.session.bus.document
      if (cast && next.creation) {
        // Taking a setting off in this very edit may also remove the last reference image.
        const node = doc.nodes[id]!
        const { cast: _cast, castOut: _out, ...rest } = node.params
        doc = { ...doc, nodes: { ...doc.nodes, [id]: { ...node, params: { ...rest, ...cast, recipe: next } } } }
      }
      return { recipe: next, offering, cast, note: creationNote(doc, id, next, offering, changes, runsOn) }
    }
  }

  /** What is picture `id`'s own of its settings once `asked` is done to them. */
  function castFor(ctx: ToolContext, id: string, p: ImageParams, asked: 'shot' | { takeOff: string[] }): CastArgs {
    if (asked === 'shot') return {}
    const cast = cardSettings(ctx.session.bus.document.nodes, { ...p })
    return asked.takeOff.reduce((own: CastArgs, name) => {
      const found = cast.filter((one) => one.name === name)
      if (!found.length)
        throw new KernelError(
          'invalid',
          `No 「${name}」 goes along with ${handleOf(ctx, id)}: ${cast.map((one) => one.name).join(', ') || 'nobody'}.`,
        )
      return found.reduce((left, { entityId }) => withoutSetting(left, entityId), own)
    }, p)
  }

  /** What an answer says of picture `id` for a shot once its `prompt` was set: whether it follows the shot's words from now on. */
  function followsNow(ctx: ToolContext, id: string, { prompt }: Partial<Recipe>): string {
    const doc = ctx.session.bus.document
    const { shotId, recipe } = pictureOf(ctx, id)
    if (prompt === undefined || !recipe || shotPrompt(doc, shotId, recipe.output) === undefined) return ''
    return promptOf(doc, id, recipe).follows ? " It follows its shot's words." : " Its prompt no longer follows its shot's words."
  }

  /**
   * What an answer adds where the phrase `patch` replaced in the own prompt of picture `id` is in the words a text joins
   * to it too, which stay as they are, so the agent knows where else to change it.
   */
  function leftInText(ctx: ToolContext, id: string, patch: z.infer<typeof promptPatch> | undefined): string {
    if (!patch || !('replace' in patch)) return ''
    const { find } = patch.replace
    const source = promptSource(ctx.session.bus.document, id)
    if (!source?.text.text.includes(find)) return ''
    const from = handleOf(ctx, source.edge.from.node)
    return (
      ` "${find}" is in the words the text ${from} 「${source.text.name}」 joins to it too, which edit_recipes left as they are: ` +
      `to change them in every picture ${from} feeds, call edit_texts {"texts":[{"item":"${from}","text":"…"}]}.`
    )
  }

  // The dispatcher gives each call its own context. A choice that was only read must never become a write if the
  // person changes it while the card's files are being brought in.
  const moves = new WeakMap<ToolContext, Map<string, string>>()

  function movesTo(ctx: ToolContext, info: Catalog, choices: { model: string; backend: string }[]): Act[] {
    requireScope(ctx.principal, 'run')
    const requested = new Map<string, string>()
    for (const { model, backend } of choices) {
      if (ctx.compute && !matchesCompute('backends' in info ? info.backends.find((b) => b.id === backend) : undefined, ctx.compute))
        throw computeRefusal(ctx.compute)
      if (info.runsOn?.[model] !== backend) requested.set(model, backend)
    }
    moves.set(ctx, requested)
    return [...requested].map(([model, backend]) => {
      const billed = options.billed(backend)
      const name = billed && info.models.find((m) => m.id === model && m.backend === backend)?.name
      return {
        does: 'runOn',
        args: [model, backend],
        known: [billing(billed)],
        ...(name && billed && { title: locationTitle(nameIn(name), nameIn(billed)) }),
      }
    })
  }

  function needsMove(ctx: ToolContext, info: Catalog, model: string, backend: string): boolean {
    if (info.runsOn?.[model] === backend) return false
    if (moves.get(ctx)?.get(model) !== backend) throw new KernelError('conflict', '运行位置已更改，请重新检查模型和运行位置。')
    return true
  }

  /** Keeps where each model of `placed` runs, and says so. */
  async function runOn(placed: Map<string, string>, ctx: ToolContext): Promise<string> {
    for (const [model, backend] of placed) {
      ctx.signal.throwIfAborted()
      if (ctx.session.closed || !ctx.stands()) throw new KernelError('refused', '项目或授权已更改，请重新确认运行位置。')
      const account = personOf(ctx)
      if (ctx.compute && !selectedOffering(catalog(account), ctx.compute, backend).models.some((m) => m.id === model))
        throw computeRefusal(ctx.compute)
      await options.runOn(model, backend, account)
    }
    return [...placed].map(([model, backend]) => `\n${model} runs on ${backend} from now on.`).join('')
  }

  function patched(ctx: ToolContext, id: string, own: string, patch: z.infer<typeof promptPatch> | undefined): string {
    if (!patch) return own
    const doc = ctx.session.bus.document
    // The prompt under a text that replaces it is not the one the picture is drawn from, so changing it would change nothing.
    const source = promptSource(doc, id)
    if (source && replacesOwn(source.text.text, source.mode)) {
      const [own, from] = [handleOf(ctx, id), handleOf(ctx, source.edge.from.node)]
      throw new KernelError(
        'invalid',
        `The prompt of ${own} is replaced by the words of the text ${from} 「${source.text.name}」, which edit_recipes cannot change. ` +
          `To change the words of every picture ${from} feeds, call edit_texts {"texts":[{"item":"${from}","text":"…"}]}; ` +
          `to have ${own} draw on its own prompt again, call connect {"links":[{"from":"${from}","to":"${own}","role":"prompt","join":"after"}]} first.`,
      )
    }
    if ('set' in patch) return patch.set
    // A part of the words of its shot changed makes the whole of them its own.
    const prompt = promptOf(doc, id).text
    if ('append' in patch) return prompt + patch.append
    const { find } = patch.replace
    if (source && !prompt.includes(find) && source.text.text.includes(find)) {
      const [own, from] = [handleOf(ctx, id), handleOf(ctx, source.edge.from.node)]
      throw new KernelError(
        'invalid',
        `"${find}" is not in the own prompt of ${own} but in the words the text ${from} 「${source.text.name}」 joins to it, which edit_recipes cannot change. ` +
          `To change them in every picture ${from} feeds, call edit_texts {"texts":[{"item":"${from}","text":"…"}]}.`,
      )
    }
    if (!prompt.includes(find)) throw new KernelError('invalid', `The own prompt of ${handleOf(ctx, id)} does not contain "${find}".`)
    // Put in by a function, which reads `$&` or `$$` in the agent's words as written, not as a replacement pattern.
    return prompt.replaceAll(find, () => patch.replace.with)
  }

  const drawControl: ToolDef<z.infer<typeof drawInput>> = {
    name: 'draw_control',
    title: '绘制控制图',
    description:
      'Make a pose, scribble or lineart control map for item, or reuse a saved control drawing from another card. Replaces its control line and settings in one edit, keeping the old map. Does not generate or send anything. See inspect_item for editable sources and find_models for supported kinds.',
    effect: 'edit',
    input: drawInput,
    source: 'builtin',
    does: ['canvas.paste'],
    targets: ({ item, reuse }) => (reuse ? [item, reuse] : [item]),
    acts({ item, reuse }, ctx) {
      const old = replacedLine(ctx.session.bus.document, item, 'control')
      const facts = [old ? '新建控制图并替换现有连线，保留原图卡片' : '新建控制图并连接到目标卡片']
      if (reuse) facts.push('复用所选控制图的绘制数据，包括已有的线稿底图')
      return [{ does: 'canvas.paste', known: [{ facts }] }]
    },
    would(args, ctx) {
      const { item, recipe, control, old } = controlDraft(ctx, args, catalog(personOf(ctx)))
      const changes = [paramsSet(ctx, item, { recipe: { ...recipe, control } })]
      if (old) changes.push({ table: 'edges', id: old.id, before: old })
      return { changes, rest: { ...args, strength: control.strength, start: control.start, end: control.end } }
    },
    async run(args, ctx) {
      const draft = controlDraft(ctx, args, catalog(personOf(ctx)))
      drawingStillCurrent(ctx, draft)
      const { item, name, read, control, old } = draft
      if (old && alreadyDrawn(ctx, draft))
        return { text: `${handleOf(ctx, item)} already uses this ${control.kind} drawing from ${handleOf(ctx, old.from.node)}.` }
      const file = await renderControl(ctx, draft)
      const params: ImageParams = { name, recipe: null, results: [file], current: 0, size: NODE_SIZE, steps: [], outputs: {} }
      const position = place(ctx, [{ w: NODE_SIZE, h: (NODE_SIZE * file.height) / file.width }], [item])[0]!
      const key = `${item}-control`
      const nodes = [{ key, type: IMAGE, position, params }]
      const edges = [{ from: key, fromPort: OUT, to: item, port: 'control', control, ...(old && { replace: old.id }) }]
      const { ids } = write(ctx, 'canvas.paste', { nodes, edges }, read, { lines: [item] }) as { ids: string[] }
      ctx.handles.saw(ids, ctx.session.bus)
      const source = handleOf(ctx, ids[0]!)
      const replaced = old ? `, ${replacing(ctx, old)}` : ''
      return {
        text: `${source} (${control.kind} ${file.width}×${file.height}, strength ${control.strength}) guides ${handleOf(ctx, item)}${replaced}. Reuse ${source} with draw_control. Nothing generated yet.`,
      }
    },
  }

  function eachWithLinks<T>(
    ctx: ToolContext,
    ops: T[],
    op: (item: T, replacement: (edge: EdgeRecord, from: string) => string, affected: Set<string>) => string,
  ): ToolResult {
    const texts = new Set<string>()
    const replacement = (edge: EdgeRecord, from: string) => {
      if (edge.to.port === PROMPT) texts.add(edge.from.node).add(from)
      return replacing(ctx, edge)
    }
    const report = (done: string, stop?: string) => {
      if (!texts.size) return receipt(done, stop)
      // The dispatcher may still shorten the tail to make room for a conflict.
      const now = receipt(promptLinks(ctx, texts), stop)
      const details = stop ? `Completed before stopping:\n${done}` : done
      if (details.length + now.length + 1 > MAX_TEXT) return `${now}\n[Completed edit details omitted.]`
      return stop ? `${now}\n${details}` : `${details}\n${now}`
    }
    return each(ops, (item) => op(item, replacement, texts), { report })
  }

  /** A later edit can replace the same line again. Read the final groups once, reserving space for those still in use. */
  function promptLinks(ctx: ToolContext, texts: Set<string>): string {
    const limit = 10
    const groups = new Map<string, { pictures: string[]; more: number }>()
    const doc = ctx.session.bus.document
    for (const { from, to } of Object.values(doc.edges)) {
      if (to.port !== PROMPT || !texts.has(from.node)) continue
      let group = groups.get(from.node)
      if ((!group && groups.size === limit) || !readImage(doc.nodes[to.node])) continue
      if (!group) groups.set(from.node, (group = { pictures: [], more: 0 }))
      if (group.pictures.length < 20) group.pictures.push(ctx.handles.of('p', to.node))
      else group.more++
    }
    const lines: string[] = []
    let empty = limit - groups.size
    for (const id of texts) {
      const group = groups.get(id)
      if (!group && empty-- <= 0) continue
      const rest = group?.more ? ` and ${group.more} more (inspect_item)` : ''
      lines.push(`${ctx.handles.of('x', id)} → ${group?.pictures.join(', ') ?? 'none'}${rest}`)
    }
    if (lines.length < texts.size) lines.push(`${texts.size - lines.length} other texts omitted`)
    return `Prompt links now: ${lines.join('; ')}.`
  }

  const connect: ToolDef<z.infer<typeof connectInput>> = {
    name: 'connect',
    title: '连线',
    description: `Feeds one picture into another by role, or a text into a picture's prompt (role prompt, joined by join). ${LINK_HELP} A line's role, strength or join can change. The model must take the role. A picture takes one line only as init, control, first, last and prompt; a new line there replaces the one there, as a drop on the canvas does, and the answer names it.`,
    effect: 'edit',
    input: connectInput,
    source: 'builtin',
    does: ['edge.connect', 'edge.connectText', 'edge.connectLayout', 'edge.rewire', 'edge.disconnect'],
    targets: ({ links }) => [...new Set(links.map((l) => l.to))],
    async run({ links }, ctx) {
      // Checked before anything is written: a refused strength must not leave a line behind that the model hears failed.
      for (const link of links) {
        if (!('disconnect' in link) && link.strength !== undefined && !hasStrength(ctx, link.to, link.role))
          throw new KernelError(
            'invalid',
            `Nothing changed: only init and control lines into a made picture have a strength; ${link.role} has none.`,
          )
        if (!('disconnect' in link) && link.join !== undefined && link.role !== PROMPT)
          throw new KernelError('invalid', `Nothing changed: only prompt lines have a join; ${link.role} has none.`)
        if (!('disconnect' in link) && link.layout && link.role !== 'control')
          throw new KernelError('invalid', `Nothing changed: ${NO_LAYOUT}`)
      }
      return eachWithLinks(ctx, links, (link, replacement, affected) => {
        const [from, to] = [handleOf(ctx, link.from), handleOf(ctx, link.to)]
        const doc = ctx.session.bus.document
        const lines = Object.values(doc.edges).flatMap((edge) => {
          const role = sockets.find((r) => r === edge.to.port)
          return edge.from.node === link.from && edge.to.node === link.to && role ? [{ edge, role }] : []
        })
        if ('disconnect' in link) {
          if (!lines.length) throw new KernelError('invalid', `${from} does not feed ${to}.`)
          for (const { edge, role } of lines) {
            write(ctx, 'edge.disconnect', { id: edge.id }, [link.from, link.to])
            if (role === PROMPT) affected.add(link.from)
          }
          return `${from} no longer feeds ${to}.`
        }
        const { role, strength, join, layout } = link
        let fed = `${from} feeds ${to} as ${role}`
        const line = lines[0]
        if (line?.role !== role) {
          const blocker = connectBlocker(doc, link.from, link.to, role, catalog(personOf(ctx)), line?.edge.id)
          if (blocker) throw new KernelError('invalid', `${from} cannot feed ${to} as ${role}: ${blocker}`)
          const taken = replacedLine(doc, link.to, role, line?.edge.id)
          const replace = taken ? { replace: taken.id } : {}
          // The line moved or replaced arrives at `to`, and was seen there even when `from` was read before it was drawn.
          const seen = { lines: [link.to] }
          if (line)
            write(ctx, 'edge.rewire', { id: line.edge.id, to: { node: link.to, port: role }, ...replace }, [link.from, link.to], seen)
          else if (role === PROMPT) {
            const args = { from: link.from, to: link.to, mode: join ?? NEW_TEXT_MODE, ...replace }
            write(ctx, 'edge.connectText', args, [link.from, link.to], seen)
          } else if (role === 'control') {
            write(ctx, 'edge.connectLayout', { from: link.from, to: link.to, ...replace }, [link.from, link.to], seen)
          } else {
            const ends = { from: { node: link.from, port: OUT }, to: { node: link.to, port: role } }
            write(ctx, 'edge.connect', { ...ends, ...replace }, [link.from, link.to], seen)
          }
          if (taken) fed += `, ${replacement(taken, link.from)}`
          else if (role === PROMPT) affected.add(link.from)
        }
        if (role === PROMPT) {
          const { text } = textOf(ctx, link.from)
          const mode = storedTextMode(ctx.session.bus.document.nodes[link.to])
          if (join !== undefined && join !== mode) write(ctx, 'node.setParams', { id: link.to, params: { textMode: join } }, [link.to])
          return `${fed}, ${promptJoin(text, join ?? mode)}.`
        }
        if (layout) {
          const { control } = withLayout(pictureOf(ctx, link.to).recipe!, layout)
          write(ctx, 'image.setRecipe', { id: link.to, recipe: { control } }, [link.to])
          fed += `, as a ${layout === 'map' ? 'depth map' : 'picture to read the depth of'}`
        }
        if (strength === undefined) return `${fed}.`
        try {
          setStrength(ctx, link.to, role, strength)
        } catch (error) {
          // The line is in place by now, which the model must hear even when this is the call's first link.
          if (!(error instanceof KernelError)) throw error
          throw new KernelError(error.code, `${fed}, but its strength was not set: ${told(error)}`)
        }
        return `${fed}, strength ${strength}.`
      })
    },
  }

  const hasStrength = (ctx: ToolContext, id: string, role: Socket) =>
    (role === 'init' || role === 'control') && pictureOf(ctx, id).recipe !== null

  function setStrength(ctx: ToolContext, id: string, role: Socket, strength: number): void {
    const { control } = pictureOf(ctx, id).recipe!
    write(ctx, 'image.setRecipe', { id, recipe: role === 'init' ? { strength } : { control: { ...control, strength } } }, [id])
  }

  /** The text `id`, or an error naming its handle when it is none. */
  function textOf(ctx: ToolContext, id: string): TextParams {
    const node = ctx.session.bus.document.nodes[id]
    if (node?.type !== TEXT) throw new KernelError('invalid', `${handleOf(ctx, id)} is not a text.`)
    const t = readText(node)
    if (!t) throw new KernelError('invalid', `${handleOf(ctx, id)} is a text card whose fields cannot be read.`)
    return t
  }

  const editTexts: ToolDef<z.infer<typeof textsInput>> = {
    name: 'edit_texts',
    title: '写提示词片段',
    description:
      'Adds or edits a text (提示词片段). Changing its words affects every picture it feeds. To change a shared style for one picture only, connect a separate text to it. Prompt lines join after (default), before or replace. Each {prompt} inserts the picture’s own prompt instead, except on legacy lines without a join. Use connect to change a join or disconnect. Nothing runs until generate.',
    effect: 'edit',
    input: textsInput,
    source: 'builtin',
    does: ['node.create', 'node.setParams'],
    targets: ({ texts }) => texts.flatMap((t) => ('item' in t ? [t.item] : (t.feeds ?? []))),
    would({ texts }, ctx) {
      const added = texts.filter((t) => !('item' in t))
      return {
        changes: texts.flatMap((t) => {
          if (!('item' in t)) return []
          textOf(ctx, t.item)
          return [paramsSet(ctx, t.item, given({ text: t.text, name: t.name }))]
        }),
        rest: added.length ? { texts: added } : {},
      }
    },
    async run({ texts }, ctx) {
      return eachWithLinks(ctx, texts, (op, replacement, affected) => {
        if ('item' in op) {
          const was = textOf(ctx, op.item)
          const params = given({ text: op.text, name: op.name })
          const changed = Object.keys(params).filter((key) => params[key as keyof typeof params] !== was[key as keyof TextParams])
          if (!changed.length) return `${handleOf(ctx, op.item)}: already so.`
          write(ctx, 'node.setParams', { id: op.item, params }, [op.item])
          if (changed.includes('text')) affected.add(op.item)
          return `${handleOf(ctx, op.item)}: set ${changed.join(', ')}.`
        }
        const feeds = op.feeds ?? []
        const doc = ctx.session.bus.document
        const params: TextParams = { name: op.name ?? nextTextName(doc), text: op.create }
        const fed = bounds(feeds.map((id) => nodeRect(doc.nodes[id]!, pictureOf(ctx, id))))
        // Centre the visible words beside the prompt ports, reserving the room they can grow into below.
        const middle = fed && {
          x: fed.x - 120 - TEXT_ROOM.w / 2,
          y: fed.y + fed.h / 2 + (TEXT_ROOM.h - textBox(params.text).h) / 2,
        }
        const position = middle ? placeAround([TEXT_ROOM], middle, cardRects(doc))[0]! : place(ctx, [TEXT_ROOM], undefined)[0]!
        // Each line is checked on the canvas as it will be, with the new text and the lines before it in place.
        let ahead: ProjectDocument = { ...doc, nodes: { ...doc.nodes, new: { id: 'new', type: TEXT, position, params } } }
        const replaced: EdgeRecord[] = []
        const edges = feeds.map((to) => {
          const blocker = connectBlocker(ahead, 'new', to, PROMPT, catalog(personOf(ctx)))
          if (blocker) throw new KernelError('invalid', `No text added: it cannot feed ${handleOf(ctx, to)}: ${blocker}`)
          // The text there is one on the canvas: this one feeding `to` twice is refused above.
          const taken = replacedLine(ahead, to, PROMPT)
          const edge = { id: `new-${to}`, from: { node: 'new', port: TEXT_OUT }, to: { node: to, port: PROMPT } }
          ahead = { ...ahead, edges: { ...without(ahead.edges, taken?.id), [edge.id]: edge } }
          const line = { from: 'new', to, port: PROMPT, fromPort: TEXT_OUT, mode: NEW_TEXT_MODE }
          if (!taken) return line
          replaced.push(taken)
          return { ...line, replace: taken.id }
        })
        const nodes = [{ key: 'new', type: TEXT, position, params }]
        const { ids } = write(ctx, 'canvas.paste', { nodes, edges }, feeds) as { ids: string[] }
        ctx.handles.saw(ids, ctx.session.bus)
        const made = handleOf(ctx, ids[0]!)
        const described = feeds.length
          ? `, ${promptJoin(params.text, NEW_TEXT_MODE, `the prompt of ${feeds.map((id) => handleOf(ctx, id)).join(', ')}`)}`
          : ''
        const changes = replaced.map((edge) => `, ${replacement(edge, ids[0]!)}`).join('')
        return `Added ${made} "${params.name}"${described}${changes}.`
      })
    },
  }

  const arrange: ToolDef<z.infer<typeof arrangeInput>> = {
    name: 'arrange',
    title: '整理',
    description:
      'Tidies, moves, aligns or spaces out pictures, groups them into a named frame, or renames one picture or frame. What is given is done in that order.',
    effect: 'edit',
    input: arrangeInput,
    source: 'builtin',
    does: ['node.move', 'node.create', 'node.setParams'],
    targets: ({ items }) => items,
    would: ({ rename, ...rest }, ctx) => ({
      changes: rename === undefined ? [] : [paramsSet(ctx, rest.items[0]!, { name: rename })],
      rest,
    }),
    async run({ items, tidy, move, align, distribute, frame, rename }, ctx) {
      if (!tidy && !move && !align && !distribute && !frame && rename === undefined)
        throw new KernelError('invalid', 'Say what to do: tidy, move, align, distribute, frame or rename.')
      const doc = ctx.session.bus.document
      if (rename !== undefined && items.length !== 1) throw new KernelError('invalid', 'rename takes one item.')
      if (distribute && items.length < 3) throw new KernelError('invalid', 'distribute takes three or more pictures.')
      const frames = items.filter((id) => readFrame(doc.nodes[id]))
      if (frames.length && (move || align || distribute || frame))
        throw new KernelError('invalid', `${frames.map((id) => handleOf(ctx, id)).join(', ')}: a frame can only be tidied or renamed here.`)
      const done: string[] = []
      let hint = ''
      const rects = () =>
        items.flatMap((id) => {
          const node = ctx.session.bus.document.nodes[id]
          const p = readImage(node)
          return node && p ? [{ id, rect: nodeRect(node, p) }] : []
        })
      const moveTo = (moves: { id: string; position: { x: number; y: number } }[], what: string) => {
        if (moves.length) write(ctx, 'node.move', { moves }, items, { places: true })
        done.push(what)
      }
      for (const id of items) if (!frames.includes(id)) pictureOf(ctx, id)
      if (tidy) {
        // As the page picks what to tidy: one frame's pictures, as its bar's 整理画框 does, else the items, as ⇧T does.
        const lone = frames.length === 1 && items.length === 1 ? frames[0] : undefined
        const moves = tidyMoves(doc, lone === undefined ? { ids: items } : { frame: lone })
        if (!moves)
          throw new KernelError(
            'refused',
            'Not tidied: it would move pictures into or out of a frame. A frame too small to hold its pictures tidied must be made larger first.',
          )
        // What a frame carries along is read with the frame: no read tool lists it all, and the bus refuses the move
        // if the person changed any of it since the agent read the items.
        moveTo(moves, moves.length ? 'tidied' : 'already tidy')
      }
      if (move) {
        const box = bounds(rects().map((r) => r.rect))!
        moveTo(
          rects().map(({ id, rect }) => ({ id, position: { x: rect.x - box.x + move.x, y: rect.y - box.y + move.y } })),
          `picture bounds moved to (${move.x}, ${move.y})`,
        )
      }
      if (align) moveTo(aligned(rects(), align), `aligned ${align}`)
      if (distribute) moveTo(distributed(rects(), distribute === 'horizontal' ? 'x' : 'y'), `spaced out ${distribute}ly`)
      if (frame) {
        const around = frameAroundCards(
          items.flatMap((id) => ctx.session.bus.document.nodes[id] ?? []),
          frame,
        )!
        const { id } = write(ctx, 'node.create', { type: FRAME, ...around }, items, { places: true }) as { id: string }
        ctx.handles.saw([id], ctx.session.bus)
        const box = frameBox(ctx.session.bus.document.nodes[id]!, around.params)
        done.push(`grouped into ${handleOf(ctx, id)} "${frame}" at ${boxText(box)}`)
        hint = frameHint(ctx, id, box)
      }
      if (rename !== undefined) {
        write(ctx, 'node.setParams', { id: items[0], params: { name: rename } }, items)
        done.push(`renamed to "${rename}"`)
      }
      return { text: `${items.map((id) => handleOf(ctx, id)).join(', ')}: ${done.join(', ')}.${hint}` }
    },
  }

  const setLiked: ToolDef<{ items: string[]; liked: boolean }> = {
    name: 'set_liked',
    title: '标记喜欢',
    description: 'Likes or unlikes the result each picture shows now: what comparing, filtering and exporting keep to.',
    effect: 'edit',
    input: z.object({ items: asked('', pictures), liked: asked('喜欢', z.boolean()) }),
    source: 'builtin',
    does: ['image.like'],
    targets: ({ items }) => items,
    async run({ items, liked }, ctx) {
      const empty = items.filter((id) => !currentResult(pictureOf(ctx, id)))
      if (empty.length) throw new KernelError('invalid', `${empty.map((id) => handleOf(ctx, id)).join(', ')}: nothing made yet to like.`)
      write(ctx, 'image.like', { items: items.map((id) => ({ id, index: pictureOf(ctx, id).current })), liked }, items)
      return { text: `${liked ? 'Liked' : 'Unliked'} ${items.map((id) => handleOf(ctx, id)).join(', ')}.` }
    },
  }

  const editSteps: ToolDef<z.infer<typeof stepsInput>> = {
    name: 'edit_steps',
    title: '修改编辑步骤',
    description:
      'Adds, changes, turns on or off, or removes the edit steps a picture goes through after it is made, of the kinds plugins offer (the built-in ones redraw a painted area, extend, crop, upscale and tone). Each reads the output of the step before; generate with what: steps runs those out of date.',
    effect: 'edit',
    input: stepsInput,
    source: 'builtin',
    does: ['image.setSteps', 'image.putStep'],
    words: () => stepWords(offered()),
    targets: ({ item }) => [item],
    async run({ item, ops }, ctx) {
      const steps = stepsOf(pictureOf(ctx, item))
      const at = (position: number) => {
        if (position > steps.length) throw new KernelError('invalid', `${handleOf(ctx, item)} has ${steps.length} steps, not ${position}.`)
        return position - 1
      }
      const kinds = offered()
      for (const op of ops) {
        if ('add' in op) {
          const index = op.at === undefined ? steps.length : Math.min(op.at - 1, steps.length)
          const kind = contributionNamed(op.add, notRetired(kinds))
          const added = { id: newId(), on: true, kind: kindOf(kind), version: kind.data.version, settings: kind.data.defaults }
          steps.splice(index, 0, changedStep(added, kind, op.settings, index + 1))
        } else if ('change' in op) {
          const index = at(op.change)
          let step = steps[index]!
          const kind = kinds.find((c) => kindOf(c) === step.kind)
          if (op.settings && kind && step.version !== kind.data.version) {
            const current = await options.currentSettings(step, kind)
            ctx.signal.throwIfAborted()
            if ('blocker' in current)
              throw new KernelError('unavailable', `Step ${op.change} (${step.kind}): ${current.blocker}`, { detail: current.detail })
            step = { ...step, version: kind.data.version, settings: current.settings }
          }
          const changed = changedStep(step, kind, op.settings, op.change)
          steps[index] = op.on === undefined ? changed : { ...changed, on: op.on }
        } else steps.splice(at(op.remove), 1)
      }
      write(ctx, 'image.setSteps', { id: item, steps }, [item])
      const listed = steps.map((s, i) => `${i + 1} ${s.kind}${s.on ? '' : ' (off)'}`)
      return { text: `${handleOf(ctx, item)} steps: ${listed.join(', ') || 'none'}.` }
    },
  }

  const deleteItems: ToolDef<{ items: string[] }> = {
    name: 'delete_items',
    title: '删除',
    description:
      'Deletes pictures, frames or texts, with the lines into and out of them. Undo brings them back. The person may be asked first.',
    effect: 'destructive',
    input: z.object({ items: asked('', z.array(z.union([picture, handle('f'), text])).min(1)) }),
    source: 'builtin',
    does: ['node.delete'],
    targets: ({ items }) => items,
    acts({ items }, { session, account }) {
      const person = session.stepAccount(account).account
      const theirs =
        person === undefined ? [] : othersPictures(session.bus.document, { command: 'node.delete', args: { ids: items } }, person)
      return [{ does: 'node.delete', known: [takesFrom(theirs)] }]
    },
    async run({ items }, ctx) {
      const named = items.map((id) => handleOf(ctx, id))
      write(ctx, 'node.delete', { ids: items }, items, { grant: ctx.grant('node.delete') })
      return { text: `Deleted ${named.join(', ')}.` }
    },
  }

  const show: ToolDef<{ items: string[]; compare: boolean; recommend?: boolean }> = {
    name: 'show',
    title: '展示',
    description:
      'Focus pictures, compare 2–4 side by side, or recommend one reviewed candidate with items:[its handle], recommend:true. Only followers move automatically.',
    effect: 'read',
    input: z.object({
      items: pictures,
      compare: z.boolean().default(false),
      recommend: z
        .boolean()
        .optional()
        .describe('In Auto, focus one winner after seeing all alternative previews. Keeps other cards and does not change personal likes.'),
    }),
    source: 'builtin',
    does: ['page.fitSelection', 'page.compare'],
    async run({ items, compare, recommend }, ctx) {
      if (compare && (items.length < 2 || items.length > 4)) throw new KernelError('invalid', 'compare takes 2 to 4 pictures.')
      if (recommend) {
        if (items.length !== 1 || compare || !ctx.comparison)
          throw new KernelError('invalid', 'Recommend one candidate in the built-in agent.')
        ctx.comparison.recommend(ctx.session, items[0]!)
      }
      sendView(
        ctx,
        views,
        recommend ? '推荐候选图' : compare ? '对比图片' : '展示图片',
        compare ? { kind: 'compare', nodes: items } : { kind: 'focus', nodes: items, ...(recommend && { recommend: true }) },
        false,
      )
      return { text: `Sent ${items.length} pictures to the person's page. They open only if the person follows you or presses the hint.` }
    },
  }

  return [
    createPictures,
    editRecipes,
    editStudio,
    editLayers,
    exportLayers(options),
    exportStudio(options),
    drawControl,
    connect,
    editTexts,
    arrange,
    setLiked,
    editSteps,
    deleteItems,
    show,
  ]
}
