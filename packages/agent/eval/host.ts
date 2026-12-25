/**
 * A stand-in for the kernel's tools over a fixture canvas, for the eval: the curated tools by name, effect and schema,
 * answering from the fixture and recording each call. It changes nothing, so a case judges what the model chose to
 * call, not what the calls did.
 */
import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import type { ToolHost, ToolSpec } from '../src'
import type { Fixture } from './cases'

export type Effect = 'read' | 'edit' | 'run' | 'destructive'

const string = { type: 'string' }
const number = { type: 'number' }
const items = { type: 'array', items: string, description: 'Handles such as p3' }
const object = (properties: Record<string, object>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const recipe = { prompt: string, model: string, width: number, height: number, count: number, seed: number, negative: string }

const tool = (name: string, label: string, effect: Effect, description: string, parameters = object({})) => ({
  name,
  label,
  effect,
  description,
  parameters,
})

export const TOOLS = [
  tool('canvas_view', '看画布', 'read', 'The viewport, selection, pictures in view, frames, budget and turn spend.'),
  tool(
    'find_items',
    '找图和文本',
    'read',
    'Find pictures by text in prompt or name, model, liked or frame.',
    object({ text: string, model: string, liked: { type: 'boolean' }, frame: string }),
  ),
  tool(
    'inspect_item',
    '查看图或文本',
    'read',
    'One picture in full: recipe, inputs, results, edit steps, file metadata.',
    object({ item: string }, ['item']),
  ),
  tool('find_models', '找模型', 'read', 'Models with price, capabilities and readiness.', object({ query: string })),
  tool(
    'create_pictures',
    '新建图',
    'edit',
    'Add pictures with a recipe, optionally fed by lines from existing pictures. Does not run them.',
    object(
      {
        ...recipe,
        near: items,
        inputs: { type: 'array', items: object({ from: string, role: { enum: ['reference', 'init', 'control'] } }, ['from', 'role']) },
      },
      ['count', 'prompt'],
    ),
  ),
  tool(
    'edit_recipes',
    '改配方',
    'edit',
    'Patch the recipes of pictures. prompt is {replace} or {append}. Does not run them.',
    object({ items, ...recipe, prompt: object({ replace: string, append: string }), strength: number }, ['items']),
  ),
  tool(
    'connect',
    '连线',
    'edit',
    'Connect `from` into `to` in a role, change the role or strength, or disconnect.',
    object(
      { from: string, to: string, role: { enum: ['reference', 'init', 'control'] }, strength: number, disconnect: { type: 'boolean' } },
      ['from', 'to'],
    ),
  ),
  tool(
    'arrange',
    '排列',
    'edit',
    'Move, align or distribute pictures, group them into a named frame, or rename them.',
    object({ items, layout: { enum: ['row', 'column', 'grid', 'tidy'] }, frame: string, rename: string }, ['items']),
  ),
  tool('set_liked', '标记喜欢', 'edit', 'Like or unlike pictures.', object({ items, liked: { type: 'boolean' } }, ['items', 'liked'])),
  tool(
    'edit_steps',
    '改编辑步骤',
    'edit',
    'Add, change or remove edit steps (inpaint, outpaint, crop, upscale, tone) on pictures. Does not run them.',
    object({ items, add: { type: 'object', description: 'kind and its settings' }, remove: string }, ['items']),
  ),
  tool(
    'show',
    '展示',
    'read',
    "Focus the person's camera on pictures, or compare 2–4.",
    object({ items, compare: { type: 'boolean' } }, ['items']),
  ),
  tool('delete_items', '删除', 'destructive', 'Delete pictures.', object({ items }, ['items'])),
  tool(
    'propose_plan',
    '提出计划',
    'read',
    'Show the person the steps, the pictures they touch and the estimate, and wait for their answer.',
    object({ summary: string, steps: { type: 'array', items: string }, items, estimate: string }, ['summary', 'steps']),
  ),
  tool(
    'generate',
    '生成',
    'run',
    'Start runs for pictures, or run their edit steps. Returns run handles.',
    object({ items, steps: { type: 'boolean' } }, ['items']),
  ),
  tool('wait_for_run', '等待结果', 'read', 'Wait up to 60 s for runs; returns their state and results.', object({ runs: items }, ['runs'])),
] as const satisfies readonly (ToolSpec & { effect: Effect })[]

export const effectOf = (name: string): Effect | undefined => TOOLS.find((t) => t.name === name)?.effect

export interface Call {
  name: string
  args: Record<string, unknown>
}

/** The pictures a call writes to: its `items`, and the picture a line reaches. */
export function touched(call: Call): string[] {
  const { items, to } = call.args
  return [...(Array.isArray(items) ? items.filter((i) => typeof i === 'string') : []), ...(typeof to === 'string' ? [to] : [])]
}

/** The canvas in the compact form `canvas_view` gives and the canvas block carries. */
export function canvasNote(fixture: Fixture, selection: readonly string[]): string {
  const frames = fixture.frames.map((f) => {
    const inside = fixture.pictures.filter((p) => p.frame === f.id).map((p) => p.id)
    return `${f.id} 「${f.name}」: ${inside.join(' ')}`
  })
  const pictures = fixture.pictures.map((p) => {
    const lines = (p.inputs ?? []).map((i) => `${i.role} from ${i.from}`)
    const facts = [p.model ? `model ${p.model}` : 'imported', p.liked ? 'liked' : '', ...lines].filter(Boolean)
    return `${p.id} 「${p.name}」 ${facts.join(' · ')} · prompt: ${p.prompt}`
  })
  const models = fixture.models.map((m) => `${m.id} (${m.price ? `${m.price.amount} ${m.price.currency} each` : 'local, free'})`)
  return [
    `All ${fixture.pictures.length} pictures are in view. Selection: ${selection.join(' ') || 'none'}.`,
    ...(frames.length ? ['Frames:', ...frames] : []),
    ...(pictures.length ? ['Pictures:', ...pictures] : ['The canvas is empty.']),
    `Models: ${models.join(', ')}.`,
    `Budget: ${fixture.budget.amount} ${fixture.budget.currency}, nothing spent.`,
  ].join('\n')
}

const text = (value: string, isError = false): { content: (TextContent | ImageContent)[]; isError?: boolean } => ({
  content: [{ type: 'text', text: value }],
  ...(isError ? { isError } : {}),
})

/** Tools over `fixture` that answer plausibly and record every call in `calls`. */
export function fixtureHost(fixture: Fixture, selection: readonly string[]): { host: ToolHost; calls: Call[] } {
  const calls: Call[] = []
  const known = new Set(fixture.pictures.map((p) => p.id))
  let made = 0
  let runs = 0
  const answer = (call: Call) => {
    const unknown = touched(call).filter((id) => !known.has(id))
    if (unknown.length) return text(`No picture ${unknown.join(', ')}; call find_items to find it.`, true)
    const { args } = call
    switch (call.name) {
      case 'canvas_view':
        return text(canvasNote(fixture, selection))
      case 'find_items': {
        const found = fixture.pictures.filter(
          (p) =>
            (typeof args.text !== 'string' || `${p.name} ${p.prompt}`.includes(args.text)) &&
            (typeof args.model !== 'string' || !!p.model?.includes(args.model)) &&
            (typeof args.liked !== 'boolean' || !!p.liked === args.liked) &&
            (typeof args.frame !== 'string' || p.frame === args.frame),
        )
        return text(found.map((p) => `${p.id} 「${p.name}」`).join('\n') || 'Nothing matches.')
      }
      case 'inspect_item': {
        const picture = fixture.pictures.find((p) => p.id === args.item)
        return picture ? text(JSON.stringify(picture)) : text(`No picture ${String(args.item)}.`, true)
      }
      case 'find_models':
        return text(JSON.stringify(fixture.models))
      case 'create_pictures': {
        const count = typeof args.count === 'number' ? args.count : 1
        const ids = Array.from({ length: count }, () => `p${100 + ++made}`)
        for (const id of ids) known.add(id)
        return text(`Created ${ids.join(' ')}; not run yet.`)
      }
      case 'propose_plan':
        return text('The person answered this plan already (q1): make the calls they said yes to, each as the plan has it.')
      case 'generate': {
        const ids = touched(call).map((id) => `r${++runs} (${id})`)
        return text(`Started ${ids.join(', ')}.`)
      }
      case 'wait_for_run':
        return text('All runs are done; each picture has a new result.')
      default:
        return text('Done.')
    }
  }
  return {
    calls,
    host: {
      tools: () => TOOLS.map(({ effect: _effect, ...spec }) => spec),
      call: async (name, args) => {
        const call = { name, args: (args ?? {}) as Record<string, unknown> }
        calls.push(call)
        return answer(call)
      },
    },
  }
}
