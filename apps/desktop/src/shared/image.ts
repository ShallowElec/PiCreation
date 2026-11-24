/**
 * Image nodes: the only kind of node on the canvas. A node is a picture; a generated one carries its recipe, and every
 * run it had is kept as a result, so the node is a stack of pictures with the current one on top. Edges feed one
 * picture into another as a reference, the picture to redraw, or the layout to follow.
 */
import { equal, type EdgeRecord, type NodeRecord, type ProjectDocument } from '@picreation/core'
import { z } from 'zod'

export const IMAGE = 'image'
/** The port a picture leaves by; the port it arrives at is its role. */
export const OUT = 'image'

export const roles = ['reference', 'init', 'control'] as const
export type Role = (typeof roles)[number]
export const roleName: Record<Role, string> = { reference: '参考', init: '重绘', control: '构图' }
/** A picture can be redrawn from one picture and follow one layout; it can take any number of references. */
const singleRoles: ReadonlySet<Role> = new Set(['init', 'control'])

const recipeSchema = z.object({
  prompt: z.string(),
  negative: z.string(),
  model: z.string(),
  tier: z.string(),
  loras: z.array(z.object({ id: z.string(), strength: z.number() })),
  sampler: z.string(),
  scheduler: z.string(),
  /** The VAE that turns the latent into pixels; the backend lists the choices, one of which follows the model. */
  vae: z.string(),
  /** How many of the text encoder's last layers to skip, 1 for none. */
  clipSkip: z.int().min(1).max(4),
  steps: z.int().min(1).max(200),
  cfg: z.number().min(0).max(30),
  /** `null` draws a new seed for every run. */
  seed: z
    .int()
    .min(0)
    .max(2 ** 32 - 1)
    .nullable(),
  width: z.int().min(64).max(4096),
  height: z.int().min(64).max(4096),
  count: z.int().min(1).max(4),
  /** How far a redraw may move from its input picture, 0–1. */
  strength: z.number().min(0).max(1),
})
export type Recipe = z.infer<typeof recipeSchema>

/**
 * A picture in the project's assets/ folder: the SHA-256 of its bytes and its format. Checked here too, so an id from a
 * damaged project file can never become a path outside that folder.
 */
export const ASSET_ID = /^[0-9a-f]{64}\.(png|jpg|webp)$/
const asset = z.string().regex(ASSET_ID)

const inputSchema = z.object({ role: z.enum(roles), node: z.string(), asset })
export type Input = z.infer<typeof inputSchema>

const resultSchema = z.object({
  asset,
  width: z.int().positive(),
  height: z.int().positive(),
  /** How it was made; an imported picture has none. */
  made: z.object({ recipe: recipeSchema, inputs: z.array(inputSchema), seed: z.int() }).optional(),
})
export type Result = z.infer<typeof resultSchema>

const paramsSchema = z.object({
  name: z.string(),
  /** `null` for an imported picture, which is never run. */
  recipe: recipeSchema.nullable(),
  results: z.array(resultSchema),
  current: z.int().min(0),
  /** Width on the canvas, in world units. */
  size: z.number().positive(),
  /** The picture this one was made as a variant of. */
  from: z.string().optional(),
})
export type ImageParams = z.infer<typeof paramsSchema>

/** Why `params` cannot be a picture's, in words for the user, or null when they can. */
export function imageParamsProblem(params: unknown): string | null {
  const parsed = paramsSchema.safeParse(params)
  if (parsed.success) return null
  const issue = parsed.error.issues[0]
  return `图的参数不对：${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim()
}

/** A node's picture data, or null when the node is not an image or its params are damaged. */
export function readImage(node: NodeRecord | undefined): ImageParams | null {
  if (!node || node.type !== IMAGE) return null
  const parsed = paramsSchema.safeParse(node.params)
  return parsed.success ? parsed.data : null
}

export const currentResult = (p: ImageParams): Result | undefined => p.results[p.current]

/** Every edge arriving at a node, with its role. Edges whose port is not a role are not inputs. */
export function inputEdges(doc: ProjectDocument, node: string): { edge: EdgeRecord; role: Role }[] {
  const found: { edge: EdgeRecord; role: Role }[] = []
  for (const edge of Object.values(doc.edges)) {
    const role = roles.find((r) => r === edge.to.port)
    if (edge.to.node === node && role) found.push({ edge, role })
  }
  return found
}

/** The pictures a run of `node` would use now. A source with no picture yet makes the input `null`. */
export function currentInputs(doc: ProjectDocument, node: string): (Input | { role: Role; node: string; asset: null })[] {
  return inputEdges(doc, node).map(({ edge, role }) => {
    const source = readImage(doc.nodes[edge.from.node])
    const result = source && currentResult(source)
    return { role, node: edge.from.node, asset: result ? result.asset : null }
  })
}

/** `stale-recipe`: the description or parameters changed since; `stale-inputs`: an input picture did. */
export type Freshness = 'empty' | 'fresh' | 'stale-recipe' | 'stale-inputs'

export const isStale = (f: Freshness): boolean => f === 'stale-recipe' || f === 'stale-inputs'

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
  if (!equal(result.made.recipe, p.recipe)) return 'stale-recipe'
  const key = (i: { role: string; node: string; asset: string | null }) => `${i.role}|${i.node}|${i.asset ?? ''}`
  const now = currentInputs(doc, node).map(key).sort()
  const then = result.made.inputs.map(key).sort()
  return equal(now, then) ? 'fresh' : 'stale-inputs'
}

/** Why `node` cannot run now, or null when it can. */
export function runBlocker(doc: ProjectDocument, node: string): string | null {
  const p = readImage(doc.nodes[node])
  if (!p) return '这不是一张图'
  if (!p.recipe) return '导入的图不需要生成'
  if (!p.recipe.prompt.trim()) return '还没有描述'
  const missing = currentInputs(doc, node).find((i) => i.asset === null)
  if (missing) return `输入「${readImage(doc.nodes[missing.node])?.name ?? '?'}」还没有图`
  return null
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

/** Why `from` cannot feed `to` in `role`, or null when it can. */
export function connectBlocker(doc: ProjectDocument, from: string, to: string, role: Role): string | null {
  if (from === to) return '不能连到自己'
  const target = readImage(doc.nodes[to])
  if (!target || !readImage(doc.nodes[from])) return '只能连接两张图'
  if (!target.recipe) return '导入的图不能有输入'
  const existing = inputEdges(doc, to)
  if (existing.some(({ edge }) => edge.from.node === from)) return '已经连过了'
  if (singleRoles.has(role) && existing.some((e) => e.role === role)) return `已经有一张${roleName[role]}的图`
  if (reaches(doc, to, from)) return '会连成一个圈'
  return null
}

/** The name a picture gets from its description: the first few characters, at a natural break if there is one. */
export function nameFromPrompt(prompt: string): string {
  const text = prompt.trim().replace(/\s+/g, ' ')
  const clause = text.split(/[，。,.;；!！?？]/)[0] ?? text
  const short = clause.length > 12 ? `${clause.slice(0, 12)}…` : clause
  return short || '未命名'
}
