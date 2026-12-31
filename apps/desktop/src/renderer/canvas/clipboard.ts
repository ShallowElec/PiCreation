/**
 * Pictures on the clipboard: what ⌘C puts there and ⌘V reads back, so a copy survives switching projects. Other apps
 * get the prompts as plain text; the cards travel as JSON inside the HTML beside it (`transfer`), as design tools keep
 * their own data there, so a text field pasted into gets words and never the data. The connections among the copied
 * pictures go with them; connections to pictures left behind do not, so a picture copied without the text that feeds
 * its prompt carries the words it is made from in its own recipe instead, and one that follows a shot of a film carries
 * what the shot says beside it (`settledIn`).
 * The text can be pasted anywhere, so it names no path: its models by hash or name (`pathFreeChanges`), and not the
 * project it was copied from, whose files a paste finds by their hashes among the person's projects.
 */
import type { ProjectDocument } from '@picreation/core'
import { choicesNamed, pathFreeChanges, type StepFields } from '@picreation/kernel/shared/exported'
import {
  cardTitle,
  IMAGE,
  PROMPT,
  promptOf,
  promptSource,
  readImage,
  runRecipe,
  settingsFor,
  storedTextMode,
  type Offering,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { MESH_ID, SOURCE_ID } from '@picreation/kernel/shared/mediaId'
import { settingsNamed, shotAt, type ShotSetting } from '@picreation/kernel/shared/shotPlaces'
import { withAvoided, withSettings } from '@picreation/kernel/shared/shotWords'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { composePrompt, readText, readWords } from '@picreation/kernel/shared/text'
import type { Point, Rect } from './camera'
import { bounds, cardRect, clearSpot, nodeRect } from './geometry'

export interface Copied {
  kind: 'picreation/pictures'
  /**
   * `words`: what the shot that the picture follows says, its prompt where its shot is not; `title`: what it is called for
   * that shot, its name there; `settings`: those it goes by.
   */
  nodes: {
    key: string
    type: string
    position: Point
    params: Record<string, unknown>
    words?: string
    title?: string
    settings?: readonly ShotSetting[]
  }[]
  edges: { from: string; to: string; port: string; fromPort: string }[]
}

/**
 * The cards of `ids` as copied, `fields` giving each edit step kind's settings. What a person's tool is set to and did not
 * run (`Step.draft`) stays with the card it is on.
 */
export function copy(doc: ProjectDocument, ids: Iterable<string>, fields: StepFields): Copied | null {
  const chosen = new Set([...ids].filter((id) => doc.nodes[id]))
  if (chosen.size === 0) return null
  return {
    kind: 'picreation/pictures',
    nodes: [...chosen].flatMap((id) => {
      const node = doc.nodes[id]
      if (!node) return []
      const read = readImage(node)
      if (!read) return [{ key: id, type: node.type, position: node.position, params: node.params }]
      const p = { ...read, steps: stepsOf(read) }
      const source = promptSource(doc, id)
      const drawn = p.recipe && source && !chosen.has(source.edge.from.node) ? { ...p, recipe: runRecipe(doc, id, p.recipe, []) } : p
      const params = {
        ...node.params,
        ...(drawn === p ? {} : { recipe: drawn.recipe }),
        ...(p.steps.length === read.steps.length ? {} : { steps: p.steps }),
        ...pathFreeChanges(drawn, fields),
      }
      const { text, follows } = promptOf(doc, id, drawn.recipe)
      const settings = drawn.recipe ? settingsFor(doc, id, drawn.recipe) : []
      const title = cardTitle(doc, read)
      const beside = { ...(follows && { words: text }), ...(title !== read.name && { title }), ...(settings.length && { settings }) }
      return [{ key: id, type: node.type, position: node.position, params, ...beside }]
    }),
    edges: Object.values(doc.edges)
      .filter((e) => chosen.has(e.from.node) && chosen.has(e.to.node))
      .map((e) => ({ from: e.from.node, to: e.to.node, port: e.to.port, fromPort: e.from.port })),
  }
}

/**
 * The copied cards as they go into `doc`: one of a shot goes on following it where `doc` has the shot, and elsewhere, as
 * in another project, is of no shot and has what the shot said as its own prompt, and the name it showed as
 * its own. The settings it went by stay its own where `doc` has them, and elsewhere it says of them what they look like.
 */
export function settledIn(nodes: Copied['nodes'], doc: ProjectDocument): Omit<Copied['nodes'][number], 'words' | 'title' | 'settings'>[] {
  return nodes.map(({ words, title, settings = [], ...node }) => {
    const { shotId, shotSince: _since, lastWords: _last, ...params } = node.params
    if (typeof shotId === 'string' && shotAt(doc.nodes, shotId)) return { ...node, params: { ...params, shotId } }
    if (typeof shotId !== 'string' && !settings.length) return node
    const { cast: _cast, castOut: _out, ...named } = params
    const rest = { ...named, ...(title !== undefined && { name: title }) }
    const here = settingsNamed(doc.nodes, settings)
    const gone = settings.filter(({ entityId }) => !here.some((one) => one.entityId === entityId))
    const recipe = params.recipe as Recipe | null
    if (!recipe) return { ...node, params: rest }
    const prompt = withSettings(words ?? recipe.prompt, gone)
    const cast = here.map(({ entityId, revisionId }) => ({ entityId, revisionId }))
    return {
      ...node,
      params: { ...rest, recipe: { ...recipe, prompt, negative: withAvoided(recipe.negative, gone) }, ...(cast.length && { cast }) },
    }
  })
}

/**
 * The copied pictures with each edit step model and ControlNet that the copy named by its file's name alone named again
 * as the choice of `info` of that name (`choicesNamed`), so a paste on the machine of the copy keeps them.
 */
export function namedHere(nodes: Copied['nodes'], info: Offering, fields: StepFields): Copied['nodes'] {
  return nodes.map((n) => {
    const p = readImage({ id: n.key, type: n.type, position: n.position, params: n.params as never })
    return p ? { ...n, params: { ...n.params, ...choicesNamed(p, info, fields) } } : n
  })
}

/** The HTML attribute that holds the copied cards, as URI-encoded JSON: no quote or ampersand to escape. */
const DATA = 'data-picreation-pictures'

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * What goes on the clipboard for `copied`: its prompts and notes, once each, as plain text, and the cards in HTML around
 * them. A picture a copied text feeds gives the words it is drawn from, its own joined with the text's.
 */
export function transfer(copied: Copied): { text: string; html: string } {
  const shots = new Map(copied.nodes.map((n) => [n.key, n.words]))
  const nodes = new Map(copied.nodes.map((n) => [n.key, { id: n.key, type: n.type, position: n.position, params: n.params as never }]))
  const fed = new Map(copied.edges.flatMap((e) => (e.port === PROMPT ? [[e.to, e.from] as const] : [])))
  const prompts = [...nodes.values()].flatMap((node) => {
    const own = shots.get(node.id) ?? readImage(node)?.recipe?.prompt ?? ''
    const text = readText(nodes.get(fed.get(node.id) ?? ''))
    const words = readWords(node)?.text ?? (text ? composePrompt(own, text.text, storedTextMode(node)) : own)
    return words.trim() ? [words.trim()] : []
  })
  const text = [...new Set(prompts)].join('\n\n')
  return { text, html: `<span ${DATA}="${encodeURIComponent(JSON.stringify(copied))}">${escapeHtml(text)}</span>` }
}

/** The HTML attribute that holds a recipe file 复制参数 copied, as URI-encoded JSON, as `DATA` holds copied cards. */
const RECIPES = 'data-picreation-recipes'

/**
 * What 复制参数 puts on the clipboard: `text`, the settings as other tools read them (`recipeText`), as plain text, and
 * the recipe file `json` in HTML around it, which a paste here reads back (`readRecipes`) rather than the text.
 */
export function recipesTransfer(json: string, text: string): { text: string; html: string } {
  return { text, html: `<span ${RECIPES}="${encodeURIComponent(json)}">${escapeHtml(text)}</span>` }
}

/** The recipe file in the clipboard's HTML, as `recipesTransfer` put it there; '' when there is none. */
export function readRecipes(html: string): string {
  const found = new RegExp(`${RECIPES}="([^"]*)"`).exec(html)?.[1]
  if (!found) return ''
  try {
    return decodeURIComponent(found)
  } catch {
    return '' // mangled on the way: no recipe file to paste
  }
}

/**
 * The clipboard's HTML as copied pictures, or null when it is anything else. The system may wrap the fragment in a
 * document of its own (Windows does), so the attribute is looked for rather than the whole HTML read.
 */
export function readCopied(html: string): Copied | null {
  const found = new RegExp(`${DATA}="([^"]*)"`).exec(html)?.[1]
  if (!found) return null
  try {
    const value = JSON.parse(decodeURIComponent(found)) as Partial<Copied>
    return value.kind === 'picreation/pictures' && Array.isArray(value.nodes) && Array.isArray(value.edges) ? (value as Copied) : null
  } catch {
    return null // mangled on the way: no pictures to paste
  }
}

/**
 * The copied pictures moved so that together they are centred on `at`, or on the nearest place there clear of the cards
 * at `others` (`clearSpot`), keeping their places to one another: pasting twice in one place does not stack the copies.
 * Inside world box `view` when there is such a place there, as a new card lands clear of the tool rail and the window's
 * edges.
 */
export function placed(copied: Copied, at: Point, others: Rect[], view?: Rect): Copied['nodes'] {
  const rects = copied.nodes.map((n) => {
    const node = { id: n.key, type: n.type, position: n.position, params: n.params as never }
    const p = readImage(node)
    return p ? nodeRect(node, p) : cardRect(node)
  })
  const box = bounds(rects) ?? { x: at.x, y: at.y, w: 0, h: 0 }
  const middle = clearSpot(at, box, others, view)
  const dx = middle.x - (box.x + box.w / 2)
  const dy = middle.y - (box.y + box.h / 2)
  return copied.nodes.map((n) => ({ ...n, position: { x: n.position.x + dx, y: n.position.y + dy } }))
}

type Media = { asset?: unknown; poster?: unknown; mesh?: unknown; drawing?: { base?: unknown } }
/** The files a copied recipe keeps independently of its lines on the canvas. */
type Sourced = { source?: Media; creation?: { studio?: { spec?: { kind?: unknown; objects?: unknown }; media?: Media[] } } }
type CopiedResult = Media & { made?: { recipe?: Sourced | null }; layers?: Media[]; tracking?: { mask?: Media }; extras?: Media[] }
/** An edit step's call as a copied card may hold it, whose settings may name files; and a result a step made with one. */
type Called = { settings?: Record<string, unknown> }
type Stepped = Media & { made?: { step?: Called } }

/**
 * Every file the copied pictures refer to, so they can be brought over from another project: their pictures and the
 * workflow file a recipe's model came from, the card's own or the one a result was made with, which 用这张的参数 sends back.
 */
export function assetsOf(copied: Copied): string[] {
  const found = new Set<string>()
  // A video's poster is a file of its own beside the video.
  const add = (m: Media) => {
    // A plugin's node type keeps params nothing checks, and the kernel refuses a paste naming anything but asset ids.
    for (const v of [m.asset, m.poster, m.drawing?.base]) if (typeof v === 'string' && SOURCE_ID.test(v)) found.add(v)
  }
  const model = (m: Media) => {
    if (typeof m.mesh === 'string' && MESH_ID.test(m.mesh)) found.add(m.mesh)
  }
  const sources = (recipe: Sourced | null | undefined, image: boolean) => {
    if (recipe?.source) add(recipe.source)
    const studio = recipe?.creation?.studio
    if (!Array.isArray(studio?.media)) return
    const objects = image && studio.spec?.kind === 'scene3d' && studio.spec.objects
    for (const [i, m] of studio.media.entries()) {
      add(m)
      if (Array.isArray(objects) && i < objects.length) model(m)
    }
  }
  for (const n of copied.nodes) {
    const image = n.type === IMAGE
    const { results = [], recipe } = n.params as { results?: CopiedResult[]; recipe?: Sourced | null }
    for (const r of results) {
      add(r)
      if (image) model(r)
      sources(r.made?.recipe, image)
      if (Array.isArray(r.layers)) r.layers.forEach(add)
      if (r.tracking?.mask) add(r.tracking.mask)
      if (Array.isArray(r.extras)) r.extras.forEach(add)
    }
    sources(recipe, image)
    // Edit steps keep files of their own: every result each step has, any of which can be chosen later, and those the
    // settings name, such as a painted mask: the step's own, and the ones each result was made with, which choosing it
    // brings back.
    const { outputs = {}, steps = [] } = n.params as { outputs?: Record<string, Stepped & { variants?: Stepped[] }>; steps?: Called[] }
    const made = Object.values(outputs).flatMap((o) => [o, ...(o.variants ?? [])])
    made.forEach(add)
    for (const st of [...steps, ...made.map((r) => r.made?.step)])
      for (const v of Object.values(st?.settings ?? {})) if (typeof v === 'string' && SOURCE_ID.test(v)) found.add(v)
  }
  return [...found]
}

/**
 * `copied` with no recipe naming a workflow file of `missing`, which no project had to bring over: the card then lacks
 * its model, as an imported recipe may, where the kernel would refuse a paste naming a file the project does not hold.
 * A result's recipe loses it too, so 用这张的参数 on it is not refused, and the result stays as fresh as the card's recipe.
 */
export function withoutSources(copied: Copied, missing: readonly string[]): Copied {
  const strip = <R extends Sourced | null | undefined>(recipe: R): R => {
    if (!recipe?.source || !missing.some((id) => id === recipe.source?.asset)) return recipe
    const { source: _source, ...rest } = recipe
    return rest as R
  }
  const nodes = copied.nodes.map((n) => {
    const { recipe, results } = n.params as { recipe?: Sourced | null; results?: { made?: { recipe?: Sourced | null } }[] }
    const params: Record<string, unknown> = { ...n.params }
    if (recipe !== undefined) params.recipe = strip(recipe)
    if (Array.isArray(results))
      params.results = results.map((r) => (r.made?.recipe ? { ...r, made: { ...r.made, recipe: strip(r.made.recipe) } } : r))
    return { ...n, params }
  })
  return { ...copied, nodes }
}
