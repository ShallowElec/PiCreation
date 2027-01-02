/**
 * The project file's format, and how an older one becomes the current one. Each change to what project.json holds
 * gets the next number and a step from the one before; opening runs every step from the file's number up. A file of a
 * later number than this app knows is refused: its meaning cannot be guessed, and saving it would lose what is new.
 *
 * Each step up has one back down, for going back to an older app: only the newer app knows both formats, so it takes
 * the projects down before the older one is installed, and says what the older format cannot hold.
 */
import { equal, type ProjectDocument } from '@picreation/core'
import { editingChanges, filmTo11 } from './filmFormat'
import { APP } from './shared/aiLabel'
import { migrateCreation, oldCreation } from './shared/creationMigration'
import { filmTypeNames } from './shared/film'
import { IMAGE, promptOf, readImage, settingsFor, stepChain, type Result } from './shared/image'
import { withAvoided, withSettings } from './shared/shotWords'
import { FILM_TYPES, isFilmType, type FilmType } from './shared/nodeTypes'
import { migrateOutput, migrateStep, oldSteps } from './shared/stepMigration'
import { studioTitle, type Studio } from './shared/studio'
import { composePrompt, NOTE, replacesOwn, TEXT, TEXT_MODES, type TextMode } from './shared/text'

/** The format this app writes. */
export const FORMAT = 14

/** Also used by experimental film editors. Only their records, not the number alone, require translation. */
export const mayBeExperimental = (version: number) => version >= 7 && version <= 10

/** project.json as read, before it is checked against the current format. */
export interface RawProject {
  version: number
  /** The app version that last wrote the file; absent before format 2. */
  app?: string
  [key: string]: unknown
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Applies `change` to every picture, and `film` when given to the records of a film. */
function mapParams(file: Json, change: (params: Json, id: string) => Json, film?: (type: FilmType, params: Json) => Json): Json {
  const document = file['document']
  if (!isObject(document) || !isObject(document['nodes'])) return file
  const nodes = document['nodes']
  const changed = Object.fromEntries(
    Object.entries(nodes).map(([id, node]) => {
      if (!isObject(node)) return [id, node]
      const { type, params } = node
      if (!isObject(params)) return [id, node]
      const next = type === IMAGE ? change(params, id) : film && isFilmType(type) ? film(type, params) : params
      return [id, next === params ? node : { ...node, params: next }]
    }),
  )
  return { ...file, document: { ...document, nodes: changed } }
}

/**
 * Applies `change` to a picture's recipe and to the recipe each of its results was made from, so a picture up to date
 * stays up to date. A null recipe means imported media: no generation record to rerun.
 */
function mapRecipes(params: Json, change: (recipe: Json, historical: boolean) => unknown, result?: (r: Json) => Json): Json {
  const { recipe, results } = params
  const next = { ...params }
  if (isObject(recipe)) next['recipe'] = change(recipe, false)
  if (Array.isArray(results)) {
    next['results'] = results.map((value: unknown) => {
      if (!isObject(value)) return value
      const r = result ? result(value) : value
      const made = r['made']
      if (!isObject(made) || !isObject(made['recipe'])) return r
      const changed = change(made['recipe'], true)
      if (changed === null) {
        const { made: _record, ...rest } = r
        return rest
      }
      return changed === made['recipe'] ? r : { ...r, made: { ...made, recipe: changed } }
    })
  }
  return next
}

/** What a recipe of format 1, which has neither, reads as in format 2. */
const SHIFT_BEFORE_2 = 5
const CONTROL_BEFORE_2 = { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 }

/** Format 1 → 2: recipes follow MOSS-Image's engine (no CLIP skip; shift; the layout input's settings; '' for the model's own VAE). */
function recipeTo2(recipe: Json): Json {
  const { clipSkip: _dropped, ...rest } = recipe
  return {
    ...rest,
    vae: rest['vae'] === 'auto' ? '' : (rest['vae'] ?? ''),
    shift: rest['shift'] ?? SHIFT_BEFORE_2,
    control: rest['control'] ?? CONTROL_BEFORE_2,
  }
}

/** Only rewrite the scene objects that changed. In particular the ordered inputs still name the original models. */
function mapScene(recipe: Json, change: (item: Json, material: Json) => Json): Json {
  const creation = recipe['creation']
  if (!isObject(creation)) return recipe
  const studio = creation['studio']
  if (!isObject(studio)) return recipe
  const spec = studio['spec']
  if (!isObject(spec) || spec['kind'] !== 'scene3d' || !Array.isArray(spec['objects'])) return recipe
  const original: unknown[] = spec['objects']
  let objects = original
  for (const [i, item] of original.entries()) {
    if (!isObject(item) || !isObject(item['material'])) continue
    const next = change(item, item['material'])
    if (next === item) continue
    if (objects === original) objects = original.slice()
    objects[i] = next
  }
  if (objects === original) return recipe
  return { ...recipe, creation: { ...creation, studio: { ...studio, spec: { ...spec, objects } } } }
}

/** A texture used to replace the whole surface, including its normal map. Numeric overrides alone never did. */
function oldSwap(item: Json, material: Json): boolean {
  return (
    item['autoLevel'] === undefined &&
    material['texture'] !== undefined &&
    typeof material['roughness'] === 'number' &&
    typeof material['metalness'] === 'number'
  )
}

function surfaceTo13(item: Json, material: Json): Json {
  if (!oldSwap(item, material) || material['replaceSurface'] !== undefined) return item
  return { ...item, material: { ...material, replaceSurface: true } }
}

/**
 * The runs journal has no format number. Keep old swaps readable by the old app. Only a new swap with exactly
 * the old shape needs a marker on disk: false is stripped before the recipe is validated or used.
 */
export function journalScene(recipe: unknown, direction: 'read' | 'write'): unknown {
  if (!isObject(recipe)) return recipe
  return mapScene(recipe, (item, material) => {
    if (direction === 'read' && material['replaceSurface'] !== false) return surfaceTo13(item, material)
    if (!oldSwap(item, material)) return item
    const { replaceSurface, ...surface } = material
    if (direction === 'write' && !replaceSurface) surface['replaceSurface'] = false
    return { ...item, material: surface }
  })
}

const steps: Record<number, (file: Json) => Json> = {
  1: (file) => ({ ...mapParams(file, (params) => mapRecipes(params, recipeTo2)), version: 2 }),
  // Format 3 adds videos and sound: a recipe's output, duration and frame rate, and a result's kind, poster and cost.
  // What format 2 holds reads as pictures by those fields' defaults; the new number keeps an older app from opening,
  // and saving away, a project with videos in it.
  2: (file) => ({ ...file, version: 3 }),
  // Format 4 has no edit step kinds of its own: the four it had are the steps of the built-in plugin steps-basic.
  3: (file) => ({ ...mapParams(file, stepsTo4), version: 4 }),
  // Format 5 lets the line from a text join the picture's own prompt (`textMode`), which every result made from format 5
  // on keeps beside its recipe (`made.ownPrompt`) unless the text's words took its place, and adds notes. A picture with
  // no mode takes the text's words as they stand, as every line did in format 4, so no picture changes; the new number
  // keeps an older app from opening, and saving away, a project with either.
  4: (file) => ({ ...file, version: 5 }),
  // Format 6 adds a film's records (shared/film.ts): scripts, storyboards, cuts and what they are made of. The new number
  // keeps an older app, which knows none of them, from opening the project and showing each as a card it cannot read.
  // An output says since format 6 who made something new in it (`made.producer`), and those before are given it here.
  5: (file) => ({ ...mapParams(file, (params) => mapOutputs(params, producedTo6)), version: 6 }),
  // Format 7 keeps designs on recipes, and the editable source of a drawn control map beside its PNG.
  6: (file) => ({ ...mapParams(file, (params) => mapRecipes(params, migrateCreation)), version: 7 }),
  // Format 8 adds optional project media to recipes and editable layers and tracking to individual results.
  7: (file) => ({ ...file, version: 8 }),
  // Format 9 adds more studio operations, their analysis and additional files to individual results.
  8: (file) => ({ ...file, version: 9 }),
  // Format 10 adds local studio operations and their editable drawings, colours, tracks, timings and pages.
  9: (file) => ({ ...file, version: 10 }),
  // Format 11 keeps a reusable model beside a rendered image or video, and freezes it in a scene's inputs.
  10: (file) => ({ ...file, version: 11 }),
  // Format 12 adds editing controls, production records and explicitly bound dialogue cards. Old audio remains sound.
  11: (file) => ({ ...file, version: 12 }),
  // Format 13 adds high-resolution reconstruction and optional scene corrections. Leave old placement and overrides alone.
  12: (file) => ({ ...mapParams(file, (params) => mapRecipes(params, (recipe) => mapScene(recipe, surfaceTo13))), version: 13 }),
  // Format 14 protects results selected by an agent turn. Older choices have no such evidence.
  13: (file) => ({ ...file, version: 14 }),
}

/** Applies `change` to each of a picture's outputs that says what it was made from, and to that. */
function mapOutputs(params: Json, change: (made: Json) => Json): Json {
  const { outputs } = params
  if (!isObject(outputs)) return params
  const changed = Object.entries(outputs).map(([id, o]) => [id, isObject(o) && isObject(o['made']) ? { ...o, made: change(o['made']) } : o])
  return { ...params, outputs: Object.fromEntries(changed) }
}

/**
 * The steps in format 5 that make nothing new: they crop, turn, recolour, cut out or shorten what is there. For any other the app
 * counts as who made it, since its output does not tell whether a platform did: a file a model made must not go out as if
 * none had, and a step of a plugin not known here may well have used one. An upscale at strength 0 only enlarges.
 */
const NOTHING_NEW = new Set([
  'picreation.steps-basic:adjust',
  'picreation.steps-basic:crop',
  'picreation.steps-basic:recolor',
  'picreation.steps-basic:tone',
  'picreation.steps-video:trim',
  'picreation.step-background:remove-background',
])

function producedTo6(made: Json): Json {
  const step = isObject(made['step']) ? made['step'] : {}
  const enlarged = step['kind'] === 'picreation.steps-basic:upscale' && isObject(step['settings']) && step['settings']['strength'] === 0
  return enlarged || NOTHING_NEW.has(step['kind'] as string) ? made : { ...made, producer: APP }
}

/** A picture's steps and outputs as format 4 holds them (see shared/stepMigration.ts). */
function stepsTo4(params: Json): Json {
  const { steps, outputs } = params
  return {
    ...params,
    ...(Array.isArray(steps) ? { steps: steps.map(migrateStep) } : {}),
    ...(isObject(outputs) ? { outputs: Object.fromEntries(Object.entries(outputs).map(([id, o]) => [id, migrateOutput(o)])) } : {}),
  }
}

/** Counts what a down step drops, worded as `2 个视频结果`; each `what` starts with its measure word. */
function tally(): { lose(what: string): void; lost(): string[] } {
  const counts = new Map<string, number>()
  return {
    lose: (what) => counts.set(what, (counts.get(what) ?? 0) + 1),
    lost: () => [...counts].map(([what, n]) => `${n} ${what}`),
  }
}

/** What format 2 has no place for, by the word for it. */
const MEDIA: Record<string, string> = { video: '视频', audio: '声音' }
const mediaOf = (kind: unknown): string | undefined => (typeof kind === 'string' ? MEDIA[kind] : undefined)

/** Format 4 → 3: the steps of steps-basic as the four kinds of format 3; any other plugin's steps go. */
function to3(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  return { file: { ...mapParams(file, (params) => oldSteps(params, lose)), version: 3 }, lost: lost() }
}

/** Format 3 → 2: pictures only. Videos and sound go, with their lines in, and so do the costs, which format 2 cannot hold. */
function to2(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const pictureRecipe = (recipe: Json): Json => {
    const { output, duration: _duration, fps: _fps, ...rest } = recipe
    const media = mediaOf(output)
    if (media) lose(`组${media}参数`)
    return rest
  }
  const withoutCost = (made: Json): Json => {
    const { cost, ...rest } = made
    if (cost !== undefined) lose('条花费记录')
    return rest
  }
  const pictures = mapParams(file, (params) => {
    const { results, current, outputs } = params
    const next = { ...params }
    if (Array.isArray(results)) {
      const kept: unknown[] = []
      // Where each result before the one shown lands, so the picture goes on showing it, or for a video the picture before.
      let shown = 0
      for (const [i, r] of (results as unknown[]).entries()) {
        const media = isObject(r) ? mediaOf(r['kind']) : undefined
        if (media) {
          lose(`个${media}结果`)
          continue
        }
        if (typeof current === 'number' && i <= current) shown = kept.length
        if (!isObject(r)) {
          kept.push(r)
          continue
        }
        const { kind: _kind, duration: _duration, fps: _fps, poster: _poster, ...rest } = r
        kept.push(isObject(rest['made']) ? { ...rest, made: withoutCost(rest['made']) } : rest)
      }
      next['results'] = kept
      if (typeof current === 'number') next['current'] = shown
    }
    if (isObject(outputs)) {
      next['outputs'] = Object.fromEntries(
        Object.entries(outputs).map(([id, o]) => [id, isObject(o) && isObject(o['made']) ? { ...o, made: withoutCost(o['made']) } : o]),
      )
    }
    return mapRecipes(next, pictureRecipe)
  })
  const document = pictures['document'] as Json
  const edges = Object.entries(isObject(document['edges']) ? document['edges'] : {}).filter(([, edge]) => {
    const port = isObject(edge) && isObject(edge['to']) ? edge['to']['port'] : undefined
    if (port !== 'first' && port !== 'last') return true
    lose('条首帧或尾帧连线')
    return false
  })
  return { file: { ...pictures, version: 2, document: { ...document, edges: Object.fromEntries(edges) } }, lost: lost() }
}

/** Format 2 → 1: recipes as before MOSS-Image's engine, 'auto' for the model's own VAE, and no shift or layout settings. */
function to1(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const recipeTo1 = (recipe: Json): Json => {
    const { shift, control, ...rest } = recipe
    // Format 1 reads every recipe with these, so any other value would come back changed.
    if (shift !== undefined && shift !== SHIFT_BEFORE_2) lose('组参数的偏移')
    if (control !== undefined && !equal(control, CONTROL_BEFORE_2)) lose('组参数的构图设置')
    return { ...rest, vae: rest['vae'] === '' ? 'auto' : rest['vae'] }
  }
  return { file: { ...mapParams(file, (params) => mapRecipes(params, recipeTo1)), version: 1 }, lost: lost() }
}

/**
 * Format 5 → 4: in format 4 a text's line gives the picture the text's words as they stand, so a line that joins them
 * with the picture's own prompt, before or after it or where they say `{prompt}`, goes, the joined words written into
 * that prompt, which keeps every picture drawn from the same words. Notes go, as format 4 has no type for them. A
 * result's `made.ownPrompt` stays: format 4 reads past it.
 */
function to4(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const document = isObject(file['document']) ? file['document'] : {}
  const nodes = isObject(document['nodes']) ? document['nodes'] : {}
  const paramsOf = (id: unknown, type: string): Json | undefined => {
    const node = typeof id === 'string' ? nodes[id] : undefined
    return isObject(node) && node['type'] === type && isObject(node['params']) ? node['params'] : undefined
  }
  // The words a line joins to each picture's prompt, and how; those lines go.
  const joins = new Map<string, { words: string; mode: TextMode | undefined }>()
  const edges = Object.entries(isObject(document['edges']) ? document['edges'] : {}).filter(([, edge]) => {
    if (!isObject(edge) || !isObject(edge['from']) || !isObject(edge['to']) || edge['to']['port'] !== 'prompt') return true
    const words = paramsOf(edge['from']['node'], TEXT)?.['text']
    const stored = paramsOf(edge['to']['node'], 'image')?.['textMode']
    const mode = TEXT_MODES.find((m) => m === stored)
    if (typeof words !== 'string' || replacesOwn(words, mode)) return true
    joins.set(edge['to']['node'] as string, { words, mode })
    lose('条和图片提示词拼接的连线')
    return false
  })
  const pictures = mapParams(file, (params, id) => {
    const { textMode: _mode, ...rest } = params
    const join = joins.get(id)
    const recipe = rest['recipe']
    return join && isObject(recipe) && typeof recipe['prompt'] === 'string'
      ? { ...rest, recipe: { ...recipe, prompt: composePrompt(recipe['prompt'], join.words, join.mode) } }
      : rest
  })
  const changed = pictures['document'] as Json
  const kept = Object.entries(changed['nodes'] as Json).filter(([, node]) => {
    if (!isObject(node) || node['type'] !== NOTE) return true
    lose('张便签')
    return false
  })
  const without = { ...changed, nodes: Object.fromEntries(kept), edges: Object.fromEntries(edges) }
  return { file: { ...pictures, version: 4, document: without }, lost: lost() }
}

/** The measure words of the film records that do not take 个. */
const MEASURE: Partial<Record<FilmType, string>> = { story: '份', review: '条', export: '条' }

/**
 * Format 6 → 5: the canvas stays; every record of the film goes, as no older app knows one, and so does who made an
 * output, which its file says itself since format 6. A picture that followed a shot has the shot's words as its own
 * prompt then, and any picture what its settings look like, which keeps it what it would be made from but for the pictures
 * of those, and none says when it came to its shot or that its prompt was
 * once the shot's. A layout input is a control map there, so one that is a picture would be followed as it is.
 */
function to5(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const maps = mapParams(file, (params) =>
    mapRecipes(params, (recipe) => {
      if (!isObject(recipe['control'])) return recipe
      const { from, ...control } = recipe['control']
      if (from === 'picture') lose('组参数的构图输入图片')
      return { ...recipe, control }
    }),
  )
  const document = maps['document'] as Json
  const typeOf = (node: unknown) => FILM_TYPES.find((type) => isObject(node) && node['type'] === type)
  const entries = Object.entries(document['nodes'] as Json)
  for (const type of FILM_TYPES)
    for (const [, node] of entries) if (typeOf(node) === type) lose((MEASURE[type] ?? '个') + filmTypeNames[type])
  const film = { nodes: document['nodes'], edges: {} } as ProjectDocument
  const written = mapParams(maps, ({ shotSince: _since, lastWords: _last, cast: _cast, castOut: _out, ...params }, id) => {
    const recipe = readImage(film.nodes[id])?.recipe
    const settings = recipe ? settingsFor(film, id, recipe) : []
    const { text, follows } = promptOf(film, id)
    const says = follows || settings.length
    const words = says && recipe && { prompt: withSettings(text, settings), negative: withAvoided(recipe.negative, settings) }
    const own = words ? { ...params, recipe: { ...(params['recipe'] as Json), ...words } } : params
    return mapOutputs(stepsTo5(own, lose), ({ producer: _producer, ...made }) => made)
  })
  const { nodes, ...rest } = written['document'] as Json
  const kept = Object.fromEntries(Object.entries(nodes as Json).filter(([, node]) => !typeOf(node)))
  return { file: { ...maps, version: 5, document: { ...rest, nodes: kept } }, lost: lost() }
}

/**
 * A picture's edit steps as format 5 holds them: of all the results a step has, those of the run the one in use is of,
 * which an older app takes for the step's, and nothing of what a tool was set to and did not run (`Step.draft`).
 */
function stepsTo5(params: Json, lose: (what: string) => void): Json {
  const p = readImage({ id: '', type: IMAGE, position: { x: 0, y: 0 }, params })
  const inUse = new Map(p ? stepChain(p).map((l) => [l.step.id, l.used]) : [])
  const madeAt = (v: unknown) => (isObject(v) && isObject(v['made']) ? v['made']['at'] : undefined)
  const oneRun = (id: string, output: unknown): unknown => {
    if (!isObject(output) || !isObject(output['made']) || !Array.isArray(output['variants'])) return output
    const { variants, ...named } = output
    const used = inUse.get(id)
    const chosen = variants.find((v) => used && isObject(v) && v['asset'] === used.asset && madeAt(v) === used.made.at) ?? named
    const at = madeAt(chosen)
    const run = (variants as unknown[]).flatMap((v) => {
      if (!isObject(v) || !isObject(v['made'])) return [v]
      const { made: _made, ...result } = v
      const { seed } = v['made']
      if (madeAt(v) === at) return [seed === undefined ? result : { ...result, seed }]
      lose('个编辑步骤的旧结果')
      return []
    })
    return run.length > 1 ? { ...(chosen as Json), variants: run } : chosen
  }
  const ran = (step: unknown): unknown[] => {
    if (!isObject(step) || step['draft'] === undefined) return [step]
    lose('个还没运行的编辑')
    return []
  }
  const { outputs, steps } = params
  return {
    ...params,
    ...(isObject(outputs) ? { outputs: Object.fromEntries(Object.entries(outputs).map(([id, o]) => [id, oneRun(id, o)])) } : {}),
    ...(Array.isArray(steps) ? { steps: steps.flatMap(ran) } : {}),
  }
}

/** Format 7 → 6: the rasterized control map and its lines still work, but the source cannot be edited there. */
function to6(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const raster = (result: Json) => {
    if (result['drawing'] === undefined) return result
    lose('份可编辑的控制图源稿')
    const { drawing: _source, ...rest } = result
    return rest
  }
  const pictures = mapParams(file, (params) => mapRecipes(params, (recipe) => oldCreation(recipe, lose), raster))
  return { file: { ...pictures, version: 6 }, lost: lost() }
}

/** Format 7's strict film sources have no frame rate. The cut, the export and a picture's result keep their own. */
function filmTo7(lose: (what: string) => void) {
  const source = (s: Json) => {
    if (s['fps'] === undefined) return s
    lose('处影片素材的原始帧率（保留剪辑和导出帧率）')
    const { fps: _fps, ...rest } = s
    return rest
  }
  const field = (p: Json, key: string, change: (item: Json) => Json): Json => {
    const value = p[key]
    if (isObject(value)) return { ...p, [key]: change(value) }
    if (Array.isArray(value)) return { ...p, [key]: value.map((item: unknown) => (isObject(item) ? change(item) : item)) }
    return p
  }
  const sourced = (p: Json) => field(p, 'source', source)
  return (type: FilmType, p: Json) => {
    if (type === 'material') return sourced(p)
    if (type === 'entity') return field(p, 'revisions', (r) => field(r, 'references', source))
    if (type === 'cut') return field(field(p, 'clips', sourced), 'sounds', sourced)
    if (type === 'export') return field(field(p, 'video', source), 'stills', source)
    return p
  }
}

/** Format 8 → 7: the composite or processed video is already the main asset, independent of its editable sources. */
function to7(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const ordinary = (recipe: Json) => {
    const creation = recipe['creation']
    if (!isObject(creation) || creation['studio'] === undefined) return recipe
    lose('组创作工具参数和输入素材（旧版只能按普通参数重跑）')
    const { studio: _studio, ...design } = creation
    const { creation: _creation, ...rest } = recipe
    return Object.keys(design).length ? { ...rest, creation: design } : rest
  }
  const flattened = (result: Json) => {
    if (result['layers'] === undefined && result['tracking'] === undefined) return result
    const { layers, tracking, ...rest } = result
    if (layers !== undefined) lose('组可编辑图层（保留合成图）')
    if (tracking !== undefined) lose('组追踪蒙版和轨迹（保留结果视频）')
    return rest
  }
  const pictures = mapParams(file, (params) => mapRecipes(params, ordinary, flattened), filmTo7(lose))
  return { file: { ...pictures, version: 7 }, lost: lost() }
}

const addedIn9 = [
  'ocr',
  'retype',
  'concept',
  'videoEdit',
  'remake',
  'separate',
  'colorize',
  'fusion',
  'retarget',
  'spatial',
  'lip',
] as const

const addedIn10 = ['ink', 'pins', 'vector', 'align', 'voice', 'grade', 'tryon', 'matte', 'clean', 'manga', 'tween', 'keyer'] as const
const analysisIn10 = [
  ['pinFrames', '组多点追踪轨迹'],
  ['art', '份可编辑矢量图'],
  ['words', '份台词时码'],
  ['lut', '份调色查找表'],
  ['pages', '份漫画分格与对白'],
] as const

const addedIn11 = ['model3d', 'scene3d'] as const

/** The runs journal keeps both project recipes and submitted specs, and cannot be flattened like a saved card. */
export function newerStudio(to: number, spec?: Studio['spec'], data?: Result['studioData']): boolean {
  const kind = spec?.kind
  if (kind === undefined && data === undefined) return false
  if (to < 8) return true
  if (to < 13 && spec?.kind === 'model3d' && spec.resolution === 1024) return true
  if (to < 13 && spec?.kind === 'scene3d' && spec.objects.some((o) => o.autoLevel !== undefined || newerSurface(o.material))) return true
  if (to < 9 && (data !== undefined || addedIn9.some((k) => k === kind))) return true
  if (to < 11 && addedIn11.some((k) => k === kind)) return true
  return to < 10 && (addedIn10.some((k) => k === kind) || (data !== undefined && analysisIn10.some(([k]) => data[k] !== undefined)))
}

/** The preview and any ordinary attachments remain usable, even on a result detached from its recipe. */
function resultTo10(result: Json, lose: (what: string) => void): Json {
  if (result['mesh'] === undefined) return result
  lose('份可复用的 3D 模型引用（保留渲染成品，恢复备份前请勿清理未使用的文件）')
  const { mesh: _mesh, ...rest } = result
  return rest
}

/** Format 9 still holds all the ordered attachments and its own analysis, even without a generation record. */
function resultTo9(result: Json, lose: (what: string) => void): Json {
  const data = result['studioData']
  if (!isObject(data)) return result
  let kept = data
  for (const [key, what] of analysisIn10) {
    if (data[key] === undefined) continue
    lose(what)
    if (kept === data) kept = { ...data }
    delete kept[key]
  }
  if (kept === data) return result
  const { studioData: _data, ...rest } = result
  if (Object.keys(kept).length) rest['studioData'] = kept
  return rest
}

function resultTo8(result: Json, lose: (what: string) => void): Json {
  if (result['studioData'] === undefined && result['extras'] === undefined) return result
  const { studioData, extras, ...rest } = result
  if (studioData !== undefined) {
    if (isObject(studioData) && studioData['lines'] !== undefined) lose('份文字识别与校对结果')
    else if (isObject(studioData) && studioData['instances'] !== undefined) lose('组语义选区数据')
    else if (isObject(studioData) && studioData['cameras'] !== undefined) lose('组相机参数')
    else lose('份创作工具分析数据')
  }
  if (Array.isArray(extras)) {
    for (let i = 0; i < extras.length; i++) lose('份附加素材引用（恢复备份前请勿清理未使用的文件）')
  } else if (extras !== undefined) lose('组损坏的附加素材引用')
  return rest
}

const studioFormats = {
  8: { added: addedIn9, keep: resultTo8 },
  9: { added: addedIn10, keep: resultTo9 },
  10: { added: addedIn11, keep: resultTo10 },
}

/**
 * A model may also accept ordinary prompts. Neither running the card nor taking back a result's settings may
 * silently start that different job. Keep the media as imported and remove only settings unknown to the older app.
 */
function studioTo(file: Json, version: keyof typeof studioFormats): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const { added, keep } = studioFormats[version]
  const toolOf = (recipe: unknown) => {
    const creation = isObject(recipe) && recipe['creation']
    const studio = isObject(creation) && creation['studio']
    const spec = isObject(studio) && studio['spec']
    if (!isObject(spec)) return
    return added.find((k) => k === spec['kind'])
  }
  const output = (result: Json) => {
    const made = result['made']
    const tool = isObject(made) && toolOf(made['recipe'])
    if (!tool) return keep(result, lose)
    lose(`条「${studioTitle[tool]}」生成记录（保留成品，无法复用参数）`)
    const { made: _record, ...rest } = result
    return keep(rest, lose)
  }
  const pictures = mapParams(file, (params) =>
    mapRecipes(
      params,
      (recipe) => {
        const tool = toolOf(recipe)
        if (!tool) return recipe
        const title = studioTitle[tool]
        const results = params['results']
        lose(
          Array.isArray(results) && !results.length
            ? `份「${title}」草稿（旧版只能保留空卡片）`
            : `张「${title}」卡片的参数${tool === 'voice' ? '' : '和输入素材'}（旧版无法重跑）`,
        )
        return null
      },
      output,
    ),
  )
  return { file: { ...pictures, version }, lost: lost() }
}

/** Film records started in 6. Only the experimental writers of 7–10 could have saved the newer controls before 12. */
function experimentalEdits(file: RawProject) {
  if (file.version >= 12) return
  const changes = editingChanges(file)
  if (!changes.records.length) return
  if (!mayBeExperimental(file.version)) throw new Error('项目格式与剪辑数据不符，已保留原文件。请用保存它的版本检查剪辑或恢复备份')
  return changes
}

/** Those editors branched from format 6, before designs moved from plugins onto the recipe. Never replace a newer design. */
function experimentalDesigns(file: Json): Json {
  const design = (recipe: Json) => {
    if (recipe['creation'] !== undefined) return recipe
    const moved = migrateCreation(recipe)
    return isObject(moved) && moved['creation'] !== undefined ? moved : recipe
  }
  return mapParams(file, (params) => mapRecipes(params, design))
}

function to11(file: Json, changes = editingChanges(file)): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const document = filmTo11(changes, lose)
  const old = { ...file, document, version: 11 }
  if (!changes.speech) return { file: old, lost: lost() }
  // Dropping only the binding would let the older app send the script as a sound-effect prompt, even via a past take.
  const pictures = mapParams(old, (params) =>
    mapRecipes(params, (recipe, historical) => {
      if (recipe['speech'] === undefined) return recipe
      lose(historical ? '条文字配音生成记录和引擎绑定（保留录音）' : '份文字配音参数和引擎绑定（旧版无法重跑）')
      return null
    }),
  )
  return { file: pictures, lost: lost() }
}

function newerSurface(material: Json): boolean {
  return (
    material['roughness'] === undefined ||
    material['metalness'] === undefined ||
    (material['texture'] !== undefined && !material['replaceSurface'])
  )
}

/** Format 12 can still edit the scene and use every GLB. It requires fixed surface values and knows no auto-level. */
function to12(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const scene = (item: Json, material: Json) => {
    if (item['autoLevel'] === undefined && material['replaceSurface'] === undefined && !newerSurface(material)) return item
    const { autoLevel, ...rest } = item
    const { replaceSurface, ...surface } = material
    if (autoLevel) lose('处三维物体自动调平与落地（保留手动变换）')
    if (surface['roughness'] === undefined) lose('处模型原始粗糙度（旧版改用 0.6）')
    if (surface['metalness'] === undefined) lose('处模型原始金属度（旧版改用 0）')
    if (surface['texture'] !== undefined && !replaceSurface) lose('处换贴图时保留的原始材质细节（旧版替换整个表面）')
    return { ...rest, material: { ...surface, roughness: surface['roughness'] ?? 0.6, metalness: surface['metalness'] ?? 0 } }
  }
  const convert = (recipe: Json, historical: boolean) => {
    const creation = recipe['creation']
    const studio = isObject(creation) && creation['studio']
    const spec = isObject(studio) && studio['spec']
    if (isObject(spec) && spec['kind'] === 'model3d' && spec['resolution'] === 1024) {
      lose(historical ? '条 1024 建模生成记录（保留预览和模型，无法复用参数）' : '份 1024 建模参数和输入图片引用（旧版无法重跑）')
      return null
    }
    return isObject(spec) && spec['kind'] === 'scene3d' ? mapScene(recipe, scene) : recipe
  }
  return { file: { ...mapParams(file, (params) => mapRecipes(params, convert)), version: 12 }, lost: lost() }
}

/** Format 13 can show all the results but can discard an older one on the next instant preview. */
function to13(file: Json): { file: Json; lost: string[] } {
  const { lose, lost } = tally()
  const unpin = (result: Json) => {
    if (!isObject(result['made']) || result['made']['kept'] !== true) return result
    const { kept: _, ...made } = result['made']
    return { ...result, made }
  }
  const picture = (params: Json) => {
    if (!isObject(params['outputs'])) return params
    const outputs = { ...params['outputs'] }
    for (const [id, output] of Object.entries(outputs)) {
      if (!isObject(output)) continue
      let next = unpin(output)
      const variants = output['variants']
      if (Array.isArray(variants)) {
        const old = variants.map((v: unknown) => (isObject(v) ? unpin(v) : v))
        if (old.some((v, i) => v !== variants[i])) next = { ...next, variants: old }
      }
      if (next !== output) {
        outputs[id] = next
        lose('个编辑步骤的撤销保护（保留现有结果，旧版再次预览时可能清除旧结果）')
      }
    }
    return { ...params, outputs }
  }
  return { file: { ...mapParams(file, picture), version: 13 }, lost: lost() }
}

/** `down[n]` turns format n + 1 into n and says what format n cannot hold. A format without one cannot be gone back from. */
const down: Record<number, (file: Json) => { file: Json; lost: string[] }> = {
  13: to13,
  12: to12,
  11: to11,
  10: (file) => studioTo(file, 10),
  9: (file) => studioTo(file, 9),
  8: (file) => studioTo(file, 8),
  7: to7,
  6: to6,
  5: to5,
  4: to4,
  3: to3,
  2: to2,
  1: to1,
}

function formatOf(file: RawProject): number {
  if (!Number.isInteger(file.version) || file.version < 1) throw new Error('项目文件已损坏，无法读取')
  if (file.version > FORMAT) {
    throw new Error(`这个项目来自${file.app ? ` PiCreation ${file.app}` : '更新的 PiCreation'}：更新应用后再打开`)
  }
  return file.version
}

/** Brings a project file up to the current format, or refuses one written by a later app. */
export function migrate(file: RawProject): RawProject {
  const from = formatOf(file)
  let current: Json = experimentalEdits(file) ? experimentalDesigns(file) : file
  for (let version = from; version < FORMAT; version++) {
    const step = steps[version]
    if (!step) throw new Error(`no way from project format ${version} to ${version + 1}`)
    current = step(current)
  }
  return current as RawProject
}

/**
 * Takes a project file down to format `to`, for an older app, with what that drops in words for the user. A file at
 * `to` or below comes back as it is, unless an experimental editor used that number for records the older app cannot read.
 */
export function downgrade(file: RawProject, to: number): { file: RawProject; lost: string[] } {
  let current: Json = file
  let from = formatOf(file)
  const lost: string[] = []
  // The library can roll back unopened projects. Convert their edits even when the target number is the same or higher.
  if (from <= to && !mayBeExperimental(from)) return { file, lost }
  const changes = to < 12 && experimentalEdits(file)
  if (changes) {
    const next = to11(file, changes)
    current = experimentalDesigns(next.file)
    lost.push(...next.lost)
    from = 11
  }
  for (let version = from; version > to; version--) {
    const step = down[version - 1]
    if (!step) throw new Error(`no way from project format ${version} to ${version - 1}`)
    const next = step(current)
    current = next.file
    lost.push(...next.lost)
  }
  return { file: current as RawProject, lost }
}
