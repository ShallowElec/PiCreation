/**
 * A card holds its recipe and a stack of results, selecting one to show. Each result references media by content
 * and may record how it was made. Two cards using the same file need not share a recipe, selection or edit history.
 * Edges feed one picture into another as a reference, the picture to redraw, the layout to follow, or the frame a video
 * starts or ends on.
 */
import { equal, type EdgeRecord, type NodeRecord, type ProjectDocument } from '@picreation/core'
import type {
  BackendCatalog,
  Capability,
  Choice,
  Cost,
  EditStepContribution,
  MediaKind,
  ModelChoice,
  ModelRef,
  ModelSetting,
  SelectionWay,
} from '@picreation/plugin-api'
import { studioDataSchema } from '@picreation/plugin-api'
import type { FieldTitles } from '@picreation/plugin-api/issues'
import { QUALITY_LEVEL_IDS, qualityLevel, type QualityLevel } from '@picreation/plugin-api/quality'
import { z } from 'zod'
import type { BackendInfo, BackendModel, BackendSummary, Offers } from './api'
import { creativePlan, drawingAdapter, type CreativeSource } from './creativePlan'
import { drawingSchema } from './drawing'
import { creationSchema } from './regions'
import {
  cleanStudioMedia,
  extrasSchema,
  layersSchema,
  trackingSchema,
  studioSize,
  studioSchema,
  studioOutput,
  studioProblem,
  studioNeedsPrompt,
  type Studio,
} from './studio'
import { readFrame } from './frame'
import { cardRoom } from './layout'
import { kindOf, mediaAssetSchema, mediaKinds } from './media'
import { costsNothing } from './models'
import { isPictureAsset, mediaKindOf, MESH_ID, SOURCE_ID } from './mediaId'
import { filmId, filmPlace } from './film'
import { onCanvas } from './nodeTypes'
import { cardSettings, settingName, settingsNamed, shotAt, type SettingRef, type ShotSetting } from './shotPlaces'
import { readsNoChinese, sentRecipe } from './promptLanguage'
import { shotWords, withAvoided, withSettings } from './shotWords'
import { chain, costSchema, outputSchema, runsOf, shown, stepSchema, stepsOf, type Link, type StepResult } from './steps'
import { composePrompt, readText, replacesOwn, TEXT_MODES, type TextMode, type TextParams } from './text'

export const IMAGE = 'image'
/** The port a picture leaves by; the port it arrives at is its role. */
export const OUT = 'image'

export const roles = ['reference', 'init', 'control', 'first', 'last'] as const
export type Role = (typeof roles)[number]
export const roleName: Record<Role, string> = { reference: '参考', init: '底图', control: '构图', first: '首帧', last: '尾帧' }
/** The port a picture takes a text node's words at, which join its own prompt as the picture's `textMode` says. */
export const PROMPT = 'prompt'
/** What a line arriving at a picture does there: feed it a picture in a role, or its description. */
export const sockets = [...roles, PROMPT] as const
export type Socket = (typeof sockets)[number]
/** A picture can be redrawn from one picture and follow one layout, a video start and end on one each; references are many. */
const singleRoles: ReadonlySet<string> = new Set<Role>(['init', 'control', 'first', 'last'])

/** Only pictures reserve these ports; another node type can use the same names differently. */
export const singleInput = (node: NodeRecord, port: string): boolean => node.type === IMAGE && (port === PROMPT || singleRoles.has(port))

/**
 * The inputs a picture takes by what it makes, in the order its sockets show top to bottom. A reference keeps its
 * place in both, so a line to one does not move when the picture turns into a video.
 */
export const rolesFor = (output: MediaKind): readonly Role[] =>
  output === 'image' ? ['reference', 'init', 'control'] : output === 'video' ? ['reference', 'first', 'last'] : []

/** The ports a picture shows by what it makes, top to bottom: its roles, then its description, which every output takes. */
export const socketsFor = (output: MediaKind): readonly Socket[] => [...rolesFor(output), PROMPT]

/** What a model needs to be able to do for each input. */
const roleNeeds: Record<Role, Capability> = {
  reference: 'references',
  init: 'image-to-image',
  control: 'control',
  first: 'image-to-video',
  last: 'last-frame',
}

/** What a model has to be able to do to make each kind of output. */
const makers: Record<MediaKind, Capability[]> = {
  image: ['text-to-image', 'image-to-image'],
  video: ['text-to-video', 'image-to-video'],
  audio: ['text-to-audio'],
}

/**
 * What a recipe is fitted to and checked against: one backend's catalog, or the page's view of them all (`BackendInfo`),
 * where each model says the backend it is listed for and what it can do, and each backend what it offers.
 */
export type Offering =
  (Pick<BackendCatalog, 'capabilities' | 'local' | 'cloud'> & Offers & { models: (ModelChoice & { backend?: string })[] }) | AllOffered

/** Every backend's models, each with the backend it is listed for and what it can do, and what each backend offers. */
type AllOffered = {
  models: (ModelChoice & { backend: string; capabilities: Capability[] })[]
  /** A backend of a remote machine says which, by id, and a cloud platform's that it is one. */
  backends: {
    id: string
    name?: string
    offers: Offers
    machine?: string
    cloud?: boolean
    local?: true
    plugin?: string
    machineOffline?: true
  }[]
}

/**
 * No models at all, where what is worked out has to follow from the document alone. Nothing says then that a model takes no
 * length, and a video that is yet to be made is as long as its recipe asks for.
 */
export const NOTHING_OFFERED: Offering = { models: [], backends: [] }

/** What tells what a model can do: one backend's catalog, or every backend's models with their capabilities. */
type Catalog = Pick<BackendCatalog, 'models' | 'capabilities'> | AllOffered

/** How `model` is shown a selection to do `task`, when it is one that takes no mask for it (`ModelChoice.selection`). */
export const shownFor = (model: Pick<ModelChoice, 'selection'> | undefined, task: Capability): SelectionWay | undefined =>
  task === 'inpaint' ? model?.selection?.redraw : task === 'erase' ? model?.selection?.erase : undefined

/**
 * Whether an edit from words on `model` takes a selection as a hint alone, and so may change what is round it too: with
 * a model that is shown one. Any other's result is held to it.
 */
export const hintsAt = (model: Pick<ModelChoice, 'selection'> | undefined): boolean => !!model?.selection?.redraw

/**
 * Whether a step of `fields` set to `settings` redraws on a model that takes no mask: the one it names, or else its
 * picture's `own`. `find` gives a model by its id, where it runs.
 */
export function takesNoMask(
  fields: EditStepContribution['settings'],
  settings: Record<string, unknown>,
  own: string | undefined,
  find: (id: string) => Pick<ModelChoice, 'selection'> | undefined,
): boolean {
  const names = Object.entries(fields).find(([, f]) => f.type === 'model')?.[0]
  const id = (names !== undefined && settings[names]) || own
  return typeof id === 'string' && !!shownFor(find(id), 'inpaint')
}

/** What a model can do: its own capabilities, or its backend's, and what an edit from words does where it is shown a selection. */
export function capabilitiesOf(catalog: Catalog, model: string): Capability[] {
  const found = catalog.models.find((m) => m.id === model)
  const own = found?.capabilities ?? ('capabilities' in catalog ? catalog.capabilities : [])
  if (!own.includes('instruct-edit')) return own
  return [...own, ...(['inpaint', 'erase'] as const).filter((task) => !own.includes(task) && shownFor(found, task))]
}

/** Whether a model can make `output`. */
export const canMake = (catalog: Catalog, model: string, output: MediaKind): boolean =>
  capabilitiesOf(catalog, model).some((c) => makers[output].includes(c))

/** A workflow can advertise an output without wiring a prompt, or with mandatory picture slots. Check one offer at a time. */
export const canMakeFromText = (model: ModelChoice, output: MediaKind): boolean =>
  !!model.capabilities?.includes(`text-to-${output}`) &&
  (model.takes?.includes(PROMPT) ?? true) &&
  !model.imageInputs?.references &&
  !model.imageInputs?.required?.some((role) => rolesFor(output).includes(role))

const hex = (digits: number) => z.string().regex(new RegExp(`^[0-9a-f]{${digits}}$`))

/**
 * A model, LoRA or VAE an imported recipe names, with the hashes its file gave to tell which file it is. `alternates`
 * are the model library's ids of the same model in other formats, such as a checkpoint's diffusers folder
 * (`sha256:<folder identity>`): any of them answers for it. `backend` marks a model an importer named by the id a
 * backend lists it by (`ImportedSettings.model`), which `name` is, while that backend does not list it: what it lacks
 * is set up in the 引擎与平台, such as the engine itself or a workflow's node packs, and is never a file to download.
 * `title` is what such a model goes by on the page, such as its workflow's file name, since `name` is an id.
 */
export const modelRefSchema = z.object({
  kind: z.enum(['model', 'lora', 'vae']),
  name: z.string(),
  sha256: hex(64).optional(),
  autov2: hex(10).optional(),
  autov3: hex(12).optional(),
  blake3: hex(64).optional(),
  family: z.string().optional(),
  strength: z.number().optional(),
  alternates: z.array(z.string()).optional(),
  backend: z.string().optional(),
  title: z.string().optional(),
}) satisfies z.ZodType<ModelRef>
export type RecipeRef = z.infer<typeof modelRefSchema>

const STEP_RANGE = { min: 1, max: 200 }
const CFG_RANGE = { min: 0, max: 30 }
const SIDE_RANGE = { min: 64, max: 4096 }

export const recipeSchema = z.object({
  /** What a run makes. Recipes from before videos read as pictures. */
  output: z.enum(mediaKinds).default('image'),
  /** Only an explicitly prepared dialogue card may speak its prompt, and only where its voice was selected. */
  speech: z.strictObject({ backend: z.string().min(1), plugin: z.string().min(1) }).optional(),
  prompt: z.string(),
  negative: z.string(),
  model: z.string(),
  tier: z.string(),
  loras: z.array(z.object({ id: z.string(), strength: z.number() })),
  sampler: z.string(),
  scheduler: z.string(),
  /** The VAE that turns the latent into pixels: one the backend lists, or '' for the model's own. */
  vae: z.string(),
  steps: z.int().min(STEP_RANGE.min).max(STEP_RANGE.max),
  cfg: z.number().min(CFG_RANGE.min).max(CFG_RANGE.max),
  /** How the noise schedule leans toward the start; flow models such as MOSS-Image use about 5. */
  shift: z.number().min(0).max(20),
  /** `null` draws a new seed for every run. */
  seed: z
    .int()
    .min(0)
    .max(2 ** 32 - 1)
    .nullable(),
  width: z.int().min(SIDE_RANGE.min).max(SIDE_RANGE.max),
  height: z.int().min(SIDE_RANGE.min).max(SIDE_RANGE.max),
  count: z.int().min(1).max(4),
  /** For video: how long, in seconds, and frames per second. */
  duration: z.number().min(1).max(60).default(5),
  fps: z.int().min(1).max(60).default(24),
  /** How far a redraw may move from its input picture, 0–1. */
  strength: z.number().min(0).max(1),
  /**
   * How a layout input steers the picture: which control adapter ('' for the backend's first), which kind of control
   * image it follows, how strongly, and over which share of the steps. `from` is what the input is: a `picture`, such as
   * a photo, whose depth is read first (`readsDepth`), or the `map` already, as in a recipe that does not say.
   */
  control: z.object({
    adapter: z.string(),
    kind: z.string(),
    from: z.enum(['picture', 'map']).optional(),
    strength: z.number().min(0).max(10),
    start: z.number().min(0).max(1),
    end: z.number().min(0).max(1),
  }),
  /** The models an imported recipe names that no backend here offers yet, by hash where its file gave one. */
  refs: z.array(modelRefSchema).default([]),
  /**
   * The values of the fields plugins add to the recipe (their `recipeFields`), by plugin id and field id. Kept while a
   * plugin is off or missing, so turning it on again finds them.
   */
  plugins: z.record(z.string(), z.record(z.string(), z.json())).optional(),
  /** Editable design, independent of the model and engine used to render it. */
  creation: creationSchema.optional(),
  /**
   * Of the values in `plugins` set for a model's own fields (`ModelChoice.fields`), the model and the field's title each
   * was set for, by plugin id and field id: a value whose field that model has since dropped is named by it (modelFields.ts).
   */
  modelFields: z.record(z.string(), z.record(z.string(), z.object({ model: z.string(), title: z.string() }))).optional(),
  /**
   * The words a run sends, as it composes them (`runRecipe`), in English for a model that reads no Chinese, each beside
   * what it is of: words changed since, by whoever it was, no longer match, and go out as they are (`sentRecipe`).
   */
  english: z.array(z.strictObject({ of: z.string(), text: z.string() })).optional(),
  /**
   * The file the recipe's model came from, kept while the recipe keeps the model an importer named for it: a dropped
   * workflow's JSON or the picture that carried one, by asset, with the model and the plugin whose importer read it. The
   * project holds the file, so the model can be read from it again wherever the project goes.
   */
  source: z.object({ model: z.string(), plugin: z.string(), asset: z.string().regex(SOURCE_ID) }).optional(),
})
export type Recipe = z.infer<typeof recipeSchema>

/** Whether a run of `recipe` follows the depth read from its layout input, rather than that input as it is. */
export const readsDepth = ({ control }: Pick<Recipe, 'control'>): boolean => control.kind === 'depth' && control.from === 'picture'

/**
 * `recipe` with its layout input taken for `from`, as a line drawn into its free layout port is for a picture. One that
 * does not say takes it for a map, so a recipe put back on that reads as it did before.
 */
export function withLayout(recipe: Recipe, from: 'picture' | 'map' = 'picture'): Recipe {
  const { from: _was, ...control } = recipe.control
  return { ...recipe, control: from === 'picture' ? { ...control, from } : control }
}

/** The recipe's fields by the names the inspector shows, so that a recipe that does not fit says where in those words. */
export const RECIPE_TITLES = {
  output: '类型',
  speech: { title: '配音', fields: { backend: '运行位置', plugin: '插件' } },
  prompt: '提示词',
  negative: '反向提示词',
  english: { title: '英文提示词', fields: { of: '原文', text: '译文' } },
  model: '模型',
  tier: '质量',
  loras: { title: 'LoRA', fields: { id: '模型', strength: '权重' } },
  sampler: '采样器',
  scheduler: '调度器',
  vae: 'VAE',
  steps: '步数',
  cfg: 'CFG',
  shift: '偏移',
  seed: '种子',
  width: '宽度',
  height: '高度',
  count: '数量',
  duration: '时长',
  fps: '帧率',
  strength: '重绘幅度',
  control: {
    title: 'ControlNet',
    fields: { adapter: '模型', kind: '控制类型', from: '输入图片', strength: '构图权重', start: '介入时机', end: '终止时机' },
  },
  refs: '缺少的模型',
  plugins: '插件参数',
  creation: '创作设置',
  modelFields: '模型参数',
  source: { title: '来源文件', fields: { model: '模型', plugin: '插件', asset: '文件' } },
} satisfies FieldTitles & Record<keyof Recipe, FieldTitles[string]>

/**
 * The four 质量 levels, lowest first, by their ids (`QUALITY_LEVEL_IDS`) and names. Backends name one level differently
 * (a platform's turbo is an engine's low, or its own `fast`), so a level, not a tier id, is what is the same across models.
 */
export const QUALITY_LEVELS: readonly { id: QualityLevel; name: string }[] = [
  { id: 'turbo', name: '极速' },
  { id: 'standard', name: '标准' },
  { id: 'high', name: '高' },
  { id: 'reference', name: '最高' },
]

/**
 * The 质量 level tier `tier` of `model` is, by its name (`qualityLevel`), or undefined for a tier id no level has. Without
 * `model`, only the ids every model may use are known.
 */
export const levelOf = (tier: string, model?: Pick<ModelChoice, 'levels'>): string | undefined => {
  const id = qualityLevel(tier, model)
  return QUALITY_LEVELS.find((l) => l.id === id)?.name
}

/** Why model `model` cannot take a value of a recipe, in the words a grid's cell and a refused run of it share. */
export const unfitWords = {
  tier: (model: string, level: string) => `${model} 没有质量「${level}」`,
  size: (model: string, width: number, height: number) => `${model} 没有尺寸「${width}×${height}」`,
  /** `end` is the end of the model's range that `steps` is past. */
  steps: (model: string, steps: number, end: number) =>
    steps > end ? `「${steps} 步」超出 ${model} 的上限 ${end}` : `「${steps} 步」低于 ${model} 的下限 ${end}`,
  sampler: (model: string, sampler: string) => `${model} 没有采样器「${sampler}」`,
  lora: (lora: string) => `${lora} 不适用于这个模型`,
}

/**
 * Why `recipe`'s model cannot make it as it stands: fitting it to the model (`fitRecipe`) would change its 质量, size,
 * steps, sampler or LoRAs, as in a grid's cell the model cannot make or an imported recipe. A run is refused then, never fitted,
 * which would make another picture than its recipe says. Null when it can, and when `catalog` does not offer the model
 * for the recipe's output, which where it runs explains.
 */
export function fitBlocker(catalog: Offering, recipe: Recipe): string | null {
  const model = catalog.models.find((m) => m.id === recipe.model)
  const fitted = fitRecipe(recipe, catalog)
  if (!model || fitted.model !== recipe.model) return null
  if (fitted.tier !== recipe.tier) return unfitWords.tier(model.name, levelOf(recipe.tier, model) ?? recipe.tier)
  if (fitted.width !== recipe.width || fitted.height !== recipe.height) return unfitWords.size(model.name, recipe.width, recipe.height)
  if (fitted.steps !== recipe.steps) return unfitWords.steps(model.name, recipe.steps, fitted.steps)
  if (fitted.sampler !== recipe.sampler) return unfitWords.sampler(model.name, recipe.sampler)
  const dropped = recipe.loras.find((l) => !fitted.loras.some((f) => f.id === l.id))
  if (!dropped) return null
  return unfitWords.lora(offersFor(catalog, model.id).loras.find((c) => c.id === dropped.id)?.name ?? dropped.id)
}

const { asset } = mediaAssetSchema.shape

export const inputSchema = z.object({ role: z.enum(roles), node: z.string(), asset })
export type Input = z.infer<typeof inputSchema>

/** What made a result: the app, the backend and the plugin it comes from, the engine it ran on, and the files it used. */
const provenanceSchema = z.object({
  /** The app's version. */
  app: z.string(),
  backend: z.object({ id: z.string(), plugin: z.string(), version: z.string() }),
  /** The program that ran the models, when the backend tells it. */
  engine: z.object({ name: z.string(), version: z.string() }).optional(),
  /** The model and the LoRAs, VAE and control adapter it used that the backend lists, with each file's hash when the library knows it. */
  models: z.array(
    z.object({ kind: z.enum(['model', 'lora', 'vae', 'control']), id: z.string(), name: z.string(), sha256: z.string().optional() }),
  ),
})
export type Provenance = z.infer<typeof provenanceSchema>

const settingRef = z.strictObject({ entityId: z.string(), revisionId: z.string() })
const madeCast = settingRef.extend({ pictures: z.array(asset) })
export type MadeCast = z.infer<typeof madeCast>

/**
 * The settings a file was brought in with, or the record of a generation. Early projects did not keep the time,
 * elapsed milliseconds or provenance. A file can occur in different records, so this is never keyed by asset alone.
 */
const generationRecordSchema = z.object({
  recipe: recipeSchema,
  /**
   * The picture's own prompt, which `recipe` holds joined with the words of a text that fed the run: what
   * 用这张的参数 gives back to the picture while a text feeds it (`ownRecipe`), as the text's line joins them again.
   * None where the text's words took its place (`replacesOwn`), as it had no part in the result, or the result was
   * made before format 5.
   */
  ownPrompt: z.string().optional(),
  /** In place of `ownPrompt`, the words of the picture's shot, which it ran with as it had none of its own (`promptOf`). */
  followed: z.string().optional(),
  /** Its own negative prompt, where `recipe` holds it joined with what its settings are to be without (`cast`). */
  ownNegative: z.string().optional(),
  /**
   * The pictures it was made from. One of a setting names the setting's record as its node (`settingNode`), as no line
   * brought it.
   */
  inputs: z.array(inputSchema),
  /**
   * The people, places and things it was made with (`cardSettings`), each with its version and the pictures that had
   * then, also those its model had no room for. None in a result of a card of no shot, or made before runs took them.
   */
  cast: z.array(madeCast).optional(),
  /** Absent when the backend told none and none was sent, as a platform that draws its own. */
  seed: z.int().optional(),
  cost: costSchema.optional(),
  /** What it did not follow of `recipe`, in words for the user (plugin-api's `Made.note`). */
  note: z.string().optional(),
  at: z.int().nonnegative().optional(),
  ms: z.number().nonnegative().optional(),
  provenance: provenanceSchema.optional(),
})
export type GenerationRecord = z.infer<typeof generationRecordSchema>

/** A card's use of a file. The flat shape is also the project and recovery journal format. */
export const resultSchema = mediaAssetSchema
  .extend({
    /** The editable model stays with this preview, including when it is copied without a recipe. */
    mesh: z.string().regex(MESH_ID).optional(),
    layers: layersSchema.optional(),
    tracking: trackingSchema.optional(),
    /** Attachments are part of this result, not alternative generations. */
    extras: extrasSchema.optional(),
    studioData: studioDataSchema.optional(),
    /** The source of this particular control map, not of a replacement or an edited version. */
    drawing: drawingSchema.optional(),
    made: generationRecordSchema.optional(),
    /** Marked as liked while picking: what comparing, filtering and exporting keep to. */
    liked: z.boolean().optional(),
  })
  .refine(
    ({ mesh, asset, kind = 'image' }) => mesh === undefined || (kind !== 'audio' && mediaKindOf(asset) === kind),
    '三维模型需要图片或视频预览',
  )
export type Result = z.infer<typeof resultSchema>

/**
 * Whether a run made `result`, so that it is known when, with what or for how much. One brought in with its settings has a
 * `made` of those alone.
 */
export const ran = (result: Result): result is Result & { made: GenerationRecord } =>
  result.made !== undefined && [result.made.at, result.made.provenance, result.made.cost].some((known) => known !== undefined)

export const imageParamsSchema = z.object({
  name: z.string(),
  /** The source shot keeps its identity when its number or place in the draft changes. */
  shotId: z.string().min(1).optional(),
  /** When it came to that shot, in ms since the epoch: by it the shot's cards keep their order (`shots.ts` `cardsOf`). */
  shotSince: z.int().nonnegative().optional(),
  /**
   * Its own prompt is what its shot said last, put there as the shot left the storyboards (`shots.ts` `keptWords`): the
   * picture follows the shot again once that is back, unless somebody has written a prompt since.
   */
  lastWords: z.literal(true).optional(),
  /**
   * The settings it is made with in place of its shot's (`cardSettings`): as a card of no shot has them that was made from
   * one, and one given back what an older result was made with.
   */
  cast: z.array(settingRef).optional(),
  /** The settings, by id, that somebody took off this card alone. */
  castOut: z.array(z.string()).optional(),
  /** `null` for an imported picture, which is never run. */
  recipe: recipeSchema.nullable(),
  results: z.array(resultSchema),
  current: z.int().min(0),
  /** Width on the canvas, in world units. */
  size: z.number().positive(),
  /** The picture this one was made as a variant of. */
  from: z.string().optional(),
  /** The edits made to the current result, in order; see steps.ts. */
  steps: z
    .array(stepSchema)
    .refine((steps) => new Set(steps.map((s) => s.id)).size === steps.length, '两个步骤用了同一个 id')
    .default([]),
  /** What each step made, by step id; kept when a step is removed, so undo brings it back current. */
  outputs: z.record(z.string(), outputSchema).default({}),
  /**
   * How the words of the text feeding this picture's 文本 port join its own prompt. It is the line's, kept here as a
   * line holds nothing of its own and the port takes one line. A picture with no mode takes the text's words in place of
   * its own, as every line did before lines chose (`textModeOf`).
   */
  textMode: z.enum(TEXT_MODES).optional(),
  /** On a server, where several people edit one project: who started the picture's newest run, by account and name. */
  startedBy: z.object({ account: z.string(), name: z.string() }).optional(),
  /**
   * On a parameter grid's cell: the axes its name was built from, in order, and the LoRA a LoRA axis weighs, so the name
   * can follow those values (`cellName` in sweep.ts). A grid that replaced a word of the description records none: the
   * recipe no longer says which word it was.
   */
  gridAxes: z
    .array(
      z.union([
        z.object({ kind: z.enum(['seed', 'cfg', 'steps', 'model', 'sampler', 'quality']) }),
        z.object({ kind: z.literal('lora'), id: z.string() }),
      ]),
    )
    .optional(),
})
export type ImageParams = z.infer<typeof imageParamsSchema>
export type GridAxis = NonNullable<ImageParams['gridAxes']>[number]

/** A node's picture data, or null when the node is not an image or its params are damaged. */
export function readImage(node: NodeRecord | undefined): ImageParams | null {
  if (!node || node.type !== IMAGE) return null
  const parsed = imageParamsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

/**
 * What a new card that shows the same shot as card `p` takes of it: its name, its shot when it has one, and what is its own
 * of the settings. A variant, a
 * copy on another model, a grid's cell and a video made of it (`videoOf`) show it; one made with it as a reference or
 * with its settings (做同款) shows something else. The storyboard, the cut and the export find a shot's pictures by
 * `shotId` alone, so a card that may show something else goes without. With the `prompt` of card `p`, which may be the
 * last its shot said, the new card follows that shot again when `p` does.
 */
export const sameShot = (p: ImageParams, prompt?: string): Pick<ImageParams, 'name' | 'shotId' | 'lastWords' | 'cast' | 'castOut'> => ({
  name: p.name,
  ...(p.shotId !== undefined && { shotId: p.shotId }),
  ...(p.cast && { cast: p.cast }),
  ...(p.castOut && { castOut: p.castOut }),
  ...(p.lastWords && prompt === p.recipe?.prompt && { lastWords: p.lastWords }),
})

type Inputs = readonly { from: string; role: Socket }[]

/**
 * The picture a new card making `output` from `inputs` sets in motion: the one it starts on, the last given as its 首帧 as
 * that port keeps, else `asked`, the one 图生视频 was asked of. None when it makes a still or has neither.
 */
export const setInMotion = (output: MediaKind, inputs: Inputs, asked?: string): string | undefined =>
  output === 'video' ? (inputs.findLast(({ role }) => role === 'first')?.from ?? asked) : undefined

/** What a new card takes of the picture it sets in motion (`setInMotion`), as one of the same shot (`sameShot`). */
export function videoOf(doc: ProjectDocument, output: MediaKind, inputs: Inputs, asked?: string): Partial<ReturnType<typeof sameShot>> {
  const source = setInMotion(output, inputs, asked)
  const p = source === undefined ? null : readImage(doc.nodes[source])
  return p ? sameShot(p) : {}
}

export const currentResult = (p: ImageParams): Result | undefined => p.results[p.current]

/**
 * What a run of picture `p` makes, as its recipe says, where the picture it has does not tell: it has none yet, or one
 * made at another size or length. Its edit steps read that, so it is what they cost after the run. Undefined where the
 * picture it has tells, and for sound, which has no edit steps.
 */
export function pictureToCome(
  p: ImageParams,
): { kind: Exclude<MediaKind, 'audio'>; width: number; height: number; duration?: number; fps?: number } | undefined {
  const { recipe } = p
  if (!recipe || recipe.output === 'audio') return undefined
  const { output: kind, width, height, duration, fps } = recipe
  const had = currentResult(p)
  const asked = had?.made?.recipe ?? (had && { ...had, output: kindOf(had) })
  const media = { kind, width, height, ...(kind === 'video' ? { duration, fps } : {}) }
  const told = asked?.output === kind && Object.entries(media).every(([k, v]) => k === 'kind' || asked[k as 'width'] === v)
  return told ? undefined : media
}

/** Whether picture `p` is a video: what it shows moves, or, with nothing made yet, its recipe makes one. */
export function isVideo(p: ImageParams): boolean {
  const shown = shownResult(p)
  return shown ? kindOf(shown) === 'video' : p.recipe?.output === 'video'
}

/** The picture's edit steps in order, each with the picture it reads, its result in use and whether that is current. */
export const stepChain = (p: ImageParams): Link[] => chain(currentResult(p)?.asset ?? null, stepsOf(p), p.outputs)

/** What the picture shows, and what lines leaving it carry: the current result, or what its edit steps made of it. */
export const shownResult = (p: ImageParams): Result | StepResult | undefined => shown(currentResult(p), stepChain(p))

/** A picture's box in world units: its width is the node's size, its height follows the picture's shape. */
export function nodeRect(node: NodeRecord, p: ImageParams): { x: number; y: number; w: number; h: number } {
  const result = shownResult(p)
  const aspect = result ? result.height / result.width : p.recipe ? p.recipe.height / p.recipe.width : 0.75
  return { x: node.position.x, y: node.position.y, w: p.size, h: p.size * aspect }
}

/**
 * Where the cards on the canvas are, pictures, texts and other nodes' cards, so new ones, the page's and agents' alike,
 * are placed clear of them; a text or a note with the room it may grow into (`cardRoom`). Frames are left out, as
 * pictures are put into them, and saved views, which are not drawn.
 */
export function cardRects(doc: ProjectDocument): { x: number; y: number; w: number; h: number }[] {
  return Object.values(doc.nodes).flatMap((n) => {
    const p = readImage(n)
    if (p) return [nodeRect(n, p)]
    return readFrame(n) || !onCanvas(n.type) ? [] : [cardRoom(n)]
  })
}

/** Every card asks for its lines on every change of the document, so they are sorted by where they end once for each set. */
const byEnd = new WeakMap<ProjectDocument['edges'], ReadonlyMap<string, readonly EdgeRecord[]>>()

/** The lines that end at `node`, whatever they bring it. */
function linesTo({ edges }: ProjectDocument, node: string): readonly EdgeRecord[] {
  let lines = byEnd.get(edges)
  if (!lines) byEnd.set(edges, (lines = Map.groupBy(Object.values(edges), ({ to }) => to.node)))
  return lines.get(node) ?? []
}

/** Every edge arriving at a node, with its role. Edges whose port is not a role are not inputs. */
export function inputEdges(doc: ProjectDocument, node: string): { edge: EdgeRecord; role: Role }[] {
  return linesTo(doc, node).flatMap((edge) => {
    const role = roles.find((r) => r === edge.to.port)
    return role ? [{ edge, role }] : []
  })
}

/** The pictures a run of `node` would use now. A source with no picture yet makes the input `null`. */
export function currentInputs(doc: ProjectDocument, node: string): (Input | { role: Role; node: string; asset: null })[] {
  return inputEdges(doc, node).map(({ edge, role }) => ({ role, node: edge.from.node, asset: shownAsset(doc, edge.from.node) }))
}

/**
 * What picture `node` shows, and lines leaving it carry (`shownResult`); null for a node that is gone, not a picture, or
 * shows nothing yet.
 */
export function shownAsset(doc: ProjectDocument, node: string): string | null {
  const source = readImage(doc.nodes[node])
  const result = source && shownResult(source)
  return result ? result.asset : null
}

/**
 * How a text feeding picture node `node` joins its prompt as the picture stores it (`ImageParams.textMode`), read
 * without checking the rest; none for a line drawn before lines chose, which `composePrompt` tells apart.
 */
export const storedTextMode = (node: NodeRecord | undefined): TextMode | undefined =>
  TEXT_MODES.find((mode) => mode === node?.params['textMode'])

/** How a text feeding picture node `node` joins its prompt as people are shown it: a line drawn before lines chose replaces. */
export const textModeOf = (node: NodeRecord | undefined): TextMode => storedTextMode(node) ?? 'replace'

/** The text node that feeds picture `node`'s prompt, with the line from it and how it joins as stored; null when none does. */
export function promptSource(
  doc: ProjectDocument,
  node: string,
): { edge: EdgeRecord; text: TextParams; mode: TextMode | undefined } | null {
  for (const edge of linesTo(doc, node)) {
    if (edge.to.port !== PROMPT) continue
    const text = readText(doc.nodes[edge.from.node])
    if (text) return { edge, text, mode: storedTextMode(doc.nodes[node]) }
  }
  return null
}

/** The pictures text `text` feeds, by its lines into their 文本 ports. */
export function feedsOf(doc: ProjectDocument, text: string): string[] {
  return Object.values(doc.edges).flatMap((edge) =>
    edge.from.node === text && edge.to.port === PROMPT && readImage(doc.nodes[edge.to.node]) ? [edge.to.node] : [],
  )
}

/**
 * The prompt picture `node`, of recipe `recipe`, has before a text's words join it: its own, or, for a card of a film's
 * shot without one, the shot's words as they stand now, which it then `follows`: a change of the storyboard is one of its
 * cards. A shot that leaves the storyboards leaves its words to them as their own (`shots.ts` `keptWords`). A sound has
 * none but its own, as its shot's words are of the picture.
 */
export function promptOf(
  doc: ProjectDocument,
  node: string,
  recipe: Recipe | null | undefined = readImage(doc.nodes[node])?.recipe,
): { text: string; follows: boolean } {
  // Read without checking the rest, as cards ask on every change of the page.
  const shot = doc.nodes[node]?.params['shotId']
  const says =
    recipe && !recipe.prompt.trim() && typeof shot === 'string'
      ? shotPrompt(doc, shot, recipe.output, cardSettings(doc.nodes, doc.nodes[node]?.params))
      : undefined
  return says === undefined ? { text: recipe?.prompt ?? '', follows: false } : { text: says, follows: true }
}

/**
 * The words of shot `id` as the prompt of an `output` for it, with what its settings look like, or those of the card that
 * says them; undefined for a sound and for a shot no storyboard has.
 */
export function shotPrompt(
  doc: ProjectDocument,
  id: string | undefined,
  output: MediaKind,
  settings?: readonly ShotSetting[],
): string | undefined {
  const place = id === undefined || output === 'audio' ? undefined : shotAt(doc.nodes, id)
  return place && shotWords(place.shot, settings ?? place.settings, output)
}

/** The settings picture `node` is made with, of recipe `recipe` (`cardSettings`): none for a sound, in which nothing is seen. */
export const settingsFor = (doc: ProjectDocument, node: string, recipe: Recipe): readonly ShotSetting[] =>
  recipe.output === 'audio' ? [] : cardSettings(doc.nodes, doc.nodes[node]?.params)

/** The node a setting is as an input of a picture: its own record. */
export const settingNode = (entityId: string): string => filmId('entity', entityId)
/** Whether an input's node is a setting's record rather than a picture a line comes from. */
export const isSettingNode = (node: string): boolean => filmPlace(node)?.type === 'entity'

/** A name a card got for its shot's number, which its shot may no longer have. */
const NUMBERED = /^镜头 \d[\w.-]*$/

/**
 * What picture `p` is called wherever its name shows. One of a shot that has no name yet, or is still named by the shot's
 * number, as the cards of shots once were, goes by what the shot shows, or once that is gone by its own prompt: its badge
 * says the number the shot has now.
 */
export function cardTitle({ nodes }: Pick<ProjectDocument, 'nodes'>, p: Pick<ImageParams, 'name' | 'shotId' | 'recipe'>): string {
  if (p.shotId === undefined || (p.name !== nameFromPrompt('') && !NUMBERED.test(p.name))) return p.name
  const words = shotAt(nodes, p.shotId)?.shot.action.trim() || p.recipe?.prompt.trim()
  return words ? nameFromPrompt(words) : p.name
}

/** `cardTitle` of card `node`; undefined for one that is gone or no picture. */
export function titleAt(doc: ProjectDocument, node: string): string | undefined {
  const p = readImage(doc.nodes[node])
  return p ? cardTitle(doc, p) : undefined
}

/** What the person knows an input's node by: the name of its card, or of the setting whose picture went along. */
export const inputName = (doc: ProjectDocument, node: string): string =>
  (isSettingNode(node) ? settingName(doc.nodes, filmPlace(node)?.item ?? '') : titleAt(doc, node)) || '未命名'

/** `recipe` of picture `node` with what it says before a text's words join it as its prompt (`promptOf`). */
export const wordedRecipe = (doc: ProjectDocument, node: string, recipe: Recipe): Recipe => ({
  ...recipe,
  prompt: promptOf(doc, node, recipe).text,
})

/**
 * `recipe` as picture `node` keeps it: with no prompt of its own when that says just what its shot does, so it goes on
 * following the shot (`promptOf`).
 */
export const keptRecipe = (doc: ProjectDocument, node: string, recipe: Recipe): Recipe =>
  recipe.prompt && promptOf(doc, node, { ...recipe, prompt: '' }).text === recipe.prompt ? { ...recipe, prompt: '' } : recipe

/**
 * The recipe picture `node` runs with: `recipe`, its own, with the prompt it has or follows (`promptOf`), joined with the
 * words of the text that feeds it, if one does (`composePrompt`), and with what its `settings` look like and are to be
 * without, as far as it does not say so. The picture's own prompt stays as it is, so taking the line away leaves it alone.
 */
export function runRecipe(doc: ProjectDocument, node: string, recipe: Recipe, settings = settingsFor(doc, node, recipe)): Recipe {
  const { text } = promptOf(doc, node, recipe)
  const source = promptSource(doc, node)
  const prompt = withSettings(source ? composePrompt(text, source.text.text, source.mode) : text, settings)
  const negative = withAvoided(recipe.negative, settings)
  return prompt === recipe.prompt && negative === recipe.negative ? recipe : { ...recipe, prompt, negative }
}

/**
 * The recipe picture `node` takes back from result `made` of its own (用这张的参数), so it makes that result again: the
 * recipe the result was made with, but while a text feeds the picture, with the prompt of the picture's own that the
 * result kept (`made.ownPrompt`), which the text's words join again, or, from a result that kept none, as it was made
 * while a text's words took the place of the picture's own or before format 5, the picture's own prompt as it is; with
 * none feeding it, the prompt the run was made from. While the text's words take the place of the picture's own
 * (`replacesOwn`), its own prompt is out of sight and of what it runs with, and stays as it is. A picture that followed
 * its shot goes back to following it while the shot still says the same, and else has those words as its own.
 */
export function ownRecipe(doc: ProjectDocument, node: string, made: GenerationRecord): Recipe {
  const source = promptSource(doc, node)
  const own = readImage(doc.nodes[node])?.recipe?.prompt
  const negative = made.ownNegative ?? made.recipe.negative
  if (source && replacesOwn(source.text.text, source.mode)) return { ...made.recipe, negative, prompt: own ?? made.recipe.prompt }
  const kept = made.followed ?? made.ownPrompt
  // Without the words its settings added, which they add again.
  const alone = kept !== undefined && withSettings(kept, settingsNamed(doc.nodes, made.cast ?? [])) === made.recipe.prompt
  const prompt = (source ? (kept ?? own) : alone ? kept : undefined) ?? made.recipe.prompt
  return keptRecipe(doc, node, { ...made.recipe, negative, prompt })
}

/**
 * What of the settings is picture `node`'s own once it takes back result `made` of its own (`ownRecipe`): none where it goes
 * by those the result was made with anyway, those to take off it where its shot has them all and more, else the result's.
 * Undefined where the result tells none, which leaves the picture as it is.
 */
export function ownCast(
  doc: ProjectDocument,
  node: string,
  made: Pick<GenerationRecord, 'cast'>,
): Pick<ImageParams, 'cast' | 'castOut'> | undefined {
  if (!made.cast) return undefined
  const refs = made.cast.map(({ entityId, revisionId }) => ({ entityId, revisionId }))
  const shot = cardSettings(doc.nodes, { shotId: doc.nodes[node]?.params['shotId'] })
  const has = (list: readonly SettingRef[], ref: SettingRef) =>
    list.some((one) => one.entityId === ref.entityId && one.revisionId === ref.revisionId)
  if (!refs.every((ref) => has(shot, ref))) return { cast: refs }
  const castOut = shot.filter((ref) => !has(refs, ref)).map(({ entityId }) => entityId)
  return castOut.length ? { castOut } : {}
}

/**
 * Whether picture `node`, made with `recipe`, runs with words, its own or a text's: its model takes a prompt (`takes`), or
 * a text is wired into its 文本 port, which stays in sight so the line is not left unexplained. A workflow that marks no
 * prompt takes none, and so needs none to run.
 */
export const wordsTaken = (doc: ProjectDocument, node: string, recipe: Recipe, info: Offering): boolean =>
  (recipe.creation?.studio ? studioNeedsPrompt(recipe.creation.studio.spec.kind) : takes(info, recipe).prompt) ||
  promptSource(doc, node) !== null

/**
 * `stale-recipe`: the description or parameters changed since; `stale-inputs`: an input picture did; `stale-both`: both
 * did, which is told apart so the page can say each.
 */
export type Freshness = 'empty' | 'fresh' | 'stale-recipe' | 'stale-inputs' | 'stale-both'

/**
 * Whether making picture `node` again makes the picture it shows, as far as the page can tell: its recipe fixes the
 * seed, and the picture was made from the recipe and the inputs as they are now. The kernel then lists the picture once
 * and runs none of the edit steps current on it again (`Session`), so an estimate leaves them out.
 */
export const remakesSame = (doc: ProjectDocument, node: string): boolean => {
  const picture = readImage(doc.nodes[node])
  return (
    typeof picture?.recipe?.seed === 'number' &&
    currentResult(picture)?.made?.provenance?.backend.id !== 'colab' &&
    freshness(doc, node) === 'fresh'
  )
}

export const isStale = (f: Freshness): boolean => f === 'stale-recipe' || f === 'stale-inputs' || f === 'stale-both'

/**
 * Whether a node's current picture still matches its recipe and its inputs. It is worked out from the document, not
 * stored, so undo, redo and an upstream rerun all leave it right without bookkeeping.
 */
export function freshness(doc: ProjectDocument, node: string): Freshness {
  const p = readImage(doc.nodes[node])
  if (!p || !p.recipe) return 'fresh'
  const result = currentResult(p)
  if (!result) return 'empty'
  if (!result.made) return 'fresh'
  const made = result.made
  // One from before runs took the pictures of settings is still what its card makes, as far as it can tell.
  const settings = made.cast ? settingsFor(doc, node, p.recipe) : []
  const current = runRecipe(doc, node, p.recipe, settings)
  // Colab uses a fixed model and a separately confirmed base picture. The canvas recipe stays editable for local runs.
  let recipe: boolean
  let inputs: boolean
  if (made.provenance?.backend.id === 'colab') {
    recipe =
      current.output !== 'image' ||
      sentRecipe(current).prompt.trim() !== sentRecipe(made.recipe).prompt.trim() ||
      (current.seed !== null && current.seed !== made.seed)
    inputs = made.inputs.some((input) => input.node !== node && shownAsset(doc, input.node) !== input.asset)
  } else {
    const was = madeFrom(made.recipe, made.inputs, made.cast)
    const now = madeFrom(current, currentInputs(doc, node), settings)
    recipe = !equal(was.recipe, now.recipe)
    inputs = !equal(was.inputs, now.inputs)
  }
  return recipe && inputs ? 'stale-both' : recipe ? 'stale-recipe' : inputs ? 'stale-inputs' : 'fresh'
}

/**
 * What a picture is made from, to compare with what it was made from another time: its recipe as it runs (`runRecipe`),
 * its inputs, and the pictures of its settings, whichever its model had room for, the main one of each
 * marked, as it goes before the rest. How many a run makes is no part of any
 * one result, as asking for more next time leaves this one as it was made, and the inputs count in no order. Nor is what
 * a layout input is (`Recipe.control`) where that changes nothing, as for a line drawn and taken away again.
 */
export function madeFrom(
  recipe: Recipe,
  inputs: readonly { role: string; node: string; asset: string | null }[],
  cast: readonly { entityId: string; pictures: readonly string[] }[] = [],
) {
  const { from: _from, ...control } = recipe.control
  const read = readsDepth(recipe) && inputs.some((i) => i.role === 'control')
  return {
    recipe: { ...sentRecipe(recipe), count: 0, control: read ? recipe.control : control },
    inputs: [
      ...inputs.filter((i) => !isSettingNode(i.node)).map((i) => `${i.role}|${i.node}|${i.asset ?? ''}`),
      ...cast.flatMap(({ entityId, pictures }) => pictures.map((asset, i) => `${entityId}|${i ? '' : 'main|'}${asset}`)),
    ].sort(),
  }
}

/**
 * How picture `node`'s result shown was made, when it is older than its newest one and was made from other settings or
 * inputs than the picture runs now (`freshness`): the inspector, 流程 and the recipe file then show those rather than
 * what the picture would run, as they made the picture on screen. Undefined for one made from what the picture runs
 * now (results of one run differ only by the seed drawn, which the recipe leaves open), for one not made here, and for
 * the newest result, which the picture's own settings stay shown for, marked out of date, while it is changed.
 */
export function olderMade(doc: ProjectDocument, node: string): GenerationRecord | undefined {
  const p = readImage(doc.nodes[node])
  if (!p || p.current >= p.results.length - 1 || !isStale(freshness(doc, node))) return undefined
  return currentResult(p)?.made
}

/** What picture `node` is made from as it is now (`madeFrom`); undefined for one that is not made from a recipe. */
export function madeNow(doc: ProjectDocument, node: string): ReturnType<typeof madeFrom> | undefined {
  const p = readImage(doc.nodes[node])
  if (!p?.recipe) return undefined
  return madeFrom(runRecipe(doc, node, p.recipe), currentInputs(doc, node), settingsFor(doc, node, p.recipe))
}

export const outputName: Record<MediaKind, string> = { image: '图片', video: '视频', audio: '声音' }

/** Comparison and model selection must account for a shared prompt as well as the pictures. */
export function connectedSockets(doc: ProjectDocument, node: string): Socket[] {
  const roles: Socket[] = inputEdges(doc, node).map((e) => e.role)
  if (promptSource(doc, node)) roles.push(PROMPT)
  return roles
}

/** What a setting of a picture comes to in a run of it. */
export interface CastMember extends ShotSetting {
  /** Its pictures that go along. */
  sent: readonly string[]
  /** Those of `sent` that a run takes for it: the others a line, or a setting before it, brings already. */
  adds: readonly string[]
  /**
   * Why not all of them do: its model takes none, or no more, or the video starts from a frame, which shows them. None for
   * a model the backends do not list, which cannot run.
   */
  lacks?: 'unsupported' | 'full' | 'first-frame'
}

/** Whose pictures go first where a model takes only so many. */
const CAST_ORDER = ['character', 'place', 'prop', 'style', 'world'] as const satisfies readonly ShotSetting['kind'][]

/**
 * The settings picture `node` is made with, of recipe `recipe`, with which of their pictures go along: after those
 * its own lines bring, as many as its model takes, the main picture of each (its first) before anyone's second. The
 * one place that says so: a run, its price, the card and the storyboard, and the tools of an agent all ask here.
 */
export const castOf = (doc: ProjectDocument, node: string, recipe: Recipe, catalog: Offering): CastMember[] =>
  castAmong(
    settingsFor(doc, node, recipe),
    [...currentInputs(doc, node), ...(promptSource(doc, node) ? [{ role: PROMPT } as const] : [])],
    recipe,
    catalog,
  )

/** `castOf` a picture of `settings`, which `lines` feed already, as one still being written is told by them. */
export function castAmong(
  settings: readonly ShotSetting[],
  lines: readonly { role: Socket; asset?: string | null }[],
  { model, output }: Pick<Recipe, 'model' | 'output'>,
  catalog: Offering,
): CastMember[] {
  const taken = lines.flatMap(({ role }) => (role === PROMPT ? [] : [role]))
  const spec = modelInputs(catalog, model, output)
  // An explicit base image can already be the portrait, even where there is no reference socket.
  const slot = inputSlot(catalog, model, spec, 'reference') ?? spec.images.find((i) => i.role === 'init')
  const known = catalog.models.some((m) => m.id === model)
  const isReference = (role: Socket) => slot && role !== PROMPT && inputSlot(catalog, model, spec, role) === slot
  const brought = new Set(lines.flatMap(({ role, asset }) => (asset && isReference(role) ? [asset] : [])))
  const fits = (): boolean => {
    const next: Role[] = [...taken, 'reference']
    const count = next.filter((role) => inputSlot(catalog, model, spec, role) === slot).length
    return modelBlocker(catalog, model, next) === null && (slot?.max === undefined || count <= slot.max)
  }
  const isFramed = spec.images.some(({ role, min }) => role === 'first' && (min > 0 || taken.includes(role)))
  const cast = settings
    .toSorted((a, b) => CAST_ORDER.indexOf(a.kind) - CAST_ORDER.indexOf(b.kind))
    .map((setting) => ({ setting, sent: new Set<string>(), adds: new Set<string>() }))
  const give = ({ sent, adds }: (typeof cast)[number], asset: string) => {
    if (!known || !slot) return
    if (!brought.has(asset)) {
      // An explicit line can carry a portrait as the sole source. Never choose a source on the person's behalf.
      if (slot.role !== 'reference' || !fits()) return
      taken.push('reference')
      brought.add(asset)
      adds.add(asset)
    }
    sent.add(asset)
  }
  for (const one of cast) for (const main of one.setting.pictures.slice(0, 1)) give(one, main)
  for (const one of cast) for (const more of one.setting.pictures.slice(1)) give(one, more)
  return cast.map(({ setting, sent, adds }) => {
    const lacks =
      known && sent.size < setting.pictures.length && (slot?.role === 'reference' ? 'full' : isFramed ? 'first-frame' : 'unsupported')
    return { ...setting, sent: [...sent], adds: [...adds], ...(lacks && { lacks }) }
  })
}

/** What feeds picture `node` in a run of `recipe`: what its lines bring, and the pictures of its settings (`castOf`). */
export const runSockets = (doc: ProjectDocument, node: string, recipe: Recipe, info: Offering): Socket[] => [
  ...connectedSockets(doc, node),
  ...castOf(doc, node, recipe, info).flatMap(({ adds }) => adds.map(() => 'reference' as const)),
]

/** Why `node` cannot run now, or null when it can; `info` says whether its model takes words (`wordsTaken`). */
export const runBlocker = (doc: ProjectDocument, node: string, info: Offering): string | null =>
  wordsBlocker(doc, node, info) ?? blockerButWords(doc, node, info)

/** Why picture `node` has no words to be made from, of its own or a text's; null when it has, or its model takes none. */
export function wordsBlocker(doc: ProjectDocument, node: string, info: Offering): string | null {
  const recipe = readImage(doc.nodes[node])?.recipe
  if (!recipe || !wordsTaken(doc, node, recipe, info) || runRecipe(doc, node, recipe).prompt.trim()) return null
  const source = promptSource(doc, node)
  return source && replacesOwn(source.text.text, source.mode) ? `提示词片段「${source.text.name}」还是空的` : '还没有提示词'
}

/** Original input sizes, including the reference slots taken by shot settings rather than explicit lines. */
export function creativeInputs(doc: ProjectDocument, node: string, recipe: Recipe, info: Offering): CreativeSource[] {
  const inputs = inputEdges(doc, node).map(({ role, edge }) => creativeSource(doc, recipe, { role, node: edge.from.node }))
  for (const member of castOf(doc, node, recipe, info)) for (let i = 0; i < member.adds.length; i++) inputs.push({ role: 'reference' })
  return inputs
}

export function creativeSource(doc: ProjectDocument, recipe: Recipe, { role, node }: Pick<Input, 'role' | 'node'>): CreativeSource {
  const p = readImage(doc.nodes[node])
  const image = p && shownResult(p)
  if (!image) return { role }
  const editable = role === 'control' && 'drawing' in image && image.drawing?.kind === recipe.control.kind
  return { role, width: image.width, height: image.height, ...(editable && { editable: true }) }
}

/** Why `node` cannot run now, whether or not it has its words yet (`wordsBlocker`). */
export function blockerButWords(doc: ProjectDocument, node: string, info: Offering, alternate?: Recipe): string | null {
  const p = readImage(doc.nodes[node])
  if (!p) return '这不是图片'
  if (!p.recipe) return '导入的图片不需要生成'
  const recipe = alternate ?? p.recipe
  const { output } = recipe
  const inputs = currentInputs(doc, node)
  const nameOf = (input: { node: string }) => titleAt(doc, input.node) ?? '?'
  const misplaced = inputs.find((i) => !rolesFor(output).includes(i.role))
  if (misplaced) return `「${nameOf(misplaced)}」不能作${outputName[output]}的${roleName[misplaced.role]}：改接或断开`
  const sent = sendable(doc, inputs)
  if (typeof sent === 'string') return sent
  if (!info.models.some((m) => m.id === recipe.model)) return null
  if (recipe.speech) return speechBlocker(info, recipe)
  if (recipe.creation?.studio) return creativePlan(info, recipe, creativeInputs(doc, node, recipe, info)).problem ?? null
  const reason = inputIssue(info, recipe.model, output, runSockets(doc, node, recipe, info))
  if (reason || (!recipe.creation && !inputs.some((i) => i.role === 'control'))) return reason
  return creativePlan(info, recipe, creativeInputs(doc, node, recipe, info)).problem ?? null
}

const isPicture = <T extends { asset: string | null }>(input: T): input is T & { asset: string } =>
  input.asset !== null && isPictureAsset(input.asset)

/**
 * `inputs` as a run sends them, each a picture; or why it cannot: one whose source shows nothing yet, or something that
 * is not a picture.
 */
export function sendable<T extends { node: string; asset: string | null }>(
  doc: ProjectDocument,
  inputs: readonly T[],
): readonly (T & { asset: string })[] | string {
  if (inputs.every(isPicture)) return inputs
  const nameOf = (input: { node: string } | undefined) => (input && titleAt(doc, input.node)) ?? '?'
  const missing = inputs.find((i) => i.asset === null)
  if (missing) return `输入「${nameOf(missing)}」还没有图片`
  return `输入「${nameOf(inputs.find((i) => !isPicture(i)))}」不是图片`
}

/** True when `to` already reaches `from`, so an edge from `from` to `to` would close a loop. */
function reaches(doc: ProjectDocument, start: string, goal: string): boolean {
  const seen = new Set<string>()
  const queue = [start]
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (id === goal) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const edge of Object.values(doc.edges)) if (edge.from.node === id) queue.push(edge.to.node)
  }
  return false
}

const notAccepted: Record<Role, string> = {
  reference: '当前模型不支持参考图',
  init: '当前模型不支持底图',
  control: '当前模型没有可用的 ControlNet',
  first: '当前模型不能从图片生成视频',
  last: '当前模型不能指定尾帧',
}

/** Why `model` cannot take inputs in all of `roles`, or null when it can; control needs an adapter of its own backend. */
export function modelBlocker(catalog: Offering, model: string, roles: readonly Role[]): string | null {
  const able = capabilitiesOf(catalog, model)
  const role = roles.find((r) => !able.includes(roleNeeds[r]) || (r === 'control' && !offersFor(catalog, model).controls.length))
  if (role) return notAccepted[role]
  const limits = catalog.models.find((m) => m.id === model)?.imageInputs
  if (limits?.mode === 'source' && roles.filter((r) => r === 'init' || r === 'reference').length > 1) return '最多添加 1 张原图'
  if (limits?.maxImages !== undefined && roles.length > limits.maxImages) return `最多添加 ${limits.maxImages} 张图片`
  const most = limits?.references ?? limits?.maxReferences
  if (most !== undefined && roles.filter((r) => r === 'reference').length > most) return `最多添加 ${most} 张参考图`
  return null
}

interface ImageInput {
  role: Role
  name: string
  min: number
  max?: number
}

/** The catalog puts the selected running location first. Expose only distinct uses of a picture. */
export function modelInputs(catalog: Offering, model: string, output: MediaKind) {
  const entry = catalog.models.find((m) => m.id === model)
  const limits = entry?.imageInputs
  const capabilities = capabilitiesOf(catalog, model)
  const images: ImageInput[] = []
  for (const role of rolesFor(output)) {
    if (modelBlocker(catalog, model, [role])) continue
    if (limits?.mode === 'references' && role === 'init') continue
    if (limits?.mode === 'source' && role === 'reference') continue
    if (role === 'reference') {
      const min =
        limits?.references ?? (limits?.mode === 'references' && !capabilities.includes('text-to-image') && output === 'image' ? 1 : 0)
      const max = limits?.references ?? limits?.maxReferences ?? limits?.maxImages
      images.push({ role, name: '参考图', min, ...(max !== undefined ? { max } : {}) })
    } else {
      const required =
        (role === 'first' && !capabilities.includes('text-to-video')) ||
        (role === 'init' && !capabilities.includes('text-to-image')) ||
        (role !== 'control' && limits?.required?.includes(role))
      const name = role === 'init' && limits?.mode === 'source' ? '原图' : roleName[role]
      images.push({ role, name, min: required ? 1 : 0, max: 1 })
    }
  }
  return {
    prompt: entry?.takes?.includes('prompt') ?? true,
    images,
    strength: images.some((i) => i.role === 'init') && (limits === undefined || limits.strength === true),
    ...(limits?.maxImages === undefined ? {} : { maxImages: limits.maxImages }),
  }
}

/** Older projects may use either name for a picture when the provider combines both into one input. */
export function inputSlot(catalog: Offering, model: string, spec: ReturnType<typeof modelInputs>, role: Role) {
  const mode = catalog.models.find((m) => m.id === model)?.imageInputs?.mode
  const slot = mode === 'source' && role === 'reference' ? 'init' : mode === 'references' && role === 'init' ? 'reference' : role
  if (slot !== role && !capabilitiesOf(catalog, model).includes(roleNeeds[role])) return undefined
  return spec.images.find((i) => i.role === slot)
}

/** An incomplete set may be wired up one line at a time, but cannot run. Count older aliases without rewriting the graph. */
export function inputIssue(catalog: Offering, model: string, output: MediaKind, inputs: readonly Socket[]): string | null {
  const spec = modelInputs(catalog, model, output)
  if (!spec.prompt && inputs.includes(PROMPT)) return '当前工作流不接收提示词'
  const pictures = inputs.filter((r) => r !== PROMPT)
  const misplaced = pictures.find((r) => !rolesFor(output).includes(r))
  if (misplaced) return `${roleName[misplaced]}不适用于${outputName[output]}`
  const reason = modelBlocker(catalog, model, pictures)
  if (reason) return reason
  const slots = pictures.map((r) => inputSlot(catalog, model, spec, r))
  for (const item of spec.images) {
    const { name, min, max } = item
    const count = slots.filter((slot) => slot === item).length
    if (count < min) return min > 1 ? `需要 ${min} 张${name}` : `请添加${name}`
    if (max !== undefined && count > max) return `最多添加 ${max} 张${name}`
  }
  if (pictures.includes('last') && !pictures.includes('first')) return '请添加首帧'
  return null
}

/**
 * The line a new one into `to` at `role` takes the place of: the one there when the socket takes one line only, else
 * null. `moving` is a line being moved there, which never takes its own place.
 */
export function replacedLine(doc: ProjectDocument, to: string, role: Socket, moving?: string): EdgeRecord | null {
  if (role === PROMPT) {
    const taken = promptSource(doc, to)?.edge
    return taken && taken.id !== moving ? taken : null
  }
  if (!singleRoles.has(role)) return null
  return inputEdges(doc, to).find(({ edge, role: r }) => r === role && edge.id !== moving)?.edge ?? null
}

/**
 * Why `from` cannot feed `to` at `role`, or null when it can; a `from` of null is a picture not on the canvas yet, such
 * as one being dropped there. A text feeds only a picture's prompt, and only a text does. With `catalog`, a role
 * the target's model cannot take is refused. A socket that takes one line and has one is not refused: the new line
 * replaces that one (`replacedLine`). `replacing` is a line being moved there, which does not count as already there.
 */
export function connectBlocker(
  doc: ProjectDocument,
  from: string | null,
  to: string,
  role: Socket,
  catalog?: Offering,
  replacing?: string,
): string | null {
  if (from === to) return '不能连到自己'
  const target = readImage(doc.nodes[to])
  const text = from !== null && !!readText(doc.nodes[from])
  if (role === PROMPT || text) {
    if (!target) return '提示词片段只能接到图片上'
    if (role !== PROMPT) return `提示词片段只能接到「文本」插口，不能作为${roleName[role]}`
    if (!text) return '只有提示词片段能接到这里'
    if (!target.recipe) return '导入的图片不能有输入'
    if (catalog && !modelInputs(catalog, target.recipe.model, target.recipe.output).prompt) return '当前工作流不接收提示词'
    const taken = promptSource(doc, to)
    return taken && taken.edge.id !== replacing && taken.edge.from.node === from ? '已经连过了' : null
  }
  const source = from === null ? null : readImage(doc.nodes[from])
  if (!target || (from !== null && !source)) return '只能连接两张图片'
  if (!target.recipe) return '导入的图片不能有输入'
  const { output, model } = target.recipe
  if (!rolesFor(output).includes(role)) return `${roleName[role]}不适用于${outputName[output]}`
  const refused = catalog && modelBlocker(catalog, model, [role])
  if (refused) return refused
  const feeds = source && shownResult(source)
  if (feeds ? kindOf(feeds) !== 'image' : source?.recipe?.output === 'audio') return `只有图片能作为${roleName[role]}`
  const existing = inputEdges(doc, to).filter(({ edge }) => edge.id !== replacing)
  if (existing.some(({ edge }) => edge.from.node === from)) return '已经连过了'
  if (catalog?.models.find((m) => m.id === model)?.imageInputs) {
    const kept = existing.filter((i) => i.role !== role || !singleRoles.has(role))
    const over = modelBlocker(catalog, model, [...kept.map((i) => i.role), role])
    if (over) return over
  }
  if (from !== null && reaches(doc, to, from)) return '会连成一个圈'
  return null
}

const BASE_SAMPLING = { steps: 30, cfg: 3 }

/** The sampler and schedule of a new recipe whose model names none. */
function usualSampler({ samplers, schedulers }: Pick<Offers, 'samplers' | 'schedulers'>): Pick<Recipe, 'sampler' | 'scheduler'> {
  const pick = (options: string[], wanted: string) => (options.includes(wanted) ? wanted : (options[0] ?? wanted))
  return { sampler: pick(samplers, 'euler'), scheduler: pick(schedulers, 'moss') }
}

const fittedSteps = (steps: number, range?: { min: number; max: number }) =>
  range ? Math.min(range.max, Math.max(range.min, steps)) : steps

type Size = Pick<Recipe, 'width' | 'height'>

/** What a new recipe takes from its model rather than from the person. */
export type Start = Pick<Recipe, 'steps' | 'cfg' | 'sampler' | 'scheduler' | 'negative'>
const START = ['steps', 'cfg', 'sampler', 'scheduler', 'negative'] as const satisfies readonly (keyof Start)[]

/** The fields of `Start` among those of `patch`, which somebody has set by hand. */
export const startKeys = (patch: Partial<Recipe>): { [K in keyof Start]?: true } =>
  Object.fromEntries(START.filter((key) => patch[key] !== undefined).map((key) => [key, true]))

const defaultNegative = (defaults: ModelChoice['samplingDefaults'], cfg: number) => (cfg > 1 ? (defaults?.negative ?? '') : '')

/** What `model` starts from, with the app's own where neither it nor its family says. */
function startOf(
  model: ModelChoice | undefined,
  offers: Offers,
  cfg = model?.samplingDefaults?.cfg ?? BASE_SAMPLING.cfg,
  ownSteps = false,
): Start {
  const { samplingDefaults, limits } = model ?? {}
  return {
    ...usualSampler(offers),
    ...(!ownSteps && samplingDefaults),
    cfg,
    negative: defaultNegative(samplingDefaults, cfg),
    steps: samplingDefaults?.steps ?? fittedSteps(BASE_SAMPLING.steps, limits?.steps),
  }
}

/** The size that a new recipe of `model` starts at for one of `size`: in its shape, at what the model draws best. */
function startSize(size: Size, model: ModelChoice | undefined, known: readonly ModelChoice[]): Size {
  if (model?.limits?.sizes?.length) return size
  const own = usualSizes(model)
  const same = (a: Size) => a.width === size.width && a.height === size.height
  if (own.some(same)) return size
  const shape = USUAL_SIZES.findIndex(same)
  if (shape >= 0) return own[shape] ?? size
  // One that another model started at goes back to the shape it was of.
  for (const previous of known) {
    if (previous === model) continue
    const at = usualSizes(previous).findIndex(same)
    if (at >= 0) return own[at] ?? size
  }
  return size
}

/**
 * A new recipe with what its model starts from (`ModelStart`): every new recipe takes it here, once its model is final, so
 * that none keeps that of a model it was first drafted with. `set` holds what somebody asked for, which stays, as does a
 * negative prompt that no model starts with. `known` can include other locations to recognize those earlier defaults;
 * only `info` supplies the new ones. Imports, variants and pictures that are there keep their own values.
 */
export function initialSampling(
  recipe: Recipe,
  info: Offering,
  set: Partial<Recipe> = {},
  known: readonly ModelChoice[] = info.models,
): Recipe {
  const model = info.models.find((m) => m.id === recipe.model)
  const start = startOf(model, offersFor(info, recipe.model), set.cfg, set.steps !== undefined)
  const written = recipe.negative !== '' && !known.some((m) => m.samplingDefaults?.negative === recipe.negative)
  const size = set.width === undefined && set.height === undefined ? startSize(recipe, model, known) : recipe
  return {
    ...recipe,
    width: size.width,
    height: size.height,
    steps: set.steps ?? start.steps,
    cfg: start.cfg,
    sampler: set.sampler ?? start.sampler,
    scheduler: set.scheduler ?? start.scheduler,
    negative: set.negative ?? (written ? recipe.negative : start.negative),
  }
}

/**
 * A draft that changes model keeps hand-set values (`kept`) and a size that is not one of its old model's menu. Never
 * reapply defaults on an existing card or an imported recipe.
 */
export function draftSampling(before: Recipe, next: Recipe, info: Offering, kept: { [K in keyof Start]?: boolean } = {}): Recipe {
  const changed = before.model !== next.model || before.output !== next.output
  const retimed = before.steps !== next.steps
  if ((!changed && !retimed && before.cfg > 1 === next.cfg > 1) || before.source || before.refs.some((r) => r.kind === 'model')) return next
  const [old, model] = [before, next].map((r) => info.models.find((m) => m.id === r.model))
  const [was, now] = [old?.samplingDefaults, model?.samplingDefaults]
  const sized = changed && next.width === before.width && next.height === before.height ? startSize(next, model, old ? [old] : []) : next
  if (!was && !now) return sized === next ? next : { ...next, ...sized }
  const offers = offersFor(info, next.model)
  // The draft's own as `fitRecipe` brings it to the new model: anything else was set along with the model.
  const carried: Start = {
    steps: fittedSteps(before.steps, model?.limits?.steps),
    cfg: before.cfg,
    sampler: listed(offers.samplers, before.sampler),
    scheduler: listed(offers.schedulers, before.scheduler),
    negative: before.negative,
  }
  const given = START.filter(
    (key) =>
      !kept[key] &&
      (was?.[key] !== undefined || now?.[key] !== undefined) &&
      next[key] === carried[key] &&
      (key === 'negative'
        ? before.negative === defaultNegative(was, before.cfg)
        : changed || (retimed && (key === 'sampler' || key === 'scheduler') && before[key] === was?.[key])),
  )
  const ownSteps = kept.steps || next.steps !== carried.steps
  const start = startOf(model, offers, given.includes('cfg') ? undefined : next.cfg, ownSteps)
  return { ...next, ...Object.fromEntries(given.map((key) => [key, start[key]])), width: sized.width, height: sized.height }
}

/**
 * The tier of `tiers` a new picture starts at: the user's default, `wanted`, where the model has it, else high, which is
 * fast and close to exact on every GPU MOSS-Image runs on; the exact tier is a choice, not the default.
 */
export const startingTier = (tiers: readonly string[], wanted: string): string =>
  tiers.includes(wanted) ? wanted : tiers.includes('high') ? 'high' : (tiers[0] ?? wanted)

/**
 * The recipe a new picture starts from: the user's defaults where the backend still offers them, else its first
 * choices; the sampling values are MOSS-Image's own (euler with its schedule, CFG 3, shift 5).
 */
export function defaultRecipe(
  settings: Pick<Recipe, 'model' | 'tier' | 'width' | 'height' | 'count'>,
  backend: Pick<BackendCatalog, 'models' | 'capabilities' | 'samplers' | 'schedulers' | 'controls'> | AllOffered,
  prompt = '',
): Recipe {
  const pictures = backend.models.filter((m) => canMake(backend, m.id, 'image'))
  const model = pictures.find((m) => m.id === settings.model) ?? pictures[0]
  const tier = startingTier(model?.tiers ?? [], settings.tier)
  const offers = 'backends' in backend ? offersFor(backend, model?.id ?? '') : backend
  const adapter = controlFor(backend, model?.id ?? '', offers.controls)
  return {
    output: 'image',
    prompt,
    negative: '',
    model: model?.id ?? settings.model,
    tier,
    vae: '',
    loras: [],
    ...usualSampler(offers),
    ...BASE_SAMPLING,
    shift: 5,
    seed: null,
    width: settings.width,
    height: settings.height,
    count: settings.count,
    duration: 5,
    fps: 24,
    strength: 0.6,
    control: { adapter: '', kind: adapter?.kinds[0] ?? 'depth', strength: 1, start: 0, end: 1 },
    refs: [],
  }
}

/** A derived card is independent of its source's model, private plugin options and graph connections. */
export function studioRecipe(base: Recipe, model: string, draft: Studio, prompt: string, info: Offering): Recipe {
  const input = cleanStudioMedia(draft)
  const selected = info.models.find((m) => m.id === model && m.creative?.studio?.kind === input.spec.kind)
  const tool = selected?.creative?.studio
  if (!tool || !selected) throw new Error('请选择支持这项工具的本机模型')
  const output = studioOutput(input)
  const problem = studioProblem(input, tool, output)
  if (problem) throw new Error(problem)
  const studio = studioSchema.parse(input)
  const { spec } = studio
  if (studioNeedsPrompt(spec.kind) && !prompt.trim()) throw new Error('请填写全局提示词')
  const size = studioSize(studio)
  const same = base.creation?.studio?.spec.kind === spec.kind && base.model === model
  const tier = selected.tiers.includes(base.tier) ? base.tier : (selected.tiers[0] ?? '')
  const fresh = same ? base : initialSampling({ ...defaultRecipe({ model, tier, ...size, count: 1 }, info), model }, info)
  const steps = 'steps' in spec ? spec.steps : same ? base.steps : spec.kind === 'layered' ? 50 : spec.kind === 'relight' ? 25 : fresh.steps
  const recipe = { ...fresh, ...size, output, model, tier, prompt, steps, creation: { ...fresh.creation, studio } }
  const plan = creativePlan(info, recipe, [], selected.backend)
  if (plan.problem) throw new Error(plan.problem)
  return recipe
}
/** Whether a backend can run now: it is ready and has every credential it needs, and its platform did not refuse the key. */
const canRun = (b: Pick<BackendSummary, 'ready' | 'missing' | 'key'>): boolean => b.ready && !b.missing && b.key?.state !== 'invalid'

/** Every capability that makes something, whatever its kind. */
const MAKING = new Set<Capability>(Object.values(makers).flat())

type Offer = {
  backend: string
  capabilities: readonly Capability[]
  lacking?: readonly string[]
  approval?: string
  unfit?: string
  creative?: ModelChoice['creative']
}

const available = (m: Offer, backends: BackendSummary[]) =>
  m.unfit === undefined && !m.lacking?.length && !m.approval && backends.some((b) => b.id === m.backend && canRun(b))

/**
 * The models of `info` that can make something now: the backend that runs each can, its machine can run the model
 * (`ModelChoice.unfit`), and it lists nothing the model still lacks (`ModelChoice.lacking`), such as a workflow's node
 * pack, nor holds it back for its server's owner (`approval`). One that only works on a picture there is, such as SAM
 * selecting an object, is none of them: with that alone nothing can be generated. Studio-only models need frozen
 * inputs, so include them for studio discovery and execution, never as defaults for ordinary pictures.
 */
export const runnableModels = <M extends Offer>(info: { models: M[] } & Pick<BackendInfo, 'backends'>, includeStudio = false): M[] =>
  info.models.filter(
    (m) => (m.capabilities.some((c) => MAKING.has(c)) || (includeStudio && !!m.creative?.studio)) && available(m, info.backends),
  )

const reads = (model: ModelChoice, defaults?: Capability[]) =>
  (model.capabilities ?? defaults)?.includes('text-to-speech') && (!model.takes || model.takes.includes('prompt'))

/** A held script must not move with the user's model preference or a replacement plugin. */
export function speechBlocker(info: Offering, recipe: Recipe, owner?: Pick<BackendSummary, 'id' | 'plugin' | 'machineOffline'>) {
  const { speech } = recipe
  if (!speech) return null
  const model = info.models.find((m) => m.id === recipe.model)
  const backend = owner ?? ('backends' in info ? info.backends.find((b) => b.id === model?.backend) : undefined)
  if (
    recipe.output !== 'audio' ||
    recipe.creation?.studio ||
    !model ||
    model.unfit !== undefined ||
    model.lacking?.length ||
    ('approval' in model && model.approval) ||
    !reads(model, 'capabilities' in info ? info.capabilities : undefined) ||
    backend?.id !== speech.backend ||
    backend.plugin !== speech.plugin ||
    backend.machineOffline
  )
    return '配音模型、插件或运行位置已变，请重新确认配音'
  return null
}

/** Casting is explicit. A reader is not a general sound generator or a reason to enable the picture canvas. */
export const speechModels = (info: BackendInfo) =>
  info.models.filter(
    (m) =>
      reads(m) &&
      available(m, info.backends) &&
      placeOf(info, m.id) === m.backend &&
      !info.backends.find((b) => b.id === m.backend)?.machineOffline,
  )

/** Different engines can offer different inputs for the same file. Until a location is chosen, check each separately. */
export function* pictureTargets(info: BackendInfo, shortcut?: 'image' | 'video') {
  for (const model of runnableModels(info)) {
    const chosen = info.runsOn[model.id]
    if (chosen !== undefined && chosen !== model.backend) continue
    const here = { models: [model], backends: info.backends }
    for (const output of ['image', 'video'] as const) {
      if (shortcut && shortcut !== output) continue
      if (!canMake(here, model.id, output)) continue
      for (const input of modelInputs(here, model.id, output).images) {
        // 用作参考 promises that exact role. 图生视频 lets the user choose how the picture feeds a video.
        if (shortcut === 'image' && input.role !== 'reference') continue
        yield { model, output, input }
      }
    }
  }
}

/** Never open a shortcut with no choices. */
export function canStartFromPicture(info: BackendInfo, output: 'image' | 'video'): boolean {
  return !pictureTargets(info, output).next().done
}

/** The model a new video starts with, wherever one is started: the first that makes videos and can run now; undefined when none can. */
export const videoModel = (info: BackendInfo): string | undefined => runnableModels(info).find((m) => canMake(info, m.id, 'video'))?.id

/**
 * Where a model runs, from the backends that offer it and the one the person chose for it: the chosen one, whether or
 * not it can run the model now, since a run never moves elsewhere behind their back; else the only one that offers it,
 * not counting one `useless` to the person while another offers it too, a platform without their key or a machine the
 * model does not fit (`ModelChoice.unfit`), unless that one is `billed` by the time, which only the person sends runs to;
 * else the only one of them that can run it now, where that is for nothing on this computer (`runsAt`), so there is
 * nothing to weigh. Undefined when the person picks first: several may run it and none was chosen, or only a billed one
 * does; or when none does.
 */
export function resolvePlace(
  places: readonly string[],
  chosen: string | undefined,
  billed: (backend: string) => boolean,
  useless: (backend: string) => boolean,
  runs: (backend: string) => 'here' | 'elsewhere' | 'nowhere',
): string | undefined {
  if (chosen !== undefined) return chosen
  // A platform without the person's key is no choice to them: a model several platforms offer, such as one of an
  // identity, runs on the one they have a key for, as it did when that one alone offered it.
  const useful = places.filter((p) => !useless(p))
  const offering = useful.length ? useful : places
  const [only] = offering
  if (offering.length === 1 && only !== undefined) return billed(only) ? undefined : only
  const able = offering.filter((p) => runs(p) !== 'nowhere')
  return able.length === 1 && able[0] !== undefined && runs(able[0]) === 'here' ? able[0] : undefined
}

/**
 * How backend `b` can run its model `m` now: `here`, on this computer for nothing; `elsewhere`, where it costs or the
 * picture leaves the computer, or once what the backend is busy with is done; or `nowhere`, before somebody sees to it.
 */
export function runsAt(
  b: Pick<BackendSummary, 'ready' | 'busy' | 'local' | 'cloud' | 'billed'>,
  m: Omit<Offer, 'backend' | 'capabilities'> & Pick<BackendModel, 'prices'>,
): 'here' | 'elsewhere' | 'nowhere' {
  if (m.unfit !== undefined || m.lacking?.length || m.approval || !(b.ready || b.busy)) return 'nowhere'
  return b.ready && b.local && costsNothing(b, m) ? 'here' : 'elsewhere'
}

/** The backends that offer `model`, each once, in the order `info` lists them. */
export const placesOf = (info: Pick<BackendInfo, 'models'>, model: string): string[] => [
  ...new Set(info.models.filter((m) => m.id === model).map((m) => m.backend)),
]

/** Where `model` runs, as `info` tells it; see resolvePlace. */
export const placeOf = (info: Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>, model: string): string | undefined => {
  const backend = (id: string) => info.backends.find((b) => b.id === id)
  const offered = (id: string) => info.models.find((m) => m.id === model && m.backend === id)
  return resolvePlace(
    placesOf(info, model),
    info.runsOn[model],
    (id) => !!backend(id)?.billed,
    (id) => !!backend(id)?.missing || offered(id)?.unfit !== undefined,
    (id) => {
      const [b, m] = [backend(id), offered(id)]
      return b && m ? runsAt(b, m) : 'nowhere'
    },
  )
}

/**
 * Whether a LoRA, VAE or adapter made for base-model family `made` goes with a model of `family`. A family is compared
 * only when both sides know theirs, so a backend that tells none keeps every choice.
 */
export const sameFamily = (made: string | undefined, family: string | undefined): boolean => !made || !family || made === family

/** The value of `options` nearest `value`; `value` itself when there are no options. */
const nearest = (options: number[] | undefined, value: number): number =>
  options?.length ? options.reduce((best, o) => (Math.abs(o - value) < Math.abs(best - value) ? o : best)) : value

/** `value` when `options` has it or is empty, since a backend that lists none takes what it is given; else the first. */
const listed = (options: string[], value: string): string => (!options.length || options.includes(value) ? value : (options[0] ?? value))

/**
 * The tier of `model` that keeps 质量 level `level`, which tier `tier` had: `tier` itself where it is that level, else
 * the model's tier of that level, else of the nearest, the lower of two as near, which costs and takes less. A tier of
 * no level known keeps its id where the model has it, else gives way to the model's first.
 */
function tierAtLevel(model: Pick<ModelChoice, 'tiers' | 'levels'>, tier: string, level: QualityLevel | undefined): string {
  const first = model.tiers.includes(tier) ? tier : (model.tiers[0] ?? tier)
  if (level === undefined) return first
  const want = QUALITY_LEVEL_IDS.indexOf(level)
  const leveled = model.tiers.flatMap((t) => {
    const at = qualityLevel(t, model)
    return at === undefined ? [] : [{ t, i: QUALITY_LEVEL_IDS.indexOf(at) }]
  })
  if (leveled.some(({ t, i }) => t === tier && i === want)) return tier
  const [nearest] = leveled.sort((a, b) => Math.abs(a.i - want) - Math.abs(b.i - want) || a.i - b.i)
  return nearest?.t ?? first
}

/** The sizes offered for a model that does not say which it makes; 16:9 is SDXL's bucket, 1344×768, as platforms declare it. */
export const USUAL_SIZES = [
  { width: 1024, height: 1024 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 1344, height: 768 },
  { width: 768, height: 1344 },
]

/** Scale both sides together. A model's preferred pixel count is a target, not a ceiling like its maximum. */
export function sizeOnGrid({ width, height }: Size, pixels: number, limits: ModelChoice['limits'], rounding: 'nearest' | 'down'): Size {
  const { grid = 16, side = SIDE_RANGE.max } = limits ?? {}
  const cap = limits?.pixels?.max ?? Infinity
  const min = Math.ceil(SIDE_RANGE.min / grid) * grid
  const max = Math.floor(Math.min(SIDE_RANGE.max, side, cap / min) / grid) * grid
  const area = width * height
  const wanted = Math.sqrt(pixels / area)
  // Keep a near-native menu size such as SDXL's 1344×768, but only when it fits.
  const target = rounding === 'nearest' && Math.abs(wanted - 1) < 0.02 ? 1 : wanted
  const scale = Math.min(Math.max(target, min / Math.min(width, height)), max / Math.max(width, height), Math.sqrt(cap / area))
  const drawn = (round: typeof Math.round) => {
    const length = (n: number) => Math.max(min, round((n * scale) / grid) * grid)
    return { width: length(width), height: length(height) }
  }
  const size = drawn(rounding === 'nearest' ? Math.round : Math.floor)
  return size.width * size.height <= cap ? size : drawn(Math.floor)
}

/** The sizes offered for `model`, one for each of `USUAL_SIZES` in their order, at as many pixels as it draws best. */
export function usualSizes(model: Pick<ModelChoice, 'samplingDefaults' | 'limits'> | undefined): Size[] {
  const pixels = model?.samplingDefaults?.pixels
  const limits = model?.limits
  if (!pixels && !limits?.grid && !limits?.side && !limits?.pixels) return USUAL_SIZES
  return USUAL_SIZES.map((size) => sizeOnGrid(size, pixels ?? size.width * size.height, limits, pixels ? 'nearest' : 'down'))
}

/**
 * A recipe brought within what its model can do, after the user changed what it makes or which model makes it: a
 * model that cannot make the output gives way to the first that can, and size, steps, duration and frame rate move to
 * the nearest the model takes. Its 质量 keeps its level, as tier `recipe.tier` of model `from` is (by default the
 * recipe's own model), rather than its tier id: a platform's `fast` is an engine's `turbo`, both 极速 (`tierAtLevel`).
 * A size the model does not make gives way to its size of the nearest shape. LoRAs, the VAE, sampler, scheduler and
 * control adapter are the model's backend's: one it does not offer, or a LoRA or VAE it offers for another base-model
 * family, is dropped (an SDXL LoRA on a Flux model), and nothing brings it back when the model changes back.
 */
export function fitRecipe(recipe: Recipe, catalog: Offering, from = recipe.model): Recipe {
  if (recipe.creation?.studio) return recipe
  // A missing reader is not a request to make a sound effect on the first available audio model.
  const able = recipe.speech
    ? catalog.models.filter((m) => m.id === recipe.model && reads(m, 'capabilities' in catalog ? catalog.capabilities : undefined))
    : catalog.models.filter((m) => canMake(catalog, m.id, recipe.output))
  const model = able.find((m) => m.id === recipe.model) ?? able[0]
  if (!model) return recipe
  const tier = tierAtLevel(
    model,
    recipe.tier,
    qualityLevel(
      recipe.tier,
      catalog.models.find((m) => m.id === from),
    ),
  )
  const { sizes, steps, durations, fps } = model.limits ?? {}
  const shape = (s: { width: number; height: number }) => Math.abs(Math.log(s.width / s.height / (recipe.width / recipe.height)))
  const size =
    !sizes?.length || sizes.some((s) => s.width === recipe.width && s.height === recipe.height)
      ? recipe
      : ([...sizes].sort((a, b) => shape(a) - shape(b))[0] ?? recipe)
  const offers = offersFor(catalog, model.id)
  const offered = (choices: Choice[], id: string) => choices.some((c) => c.id === id && sameFamily(c.family, model.family))
  const studio = model.creative?.drawing
  const selected = offers.controls.find((c) => c.id === recipe.control.adapter && (!studio || sameFamily(c.family, model.family)))
  const adapter = selected?.id ?? ''
  // A later resize must not reinterpret a line drawing as depth after a model switch cleared its adapter.
  const kind =
    (studio || ['pose', 'lineart', 'scribble', 'canny'].includes(recipe.control.kind)) && recipe.control.kind
      ? recipe.control.kind
      : listed((selected ?? controlFor(catalog, model.id, offers.controls))?.kinds ?? [], recipe.control.kind)
  return {
    ...recipe,
    model: model.id,
    tier,
    width: size.width,
    height: size.height,
    steps: fittedSteps(recipe.steps, steps),
    duration: nearest(durations, recipe.duration),
    fps: nearest(fps, recipe.fps),
    loras: recipe.loras.filter((l) => offered(offers.loras, l.id)),
    vae: offered(offers.vaes, recipe.vae) ? recipe.vae : '',
    sampler: listed(offers.samplers, recipe.sampler),
    scheduler: listed(offers.schedulers, recipe.scheduler),
    control: {
      ...recipe.control,
      adapter,
      kind,
    },
  }
}

/**
 * `recipe` with `patch`, fitted to its model. Its 质量 keeps the level it had on the model it had, unless `patch` sets
 * the tier, which is then the new model's own. Once that makes it another model's, as when the person picks one, the
 * refs that stood for the model it had go: its model ref, which readiness, a fill and an exported recipe would still
 * take for the model, and the LoRA and VAE refs made for another family than the new model's; and so does the file
 * that model was brought in by (`source`), which the kernel refuses on a recipe of another model.
 */
export function fitChange(recipe: Recipe, patch: Partial<Recipe>, catalog: Offering): Recipe {
  const changed = { ...recipe, ...patch }
  if (recipe.speech && (changed.output !== recipe.output || changed.model !== recipe.model)) delete changed.speech
  const fitted = fitRecipe(changed, catalog, 'tier' in patch ? changed.model : recipe.model)
  if (fitted.model === recipe.model) return fitted
  const { source, ...rest } = fitted
  const own = source?.model === fitted.model ? fitted : rest
  const model = catalog.models.find((m) => m.id === fitted.model)
  // One that reads Chinese is sent what the person wrote.
  const chinese = own.english && model && !readsNoChinese(model) ? { english: [] } : {}
  return { ...own, ...chinese, refs: fitted.refs.filter((r) => r.kind !== 'model' && sameFamily(r.family, model?.family)) }
}

/**
 * The VAEs, LoRAs, samplers, schedulers and control adapters a recipe of `model` picks from: those of the backend that
 * runs it, as the kernel picks that backend; none when no backend offers the model.
 */
export function offersFor(info: Offering, model: string): Offers {
  if (!('backends' in info)) {
    const { vaes, loras, samplers, schedulers, controls } = info
    return { vaes, loras, samplers, schedulers, controls }
  }
  // The entry of the backend a model runs on comes first, so a model two backends offer is that one's, as a run is.
  const owner = info.models.find((m) => m.id === model)?.backend
  return info.backends.find((b) => b.id === owner)?.offers ?? { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
}

/** The default for a drawn map must belong to this model, even when another family (or Tile) was installed first. */
export function controlFor(info: Catalog | undefined, id: string, controls: Offers['controls'], backend?: string, kind?: string) {
  const model = info?.models.find((m) => m.id === id && (backend === undefined || ('backend' in m && m.backend === backend)))
  return model?.creative?.drawing ? drawingAdapter(model, controls, undefined, kind) : controls[0]
}

/** Sampling controls for one offer, not another backend's copy of the same model. A workflow keeps its own sampler. */
export function samplingControls(model: ModelChoice, { samplers, schedulers }: Pick<Offers, 'samplers' | 'schedulers'>) {
  const choose = !model.takes && samplers.length > 0
  const range = model.limits?.steps
  const steps = model.takes?.includes('steps') ?? (choose || !!range)
  const cfg = model.takes?.includes('cfg') ?? choose
  return {
    steps: !steps ? undefined : range ? { min: Math.max(STEP_RANGE.min, range.min), max: Math.min(STEP_RANGE.max, range.max) } : STEP_RANGE,
    cfg: cfg ? CFG_RANGE : undefined,
    sampler: choose ? samplers : undefined,
    scheduler: choose && schedulers.length ? schedulers : undefined,
  }
}

/** Which of a recipe's settings its model takes (`takes`); `sampler` is the sampler, the scheduler and the shift. */
export type Taken = Record<ModelSetting | 'sampler' | 'vae' | 'loras', boolean>

/** Every setting a model that declares which it takes may take (`ModelChoice.takes`). */
const SETTINGS: readonly ModelSetting[] = ['prompt', 'negative', 'seed', 'steps', 'cfg', 'size', 'duration']

/**
 * Which of a recipe's settings its model takes. One that declares them takes those, and never a sampler, VAE or LoRA of
 * the recipe's, as it runs with its own; so does a model an importer named by the id its backend lists it by, such as a
 * workflow, while that backend does not list it, with all the rest, as nothing says which. Any other goes by what the
 * backend that runs it offers, as LoRA goes by the LoRAs it offers: a VAE for a picture when it offers any, or when the
 * recipe names one; the sampler, scheduler, CFG and shift when it offers samplers; the steps then too, or when the model
 * declares their range. A cloud platform offers none of them. A model no backend here offers, as one not installed,
 * takes them all: nothing says otherwise, and its recipe's values are what it runs with once it is.
 */
export function takes(info: Offering, recipe: Pick<Recipe, 'model' | 'vae' | 'output' | 'refs'>): Taken {
  const model = info.models.find((m) => m.id === recipe.model)
  const whole = model
    ? model.takes
    : recipe.refs.some((r) => r.kind === 'model' && r.name === recipe.model && r.backend !== undefined)
      ? SETTINGS
      : undefined
  const all = Object.fromEntries(SETTINGS.map((s) => [s, !whole || whole.includes(s)])) as Record<ModelSetting, boolean>
  if (whole) return { ...all, sampler: false, vae: false, loras: false }
  // The VAEs a backend lists decode pictures; a video model decodes its frames with its own.
  const picture = recipe.output !== 'video'
  if (!model) return { ...all, vae: picture || recipe.vae !== '', sampler: true, loras: true }
  const offers = offersFor(info, recipe.model)
  const sampling = samplingControls(model, offers)
  return {
    ...all,
    vae: (picture && offers.vaes.length > 0) || recipe.vae !== '',
    sampler: !!sampling.sampler,
    cfg: !!sampling.cfg,
    steps: !!sampling.steps,
    loras: true,
  }
}

/** Costs summed per currency, in the order the currencies first appear. */
export function sumCosts(costs: Cost[]): Cost[] {
  const sums = new Map<string, number>()
  for (const { amount, currency } of costs) sums.set(currency, (sums.get(currency) ?? 0) + amount)
  return [...sums].map(([currency, amount]) => ({ amount, currency }))
}

/**
 * What the project's runs cost, summed per currency, in the order the currencies first appear: its pictures' results,
 * and the runs of the edit steps they still have. Each result asset, and each run of a step by its first, counts once: a
 * pasted picture holds the same assets, and their cost, as the one it was copied from, but was not paid for again.
 */
export function projectCost(doc: ProjectDocument): Cost[] {
  const results = new Set<string>()
  const outputs = new Set<string>()
  const once = (seen: Set<string>, asset: string) => {
    if (seen.has(asset)) return false
    seen.add(asset)
    return true
  }
  return sumCosts(
    Object.values(doc.nodes).flatMap((node) => {
      const p = readImage(node)
      if (!p) return []
      return [
        ...p.results.flatMap((r) => (once(results, r.asset) ? (r.made?.cost ?? []) : [])),
        ...p.steps.flatMap((s) => runsOf(p.outputs[s.id]).flatMap((r) => (once(outputs, r.asset) ? (r.made.cost ?? []) : []))),
      ]
    }),
  )
}

/**
 * What the project's spend would come to with costs `more` added, when that goes past `budget`; null when it stays
 * within it or `more` adds nothing to it. Only amounts in the budget's currency count, since there are no exchange
 * rates to weigh the others by.
 */
export function pastBudget(budget: Cost, spent: Cost[], more: Cost[]): Cost | null {
  const sum = (costs: Cost[]) => costs.reduce((total, c) => total + (c.currency === budget.currency ? c.amount : 0), 0)
  const added = sum(more)
  const total = sum(spent) + added
  // Sums of decimal fractions are off by a hair, and spending exactly the budget is not going past it.
  return added > 0 && total > budget.amount + 1e-9 ? { amount: total, currency: budget.currency } : null
}

/** An amount as the person reads it: ¥0.50, US$0.04, or `120 credits` for a provider's own unit. */
export const money = ({ amount, currency }: Cost): string =>
  /^[A-Z]{3}$/.test(currency)
    ? new Intl.NumberFormat('zh-CN', { style: 'currency', currency, maximumFractionDigits: amount < 1 ? 3 : 2 }).format(amount)
    : `${Number(amount.toFixed(3))} ${currency}`

/** What is said of a request whose platform ended it with nothing made, and `charged` for it, `cost`, or may have. */
export const emptyWords = (platform: string | undefined, charged: boolean, cost: Cost | undefined): string =>
  `${platform ? `「${platform}」` : '平台'}${charged ? `已计费${cost ? ` ${money(cost)}` : ''}，但没有给出结果` : '没有给出结果，可能已经计费'}`

/** The most characters a name taken from a description keeps: a file named after it stays well within a file system's limit. */
const NAME_LENGTH = 24

/** English words that lead into the words after them, so a name cut after one reads as broken off. */
const LEADING = new Set(['a', 'an', 'the', 'by', 'of', 'with', 'in', 'on', 'at', 'and', 'to', 'for'])

/**
 * The name a picture gets from its description: its first clause, cut at the last space that keeps it within
 * `NAME_LENGTH` characters, or at that many where it has no space, as Chinese has none. A space in the first half does
 * not count, so `AI 绘制的…` is not named `AI`, and a cut at a space drops the words that only led into what it cut,
 * so `a cozy reading nook by a rainy window` is named `a cozy reading nook`. It ends as the words do, with no
 * ellipsis, as it also names exported files and their metadata: whatever shows it shortens it further itself.
 */
export function nameFromPrompt(prompt: string): string {
  const text = prompt.trim().replace(/\s+/g, ' ')
  const clause = (text.split(/[，。,.;；!！?？]/)[0] ?? text).trim()
  if (clause.length <= NAME_LENGTH) return clause || '未命名'
  const space = clause.slice(0, NAME_LENGTH + 1).lastIndexOf(' ')
  if (space < NAME_LENGTH / 2) return clause.slice(0, NAME_LENGTH)
  const words = clause.slice(0, space).split(' ')
  while (words.length > 1 && LEADING.has(words.at(-1)!.toLowerCase())) words.pop()
  return words.join(' ')
}
