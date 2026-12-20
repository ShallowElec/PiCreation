/**
 * Recipe files (`.picreation-recipe.json`): how a set of pictures was made, without the pictures, to share or keep and
 * make again in any project. Importing one adds the pictures with their recipes, not yet made, and the lines among them.
 *
 * Version 2:
 *
 * ```
 * { app: 'PiCreation', kind: 'recipes', version: 2, exported: ISO date,
 *   pictures: [{
 *     name, size (width on the canvas), position (its top-left corner, from the middle of all of them),
 *     model: { id, name? } — the model's id, which for a hashed file is `sha256:<hex>` and so finds the same file on
 *            another machine, and the name a backend gave it, for a reader whose backends do not have it,
 *     recipe: the whole recipe (what it makes, description, what must not appear, model id, tier, sampler, scheduler,
 *             steps, CFG, shift, seed, size, count, a video's length and frame rate, LoRAs, VAE, redraw strength,
 *             layout control); one written before videos reads as a picture's,
 *     edits: the edit steps, in order, each { id, on, kind: <plugin>:<step>, version, settings }; their outputs are
 *            pictures and stay out, and a setting that names a file of the project (a painted mask) is null,
 *     no id holds a path: a file the picture knows no hash of goes by its name, with a ref (exported.ts),
 *     inputs: [{ role, name of the picture it came from, from: that picture's index here when it is in the file }] }] }
 * ```
 *
 * Version 1 was the same with the edit steps as project format 3 kept them, which read as they would there.
 *
 * An input from a picture outside the file keeps only its name and role and is not connected on import.
 */
import type { ProjectDocument } from '@picreation/core'
import { explainIssues, type FieldTitles } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import {
  freshness,
  IMAGE,
  inputEdges,
  olderMade,
  OUT,
  readImage,
  RECIPE_TITLES,
  recipeSchema,
  roles,
  runRecipe,
  type ImageParams,
  type Recipe,
} from './image'
import { exportedMade, exportedStep, type StepFields } from './exported'
import { autoV2, pathFreeRecipe, refHash } from './models'
import { migrateStep } from './stepMigration'
import { stepSchema } from './steps'

export const RECIPE_EXTENSION = '.picreation-recipe.json'

const point = z.object({ x: z.number(), y: z.number() })

/** A file of version 1 as version 2: its edit steps read as format 3's do. */
function upgrade(file: unknown): unknown {
  if (typeof file !== 'object' || file === null || !('version' in file) || file.version !== 1 || !('pictures' in file)) return file
  const pictures = Array.isArray(file.pictures)
    ? file.pictures.map((p: unknown) =>
        typeof p === 'object' && p !== null && 'edits' in p && Array.isArray(p.edits) ? { ...p, edits: p.edits.map(migrateStep) } : p,
      )
    : file.pictures
  return { ...file, version: 2, pictures }
}

const fileSchema = z
  .object({
    app: z.literal('PiCreation'),
    kind: z.literal('recipes'),
    version: z.literal(2),
    exported: z.string(),
    pictures: z
      .array(
        z.object({
          name: z.string(),
          size: z.number().positive(),
          position: point,
          model: z.object({ id: z.string(), name: z.string().optional() }),
          recipe: recipeSchema,
          edits: z.array(stepSchema),
          inputs: z.array(z.object({ role: z.enum(roles), name: z.string(), from: z.int().min(0).optional() })),
        }),
      )
      .min(1),
  })
  .superRefine((file, ctx) => {
    file.pictures.forEach((p, i) =>
      p.inputs.forEach((input) => {
        if (input.from !== undefined && (input.from >= file.pictures.length || input.from === i)) {
          ctx.addIssue({ code: 'custom', message: `第 ${i + 1} 张图的输入指向不存在的图`, path: ['pictures', i, 'inputs'] })
        }
      }),
    )
  })
export type RecipeFile = z.infer<typeof fileSchema>

/** The fields of a recipe file as the canvas names them, so a file that does not fit says where in those words. */
const FILE_TITLES: FieldTitles = {
  app: '应用',
  kind: '文件种类',
  version: '版本',
  exported: '导出时间',
  pictures: {
    title: '图片',
    fields: {
      name: '名称',
      size: '大小',
      position: '位置',
      model: { title: '模型', fields: { id: '编号', name: '名称' } },
      recipe: { title: '生成参数', fields: RECIPE_TITLES },
      edits: '编辑步骤',
      inputs: { title: '输入', fields: { role: '角色', name: '名称', from: '来自' } },
    },
  },
}

/**
 * The pictures among `ids` that have a recipe, as a recipe file and a copy of their settings write them: the recipe
 * each is drawn from (a text's description in place of the one under it, so the file makes it again) with the inputs it
 * would use, or, while it shows an older result made from other settings than it runs now, that result's, as what it
 * shows (`olderMade`). `seed` is the seed its shown result was drawn with when made from those, which a random seed
 * leaves out of the recipe, and `provenance` what that result recorded of the files it was made with.
 */
function shownSettings(doc: ProjectDocument, ids: readonly string[]) {
  return ids.flatMap((id) => {
    const node = doc.nodes[id]
    const p = readImage(node)
    if (!node || !p?.recipe) return []
    const older = olderMade(doc, id)
    const inputs = older?.inputs ?? inputEdges(doc, id).map(({ edge, role }) => ({ role, node: edge.from.node }))
    const made = older ?? (freshness(doc, id) === 'fresh' ? p.results[p.current]?.made : undefined)
    const recipe = older?.recipe ?? runRecipe(doc, id, p.recipe)
    return [{ id, node, p, recipe, inputs, seed: made?.seed, provenance: made?.provenance }]
  })
}

/**
 * The recipe file of the pictures among `ids` that have a recipe; imported pictures have none and are left out. Each
 * picture showing an older result made from other settings is written with that result's settings (`shownSettings`).
 * `models` names the model ids the backend knows, and `fields` the settings of each step kind, of which a recipe leaves
 * out those that name a project's file: it is a picture, not a setting.
 */
export function recipeFile(
  doc: ProjectDocument,
  ids: string[],
  models: { id: string; name: string }[],
  fields: StepFields,
  now = new Date(),
): RecipeFile | null {
  const chosen = shownSettings(doc, ids)
  if (chosen.length === 0) return null
  const height = (p: ImageParams, recipe: { width: number; height: number }) => (p.size * recipe.height) / recipe.width
  const left = Math.min(...chosen.map((c) => c.node.position.x))
  const top = Math.min(...chosen.map((c) => c.node.position.y))
  const right = Math.max(...chosen.map((c) => c.node.position.x + c.p.size))
  const bottom = Math.max(...chosen.map((c) => c.node.position.y + height(c.p, c.recipe)))
  const middle = { x: (left + right) / 2, y: (top + bottom) / 2 }
  const index = new Map(chosen.map((c, i) => [c.id, i]))
  return {
    app: 'PiCreation',
    kind: 'recipes',
    version: 2,
    exported: now.toISOString(),
    pictures: chosen.map(({ node, p, recipe, inputs }) => {
      const name = models.find((m) => m.id === recipe.model)?.name
      const written = pathFreeRecipe(recipe, p)
      return {
        name: p.name,
        size: p.size,
        position: { x: node.position.x - middle.x, y: node.position.y - middle.y },
        model: { id: written.model, ...(name ? { name } : {}) },
        recipe: written,
        edits: p.steps.map((step) => exportedStep(step, fields, p)),
        inputs: inputs.map(({ role, node: source }) => {
          const from = index.get(source)
          return { role, name: readImage(doc.nodes[source])?.name ?? '', ...(from === undefined ? {} : { from }) }
        }),
      }
    }),
  }
}

/**
 * The settings of the pictures among `ids` that have a recipe, as the recipe file writes them (`shownSettings`), in the
 * text A1111 writes into a picture's `parameters` and other tools read, with the fields an exported picture's metadata
 * has (the `parameters` of plugin picreation.formats-basic): the prompt, `Negative prompt: …`, then the settings on one
 * line, with the seed the shown result was drawn with where it was made from them, the model, VAE and LoRAs by their
 * names and short hashes (AutoV2) as that result recorded them, and never a path. A blank line parts the pictures. Only
 * the recipe file is read back here.
 */
export function infotext(doc: ProjectDocument, ids: readonly string[], models: readonly { id: string; name: string }[]): string {
  return shownSettings(doc, ids)
    .map(({ p, recipe, seed, provenance }) => {
      const exported = exportedMade(recipe, provenance, p)
      const r = exported.recipe ?? recipe
      const files = exported.provenance?.models ?? []
      const file = (kind: string, id: string) => files.find((f) => f.kind === kind && f.id === id)
      const short = (sha256: string | undefined) => sha256 && autoV2(sha256)
      const name =
        models.find((m) => m.id === recipe.model)?.name ?? file('model', r.model)?.name ?? r.refs.find((ref) => ref.kind === 'model')?.name
      const loraHashes = r.loras.flatMap((l) => {
        const lora = file('lora', l.id)
        return lora?.sha256 ? [`${lora.name}: ${autoV2(lora.sha256)}`] : []
      })
      const fields: [string, string | number | null | undefined][] = [
        ['Steps', r.steps],
        ['Sampler', r.sampler],
        ['Schedule type', r.scheduler],
        ['CFG scale', r.cfg],
        ['Shift', r.shift],
        ['Seed', seed ?? r.seed],
        ['Size', `${r.width}x${r.height}`],
        ['Model hash', short(file('model', r.model)?.sha256 ?? refHash(r.model))],
        ['Model', name ?? r.model],
        ['Model id', r.model],
        ['Tier', r.tier],
        ['VAE hash', r.vae ? short(file('vae', r.vae)?.sha256) : undefined],
        ['VAE', r.vae ? file('vae', r.vae)?.name : undefined],
        ['LoRAs', r.loras.map((l) => `${l.id}:${l.strength}`).join(' ')],
        // Quoted, as A1111 does, since the list has commas of its own.
        ['Lora hashes', loraHashes.length ? `"${loraHashes.join(', ')}"` : undefined],
        ['Version', exported.provenance && `PiCreation ${exported.provenance.app}`],
      ]
      const line = fields.flatMap(([k, v]) => (v === undefined || v === null || v === '' ? [] : [`${k}: ${v}`])).join(', ')
      return [r.prompt, ...(r.negative ? [`Negative prompt: ${r.negative}`] : []), line].join('\n')
    })
    .join('\n\n')
}

/**
 * `recipe` with its model, when the id names the file's hash, also a ref by the name the file gives it, so a machine
 * whose backends do not offer that file shows the model by its name and finds it by its hash.
 */
function named(recipe: Recipe, name: string | undefined): Recipe {
  const sha256 = refHash(recipe.model)
  if (!sha256 || name === undefined || recipe.refs.some((r) => r.kind === 'model')) return recipe
  return { ...recipe, refs: [{ kind: 'model', name, sha256 }, ...recipe.refs] }
}

/** The arguments of `canvas.paste` that add the pictures of a recipe file centred on `at`, or why the text is not one. */
export function importRecipes(
  text: string,
  at: { x: number; y: number },
):
  | {
      nodes: { key: string; type: string; position: { x: number; y: number }; params: ImageParams }[]
      edges: { from: string; to: string; port: string; fromPort: string }[]
    }
  | string {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return '这不是参数文件：内容不是 JSON'
  }
  const parsed = fileSchema.safeParse(upgrade(json))
  // The first fault is enough to tell what is wrong with a file; another kind of file has one under every field.
  if (!parsed.success) return `这不是可用的参数文件：${explainIssues({ issues: parsed.error.issues.slice(0, 1) }, FILE_TITLES)}`
  const { pictures } = parsed.data
  return {
    nodes: pictures.map((p, i) => {
      // A recipe file holds no project's files, so the file a recipe's model came from is not in the project it comes into.
      const { source: _source, ...recipe } = p.recipe
      return {
        key: String(i),
        type: IMAGE,
        position: { x: at.x + p.position.x, y: at.y + p.position.y },
        params: { name: p.name, recipe: named(recipe, p.model.name), results: [], current: 0, size: p.size, steps: p.edits, outputs: {} },
      }
    }),
    edges: pictures.flatMap((p, i) =>
      p.inputs.flatMap((input) =>
        input.from === undefined ? [] : [{ from: String(input.from), to: String(i), port: input.role, fromPort: OUT }],
      ),
    ),
  }
}
