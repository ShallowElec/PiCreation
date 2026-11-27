/**
 * Workflows as ComfyUI's editor saves them (`nodes`, and `links` as `[id, from, from slot, to, to slot, type]`),
 * converted to the API format the server runs, the way the editor does when it queues one (`graphToPrompt` and
 * `ExecutableNodeDTO` in ComfyUI_frontend 1.58). A node's widget values are saved by position, so their names come from
 * the server's `/object_info`. A shape the conversion does not know is refused with the reason, never guessed.
 */
import type { Graph } from './workflows.ts'

/** What `/object_info` says of a node class: each input's type, or its list of choices, then its options. */
export interface NodeInfo {
  input?: { required?: Record<string, unknown[]>; optional?: Record<string, unknown[]> }
  input_order?: { required?: string[]; optional?: string[] }
}
export type ObjectInfo = Record<string, NodeInfo>

interface EditorNode {
  id: number | string
  type: string
  mode?: number
  inputs?: { name: string; type?: string; link?: number | null }[]
  outputs?: { type?: string }[]
  properties?: Record<string, unknown>
  widgets_values?: unknown
  widgets_values_named?: Record<string, unknown>
}

export interface Editor {
  nodes: EditorNode[]
  links?: unknown[]
  definitions?: { subgraphs?: unknown[] }
}

/** The editor's modes of a node that never runs: muted (2) and bypassed (4), whose inputs stand in for its outputs. */
export const MUTED = 2
export const BYPASSED = 4
const NOTES = new Set(['Note', 'MarkdownNote'])
/** The input types the editor gives a widget (its `ComfyWidgets`); any other type is a socket for a link. */
const WIDGETS = new Set(
  ['INT', 'FLOAT', 'BOOLEAN', 'STRING', 'MARKDOWN', 'COMBO', 'COLOR', 'IMAGECOMPARE', 'BOUNDING_BOX', 'CHART', 'GALLERIA']
    .concat(['PAINTER', 'COMPOSITOR', 'TEXTAREA', 'CURVE', 'RANGE', 'VIDEO_EDIT', 'RESOLUTION_PREVIEW', 'BOUNDING_BOXES'])
    .concat(['LIGHT_INFO_PREVIEW', 'COLORS']),
)
/** Widgets whose choice adds widgets of its own, so the values saved after it cannot be placed by position. */
const DYNAMIC = new Set(['COMFY_DYNAMICCOMBO_V3', 'COMFY_DYNAMICGROUP_V3'])
/** What the widget the editor adds after a seed saves: what to do with the seed after each run. */
const CONTROLS = new Set(['fixed', 'increment', 'decrement', 'randomize'])

type Resolved = { link: [string, number] } | { value: unknown } | undefined

/** Whether `json` is a workflow as the editor saves it. */
export function isEditor(json: unknown): json is Editor {
  const nodes = (json as { nodes?: unknown } | null)?.nodes
  return (
    Array.isArray(nodes) &&
    nodes.every((n: EditorNode | null) => typeof n?.type === 'string' && (typeof n.id === 'number' || typeof n.id === 'string'))
  )
}

/** Why the editor's workflow cannot be converted whatever the server has, if it cannot. */
export function unsupported(workflow: Editor): string | undefined {
  return workflow.definitions?.subgraphs?.length ? '暂不支持带子图的工作流' : undefined
}

/**
 * The choices a combo input offers, such as the files a loader can load; undefined for an input of another type. Older
 * nodes list the choices first; nodes written for ComfyUI's newer schema say COMBO and give them as options.
 */
export function choicesOf(spec: unknown[] | undefined): string[] | undefined {
  const options = Array.isArray(spec?.[0])
    ? spec[0]
    : spec?.[0] === 'COMBO'
      ? (spec[1] as { options?: unknown } | undefined)?.options
      : null
  return Array.isArray(options) ? options.filter((o): o is string => typeof o === 'string') : undefined
}

/** A node class's inputs in the order the editor lays out its widgets: required, then optional, each as declared. */
function inputsOf(info: NodeInfo): { name: string; spec: unknown[]; required: boolean }[] {
  return (['required', 'optional'] as const).flatMap((group) => {
    const specs = info.input?.[group] ?? {}
    return (info.input_order?.[group] ?? Object.keys(specs)).flatMap((name) =>
      Array.isArray(specs[name]) ? [{ name, spec: specs[name], required: group === 'required' }] : [],
    )
  })
}

/** Litegraph's rule for which slot types connect: equal, a wildcard, or comma lists of types that share one. */
function fits(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || a === '*' || b === '*') return true
  const [x, y] = [a, b].map((type) => type.toLowerCase().split(','))
  return x!.some((type) => y!.includes(type))
}

/** The API format of `workflow`, with node ids as its ids, or why it cannot be converted. */
export function toApi(workflow: Editor, info: ObjectInfo): Graph | { problem: string } {
  const refused = unsupported(workflow)
  if (refused) return { problem: refused }
  const nodes = new Map(workflow.nodes.map((node) => [String(node.id), node]))
  const links = new Map<number, { from: string; slot: number }>()
  for (const link of workflow.links ?? []) {
    // Saved as arrays, or as objects by an editor that writes the newer schema.
    const [id, from, slot] = Array.isArray(link)
      ? link
      : [(link as { id?: unknown }).id, (link as { origin_id?: unknown }).origin_id, (link as { origin_slot?: unknown }).origin_slot]
    if (typeof id === 'number' && typeof slot === 'number') links.set(id, { from: String(from), slot })
  }
  const runs = workflow.nodes.filter(
    (n) => n.mode !== MUTED && n.mode !== BYPASSED && !NOTES.has(n.type) && n.type !== 'Reroute' && n.type !== 'PrimitiveNode',
  )
  const lacking = [...new Set(runs.map((n) => n.type).filter((type) => !info[type]))]
  if (lacking.length) return { problem: `缺少节点：${lacking.join('、')}` }

  /** What feeds an input of type `type` from link `id`: another node's output, a value, or nothing. */
  const input = (id: number | null | undefined, type: string | undefined, seen: Set<string>): Resolved => {
    const link = id === null || id === undefined ? undefined : links.get(id)
    return link && output(link.from, link.slot, type, seen)
  }
  const output = (id: string, slot: number, type: string | undefined, seen: Set<string>): Resolved => {
    const node = nodes.get(id)
    // A loop of reroutes or bypassed nodes feeds nothing, as in the editor, which refuses to queue it.
    if (!node || node.mode === MUTED || seen.has(`${id}:${slot}`)) return undefined
    seen.add(`${id}:${slot}`)
    if (node.type === 'Reroute') return input(node.inputs?.[0]?.link, type, seen)
    if (node.type === 'PrimitiveNode') return Array.isArray(node.widgets_values) ? { value: node.widgets_values[0] } : undefined
    if (node.mode !== BYPASSED) return { link: [id, slot] }
    // A bypassed node hands on the input that matches the output, by slot first, then by type, as the editor does.
    const inputs = node.inputs ?? []
    const out = node.outputs?.[slot]?.type
    const same = inputs[slot] && fits(inputs[slot].type, out) && fits(inputs[slot].type, type)
    const exact = inputs.findIndex((i) => i.type === type)
    const index = same ? slot : exact !== -1 ? exact : inputs.findIndex((i) => fits(i.type, out) && fits(i.type, type))
    return index === -1 ? undefined : input(inputs[index]!.link, inputs[index]!.type, seen)
  }

  const graph: Graph = {}
  for (const node of runs) {
    const widgets = widgetsOf(node, info[node.type]!)
    if (typeof widgets === 'string') return { problem: widgets }
    for (const { name, type, link } of node.inputs ?? []) {
      const resolved = input(link, type, new Set())
      if (resolved && 'link' in resolved) widgets[name] = resolved.link
      else if (resolved) widgets[name] = wrapped(resolved.value)
    }
    graph[String(node.id)] = { class_type: node.type, inputs: widgets }
  }
  return graph
}

/** An array value goes as `{ __value__ }`, as the server takes a bare array for a link. */
const wrapped = (value: unknown) => (Array.isArray(value) ? { __value__: value } : value)

/**
 * A node's widget values by input name: by name where the editor saved them so, else by position in the order of the
 * class's widget inputs, passing over the value of the widget the editor adds after a seed. Values left over belong to
 * widgets of the editor only, such as LoadImage's upload button; a required input with no value saved takes its default.
 * Else why they cannot be read.
 */
function widgetsOf(node: EditorNode, info: NodeInfo): Record<string, unknown> | string {
  const saved = node.widgets_values
  const named = node.widgets_values_named ?? (typeof saved === 'object' && saved !== null && !Array.isArray(saved) ? saved : undefined)
  const values = Array.isArray(saved) ? saved : []
  const widgets: Record<string, unknown> = {}
  let at = 0
  for (const { name, spec, required } of inputsOf(info)) {
    const [type, options = {}] = spec as [unknown, Record<string, unknown> | undefined]
    if (typeof type === 'string' && DYNAMIC.has(type)) return `暂不支持节点 ${node.type}：它的参数随选项变化`
    if (!(Array.isArray(type) || WIDGETS.has(type as string)) || options['forceInput']) continue
    let value = named ? (named as Record<string, unknown>)[name] : values[at++]
    const control = options['control_after_generate'] ?? (type === 'INT' && (name === 'seed' || name === 'noise_seed'))
    if (!named && control && CONTROLS.has(values[at] as string)) at++
    value ??= required ? (options['default'] ?? choicesOf(spec)?.[0]) : undefined
    if (value === undefined && required) return `无法转换节点 ${node.type}（${node.id}）：没有参数 ${name} 的值`
    if (value !== undefined) widgets[name] = wrapped(value)
  }
  return widgets
}
