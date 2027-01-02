/**
 * Each person's own copy of every file they brought a model in by (`Recipe.source`), such as a dropped workflow, so a
 * card they later set to that model, from the model picker, 换成…, a parameter grid or any recipe edit, carries the file
 * as a dropped card does: the other people of a shared project are then offered the model, and the project takes it to
 * another computer.
 *
 * The copies are the person's: on a server in their own folder (`PERSON_FILES.sources`), which goes with it when it is
 * archived, and on a computer of its own in the kernel's data folder. They are kept by content, never listed, and stay
 * when the model is removed from a library, as a removed model is offered to no one to pick.
 */
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { writeAtomic, type Project } from './project'
import { messageOf } from './shared/reason'
import type { Request } from './shared/api'
import { SOURCE_BYTES } from './shared/calls/assets'
import { readImage, type Recipe } from './shared/image'
import { SOURCE_ID } from './shared/mediaId'

type Source = NonNullable<Recipe['source']>

const FILES = 'files'
/**
 * One small file per model and plugin rather than one index: on a server the person's kernels, one per project they have
 * open, write here at once, and two whole indexes written at once would lose one of them.
 */
const MODELS = 'models'

const entrySchema = z.object({ plugin: z.string(), model: z.string(), asset: z.string().regex(SOURCE_ID) })

/** What `text` holds as JSON; undefined for text that is not JSON, which no schema takes. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** The name of the entry of model `model` of plugin `plugin`, which may hold any character. */
const entryName = (plugin: string, model: string) => `${createHash('sha256').update(`${plugin}\0${model}`).digest('hex')}.json`

export class KeptSources {
  readonly #dirOf: (account: string) => string | null
  readonly #warn: (message: string) => void

  /** `dirOf` answers where `account`'s copies go; null for an account that keeps none here. */
  constructor(dirOf: (account: string) => string | null, warn: (message: string) => void) {
    this.#dirOf = dirOf
    this.#warn = warn
  }

  /**
   * Keeps a copy of `file`, the project's file of `source`, for `account`, under the model and plugin it was read for.
   * A file over `SOURCE_BYTES`, which only a picture can be, is not kept, as no workflow's JSON is over it either.
   */
  async keep(account: string, source: Source, file: string): Promise<void> {
    const dir = this.#dirOf(account)
    if (dir === null) return
    if ((await stat(file)).size > SOURCE_BYTES) return this.#warn(`not keeping ${source.asset} for ${source.model}: it is over 16 MiB`)
    const kept = join(dir, FILES, source.asset)
    await mkdir(join(dir, FILES), { recursive: true })
    await mkdir(join(dir, MODELS), { recursive: true })
    const there = await stat(kept).then(
      () => true,
      (error: unknown) => {
        if (absent(error)) return false
        throw error
      },
    )
    if (!there) {
      const temp = `${kept}.${randomUUID()}.tmp`
      await copyFile(file, temp)
      await rename(temp, kept)
    }
    const { model, plugin, asset } = source
    await writeAtomic(join(dir, MODELS, entryName(plugin, model)), JSON.stringify({ plugin, model, asset }))
  }

  /**
   * The source of model `model`, of the first of `plugins` that `account` keeps a copy of it for, with the copy put into
   * `project`; undefined when they keep none. A copy that is no longer the file it was kept as, or cannot be read, is not
   * put in, and is told: the recipe is set all the same, as it was before copies were kept.
   */
  async into(
    project: Pick<Project, 'putSource' | 'putFile'>,
    account: string,
    model: string,
    plugins: Iterable<string>,
  ): Promise<Source | undefined> {
    const dir = this.#dirOf(account)
    if (dir === null) return undefined
    for (const plugin of new Set(plugins)) {
      try {
        const entry = await this.#entry(dir, plugin, model)
        if (!entry) continue
        const file = join(dir, FILES, entry.asset)
        const asset = entry.asset.endsWith('.json') ? await project.putSource(await readFile(file, 'utf8')) : await project.putFile(file)
        if (asset === entry.asset) return { model, plugin, asset }
        this.#warn(`the kept copy ${entry.asset} of ${model} has changed, so cards set to it do not carry it`)
      } catch (error) {
        this.#warn(`could not take the kept copy of ${model}: ${messageOf(error)}`)
      }
    }
    return undefined
  }

  /** The entry of model `model` of plugin `plugin` in `dir`; undefined for none, or for a damaged one, which is told. */
  async #entry(dir: string, plugin: string, model: string): Promise<z.infer<typeof entrySchema> | undefined> {
    const path = join(dir, MODELS, entryName(plugin, model))
    const text = await readFile(path, 'utf8').catch((error: unknown) => {
      if (absent(error)) return null
      throw error
    })
    if (text === null) return undefined
    const entry = entrySchema.safeParse(parsed(text))
    if (entry.success && entry.data.plugin === plugin && entry.data.model === model) return entry.data
    // A damaged entry costs the person only the file on cards they set to the model, as before they kept any.
    this.#warn(`ignoring ${path}, which is damaged`)
    return undefined
  }
}

/** The recipe in a page's or the agent's params of a node, as far as the model it names and its source go. */
type Named = { model?: unknown; source?: { model?: unknown } | undefined }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * `request` with each recipe it sends replaced by what `change` makes of it, given the card's recipe `before` for a change
 * of fields: a change of one recipe's fields or several's, a new card, which the draft recipe bar makes, and a paste,
 * which a parameter grid's cells are; any other request, or one it does not understand, as it is, for the command to
 * refuse.
 */
function mapRecipes(request: Request, doc: ProjectDocument, change: (recipe: Record<string, unknown>, before?: Named) => unknown): Request {
  const before = (id: unknown) => (typeof id === 'string' ? (readImage(doc.nodes[id])?.recipe ?? undefined) : undefined)
  const { command, args } = request
  if (!isObject(args)) return request
  if (command === 'image.setRecipe' && isObject(args['recipe']))
    return { ...request, args: { ...args, recipe: change(args['recipe'], before(args['id'])) } }
  if (command === 'image.setRecipes' || command === 'shot.edit') {
    const field = command === 'shot.edit' ? 'cards' : 'items'
    const list = args[field]
    if (!Array.isArray(list)) return request
    const items = list.map((item: unknown) =>
      isObject(item) && isObject(item['recipe'])
        ? { ...item, recipe: change(item['recipe'], field === 'cards' ? undefined : before(item['id'])) }
        : item,
    )
    return { ...request, args: { ...args, [field]: items } }
  }
  const params = args['params']
  if ((command === 'node.create' || command === 'node.setParams') && isObject(params) && isObject(params['recipe']))
    return { ...request, args: { ...args, params: { ...params, recipe: change(params['recipe']) } } }
  if (command === 'canvas.paste' && Array.isArray(args['nodes'])) {
    const nodes = args['nodes'].map((node: unknown) =>
      isObject(node) && isObject(node['params']) && isObject(node['params']['recipe'])
        ? { ...node, params: { ...node['params'], recipe: change(node['params']['recipe']) } }
        : node,
    )
    return { ...request, args: { ...args, nodes } }
  }
  return request
}

/**
 * Why a page's `request` is refused for a recipe it sends with a `source` (`Recipe.source`): a file the project does not
 * hold (`has`), or one read for another model than the recipe names, as the card's recipe `before` does when the change
 * names none; undefined when it sends no such recipe. The kernel alone puts a recipe's file into the project, and a recipe
 * carries it only while it keeps that file's model, so a page that names another sends what no card of its can hold.
 */
export function sourceRefusal(request: Request, doc: ProjectDocument, has: (asset: string) => boolean): string | undefined {
  let refusal: string | undefined
  mapRecipes(request, doc, (recipe, before) => {
    const { source } = recipe
    if (refusal !== undefined || !isObject(source)) return recipe
    if (typeof source['asset'] === 'string' && (!SOURCE_ID.test(source['asset']) || !has(source['asset'])))
      refusal = '这个项目里没有参数的来源文件，请重新拖入这个工作流'
    else if (source['model'] !== (recipe['model'] ?? before?.model)) refusal = '参数的来源文件属于另一个模型，请重新拖入这个工作流'
    return recipe
  })
  return refusal
}

/** The model `recipe` sets without that model's file, in its own fields or, failing those, the card's recipe `before`. */
function wanting(recipe: Named, before?: Named): string | undefined {
  const { model } = recipe
  return typeof model === 'string' && (recipe.source ?? before?.source)?.model !== model ? model : undefined
}

/**
 * `request` with a `source` given to each recipe it sets to a model without that model's file, wherever `sourceFor`
 * finds the file (`KeptSources.into`): in the same command, so one undo takes back the model and its file together. A
 * request that sets no such model is answered as it is, at once, so it runs in the order it came among the others.
 */
export function withKeptSources(
  request: Request,
  doc: ProjectDocument,
  sourceFor: (model: string) => Promise<Source | undefined>,
): Request | Promise<Request> {
  const wanted = new Set<string>()
  mapRecipes(request, doc, (recipe, before) => {
    const model = wanting(recipe, before)
    if (model !== undefined) wanted.add(model)
    return recipe
  })
  if (!wanted.size) return request
  return Promise.all([...wanted].map(async (model) => [model, await sourceFor(model)] as const)).then((found) => {
    const sources = new Map(found)
    return mapRecipes(request, doc, (recipe, before) => {
      const model = wanting(recipe, before)
      const source = model === undefined ? undefined : sources.get(model)
      return source ? { ...recipe, source } : recipe
    })
  })
}
