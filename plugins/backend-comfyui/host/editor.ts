/**
 * Workflows as ComfyUI's editor saves them (schema 0.4 and 1.0: `nodes`, `links`, and `definitions.subgraphs`), and
 * their conversion to the API format the server queues, given what `/object_info` says of each node class. Written
 * from saved workflows, the server's `/object_info` and what the pinned ComfyUI's page exports with 导出（API）.
 */
import type { Graph } from './workflows.ts'

/** What `/object_info` says of a node class: its inputs, by section, each `[type, options]`. */
export interface NodeInfo {
  input?: { required?: Record<string, unknown[]>; optional?: Record<string, unknown[]> }
  input_order?: { required?: string[]; optional?: string[] }
  /** The types of the class's outputs; a list is a combo's choices. */
  output?: unknown[]
  /** Where the server loaded the class from: `custom_nodes.<folder>` for a node pack's. */
  python_module?: string
  /** A partner API node, rather than an operation on the instance. */
  api_node?: boolean
  /** It is an output of a workflow, such as SaveImage, which the server runs a workflow for. */
  output_node?: boolean
}
export type ObjectInfo = Record<string, NodeInfo>

interface InputSlot {
  name?: string
  type?: string
  link?: number | null
  /** Set when the input is one of the node's widgets that takes a link instead of its value. */
  widget?: { name?: string }
  label?: string
}

export interface EditorNode {
  id: number | string
  type: string
  mode?: number
  inputs?: InputSlot[]
  outputs?: { name?: string; type?: string; links?: number[] | null }[]
  /** By position; some node packs save them by name instead. */
  widgets_values?: unknown[] | Record<string, unknown> | null
  widgets_values_named?: Record<string, unknown>
  properties?: Record<string, unknown>
}

/** A link as schema 0.4 saves it at the top (`[id, origin, origin slot, target, target slot, type]`), or as an object. */
type SavedLink =
  | unknown[]
  | { id: number; origin_id: number | string; origin_slot: number; target_id: number | string; target_slot: number; type?: string }

export interface Subgraph {
  id: string
  name?: string
  inputs?: { name?: string; type?: string; label?: string }[]
  outputs?: { name?: string; type?: string }[]
  nodes?: EditorNode[]
  links?: SavedLink[]
}

export interface Editor {
  nodes: EditorNode[]
  links?: SavedLink[]
  definitions?: { subgraphs?: Subgraph[] }
  extra?: Record<string, unknown>
}

/** The editor's modes of a node that the server never runs: muted, which feeds nothing, and bypassed. */
export const MUTED = 2
export const BYPASSED = 4
/** Inside a subgraph, the ids the editor gives the subgraph's inputs and outputs. */
export const SUBGRAPH_INPUTS = -10
const SUBGRAPH_OUTPUTS = -20
/**
 * Nodes the editor resolves itself and never sends to the server, KJNodes' SetNode and GetNode included: the pack's
 * page draws them, and its Python has no class of either.
 */
export const VIRTUAL = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode', 'SetNode', 'GetNode'])
/** The editor saves one of these after a seed's value: what to do with the seed after a run. */
const CONTROL = new Set(['fixed', 'increment', 'decrement', 'randomize'])
const DYNAMIC_COMBO = 'COMFY_DYNAMICCOMBO_V3'
const DYNAMIC_GROUP = 'COMFY_DYNAMICGROUP_V3'
/** A run of sockets that grows as they are linked, saved as `<name>.<letter>`. */
const AUTOGROW = 'COMFY_AUTOGROW_V3'
/** The input types the editor shows as widgets, which take a value. */
const WIDGETS = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO', DYNAMIC_COMBO, DYNAMIC_GROUP])
/** The registry id the editor records on ComfyUI's own nodes. */
const CORE = 'comfy-core'

export const UNREADABLE = '不支持：工作流文件读不出来'
const pageOnly = (type: string) => `不支持：用到只在 ComfyUI 网页里起作用的节点 ${type}`
const changing = (type: string) => `不支持：用到参数随选项变化的节点 ${type}`
const unknownType = (type: string, name: string, input: unknown) => `不支持：节点 ${type} 的参数 ${name} 类型未知（${String(input)}）`
const noValue = (type: string, name: string) => `不支持：节点 ${type} 的必填参数 ${name} 没有值`
const noSet = (name: string) => `不支持：Get 节点「${name}」没有对应的 Set 节点`
const mismatched = (subgraph: Subgraph) => `不支持：子图 ${subgraph.name ?? subgraph.id} 保存的参数和它的输入对不上`

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Whether `json` is a workflow as ComfyUI's editor saves it. */
export function isEditor(json: unknown): json is Editor {
  return isRecord(json) && Array.isArray(json['nodes'])
}

/** The choices of a combo input, as `/object_info` gives them: a list of its own, or the `options` of a `COMBO`. */
export function choicesOf(spec: unknown[] | undefined): string[] | undefined {
  const [type, options] = spec ?? []
  const list = Array.isArray(type) ? type : type === 'COMBO' && isRecord(options) ? options['options'] : undefined
  return Array.isArray(list) ? list.map(String) : undefined
}

/**
 * Whether node class `type`, which the server does not have, is one only the editor's page runs: its pack (`pack`,
 * the registry id the editor recorded) is loaded, as the server has other classes from its folder, so installing it
 * would not bring the class.
 */
export function onlyInPage(type: string, pack: unknown, info: ObjectInfo): boolean {
  if (info[type] || typeof pack !== 'string' || pack === CORE) return false
  const module = `custom_nodes.${pack.toLowerCase()}`
  return Object.values(info).some((node) => node.python_module?.toLowerCase() === module)
}

interface Link {
  origin: string
  slot: number
  target: string
  targetSlot: number
}

export function linksOf(saved: SavedLink[] | undefined): Map<number, Link> {
  const links = new Map<number, Link>()
  for (const link of saved ?? []) {
    const [id, origin, slot, target, targetSlot] = Array.isArray(link)
      ? link
      : [link.id, link.origin_id, link.origin_slot, link.target_id, link.target_slot]
    links.set(Number(id), { origin: String(origin), slot: Number(slot), target: String(target), targetSlot: Number(targetSlot) })
  }
  return links
}

/** A graph the editor shows: the workflow itself, or the inside of one subgraph node, whose nodes' ids start with `prefix`. */
interface Scope {
  prefix: string
  nodes: Map<string, EditorNode>
  links: Map<number, Link>
  /** The subgraphs this scope lies inside, so one that holds itself is caught. */
  within: Set<string>
  /**
   * For the inside of a subgraph node: the scope that node is in, the node, its subgraph, and its widget values by
   * input slot, or null when the values it saved do not match the subgraph's inputs.
   */
  outer?: { scope: Scope; node: EditorNode; subgraph: Subgraph; values: Map<number, unknown> | null }
}

/** Where an input's value comes from: another node's output, a value, or nothing, when it is fed from no node that runs. */
type Source = { link: [string, number] } | { value: unknown } | undefined

/** The name a SetNode or GetNode is saved with, its one widget value. */
const nameOf = (node: EditorNode): string => (Array.isArray(node.widgets_values) ? String(node.widgets_values[0] ?? '') : '')

/** The SetNode whose name GetNode `get` takes, among `nodes`, `get`'s own graph, as a Get never reaches into another. */
const setOf = (nodes: Map<string, EditorNode>, get: EditorNode): EditorNode | undefined =>
  [...nodes.values()].find((node) => node.type === 'SetNode' && nameOf(node) === nameOf(get))

/** The input of bypassed `node` that its output `slot` hands on: the same slot when the types fit, else the first of its type. */
function handedOn(node: EditorNode, slot: number): InputSlot | undefined {
  const type = node.outputs?.[slot]?.type
  const fits = (input: InputSlot | undefined) => !!input && (input.type === type || input.type === '*' || type === '*')
  const same = node.inputs?.[slot]
  return fits(same) ? same : node.inputs?.find((input) => input.type === type)
}

/**
 * Where output `slot` of node `id` comes from within its own graph (`nodes`, `links`), following what the editor resolves
 * itself: a Reroute or SetNode hands on its input, a GetNode what feeds the SetNode of its name, and a bypassed node its
 * input of the same type. Ends at a node that runs, a PrimitiveNode, a subgraph node or the subgraph's inputs, whatever
 * lies beyond the graph; nothing when it is a muted node, a missing one or a loop.
 */
export function originOf(
  nodes: Map<string, EditorNode>,
  links: Map<number, Link>,
  id: string,
  slot: number,
  seen = new Set<string>(),
): [string, number] | undefined {
  if (id === String(SUBGRAPH_INPUTS)) return [id, slot]
  const node = nodes.get(id)
  const key = `${id}:${slot}`
  if (!node || node.mode === MUTED || seen.has(key)) return undefined
  seen.add(key)
  const from = (input: InputSlot | undefined) => {
    const link = input?.link === null || input?.link === undefined ? undefined : links.get(input.link)
    return link && originOf(nodes, links, link.origin, link.slot, seen)
  }
  if (node.type === 'Reroute' || node.type === 'SetNode') return from(node.inputs?.[0])
  if (node.type === 'GetNode') {
    const set = setOf(nodes, node)
    return set && originOf(nodes, links, String(set.id), 0, seen)
  }
  if (node.type !== 'PrimitiveNode' && node.mode === BYPASSED) return from(handedOn(node, slot))
  return [id, slot]
}

/** An array value goes to the server wrapped, as it would otherwise read it as a link. */
const sent = (value: unknown) => (Array.isArray(value) ? { __value__: value } : value)

/**
 * `workflow` in the API format, or why it cannot be converted. Subgraphs are flattened: a node inside one gets the id
 * `<subgraph node id>:<its id>`, at every depth. Notes, muted and bypassed nodes are left out; what a muted node feeds
 * gets nothing, and a bypassed one hands on its input of the same type. Reroutes are followed, a GetNode takes what
 * feeds the SetNode of its name, and a PrimitiveNode's value goes to the input it is linked to. Each node's widget
 * values are named by the order `/object_info` gives.
 */
export function toApi(workflow: Editor, info: ObjectInfo): Graph | { problem: string } {
  const subgraphs = new Map((workflow.definitions?.subgraphs ?? []).map((s) => [s.id, s]))
  const produced = new Set(
    Object.values(info).flatMap((node) => (node.output ?? []).flatMap((type) => (typeof type === 'string' ? type.split(',') : []))),
  )
  const graph: Graph = {}

  const scopeOf = (nodes: EditorNode[] | undefined, links: SavedLink[] | undefined, prefix: string, within: Set<string>): Scope => ({
    prefix,
    nodes: new Map((nodes ?? []).map((n) => [String(n.id), n])),
    links: linksOf(links),
    within,
  })
  const root = scopeOf(workflow.nodes, workflow.links, '', new Set())

  /**
   * The inside of subgraph node `node`. Its widget values are those of the subgraph's inputs that feed widgets, in
   * order; the editor saves none, and then the widgets inside keep their own, or as many as there are. Any other count
   * is a shape not known, so which value is whose is not guessed.
   */
  const inside = (scope: Scope, node: EditorNode, subgraph: Subgraph): Scope => {
    const inner = scopeOf(subgraph.nodes, subgraph.links, `${scope.prefix}${node.id}:`, new Set([...scope.within, subgraph.id]))
    const fed = (subgraph.inputs ?? []).flatMap((_, slot) =>
      [...inner.links.values()].some(
        (l) => l.origin === String(SUBGRAPH_INPUTS) && l.slot === slot && inner.nodes.get(l.target)?.inputs?.[l.targetSlot]?.widget,
      )
        ? [slot]
        : [],
    )
    const saved = Array.isArray(node.widgets_values) ? node.widgets_values : []
    const values = !saved.length ? new Map() : saved.length === fed.length ? new Map(fed.map((slot, i) => [slot, saved[i]])) : null
    return { ...inner, outer: { scope, node, subgraph, values } }
  }

  /** The subgraph nodes' outputs being followed, which are not followed again, so a loop through a subgraph ends. */
  const seen = new Set<string>()

  const fromInput = (scope: Scope, input: InputSlot | undefined): Source => {
    const link = input?.link === null || input?.link === undefined ? undefined : scope.links.get(input.link)
    return link && fromOutput(scope, link.origin, link.slot)
  }

  /** A subgraph's input `slot`: the subgraph node's link into it, else the value the node saved for it. */
  const fromSubgraphInput = (scope: Scope, slot: number): Source => {
    const outer = scope.outer
    if (!outer) return undefined
    const name = outer.subgraph.inputs?.[slot]?.name
    const linked = fromInput(
      outer.scope,
      outer.node.inputs?.find((input) => input.name === name),
    )
    return linked ?? (outer.values?.has(slot) ? { value: outer.values.get(slot) } : undefined)
  }

  const fromOutput = (scope: Scope, id: string, slot: number): Source => {
    const origin = originOf(scope.nodes, scope.links, id, slot)
    if (!origin) return undefined
    const [at, out] = origin
    if (at === String(SUBGRAPH_INPUTS)) return fromSubgraphInput(scope, out)
    const node = scope.nodes.get(at)!
    if (node.type === 'PrimitiveNode') return Array.isArray(node.widgets_values) ? { value: node.widgets_values[0] } : undefined
    const subgraph = subgraphs.get(node.type)
    if (!subgraph) return { link: [`${scope.prefix}${at}`, out] }
    const key = `${scope.prefix}${at}:${out}`
    if (scope.within.has(subgraph.id) || seen.has(key)) return undefined
    seen.add(key)
    try {
      const inner = inside(scope, node, subgraph)
      const link = [...inner.links.values()].find((l) => l.target === String(SUBGRAPH_OUTPUTS) && l.targetSlot === out)
      return link && fromOutput(inner, link.origin, link.slot)
    } finally {
      seen.delete(key)
    }
  }

  /** Adds the nodes of `scope` that run to `graph`; why not, if one cannot be converted. */
  const add = (scope: Scope): string | undefined => {
    // Before any node: one listed ahead of the Get it takes a value from would otherwise be refused for that value.
    const orphan = [...scope.nodes.values()].find((node) => node.type === 'GetNode' && node.mode !== MUTED && !setOf(scope.nodes, node))
    if (orphan) return noSet(nameOf(orphan))
    for (const node of scope.nodes.values()) {
      if (node.mode === MUTED || node.mode === BYPASSED || VIRTUAL.has(node.type)) continue
      const subgraph = subgraphs.get(node.type)
      if (subgraph) {
        if (scope.within.has(subgraph.id)) return UNREADABLE
        const inner = inside(scope, node, subgraph)
        if (!inner.outer!.values) return mismatched(subgraph)
        const why = add(inner)
        if (why) return why
        continue
      }
      const spec = info[node.type]
      if (!spec) return onlyInPage(node.type, node.properties?.['cnr_id'], info) ? pageOnly(node.type) : `缺少节点：${node.type}`
      const widgets = widgetsOf(node, spec, produced)
      if ('problem' in widgets) return widgets.problem
      const { inputs, required } = widgets
      for (const input of node.inputs ?? []) {
        const source = input.name ? fromInput(scope, input) : undefined
        if (source) inputs[input.name!] = 'link' in source ? source.link : sent(source.value)
      }
      const missing = required.find((name) => inputs[name] === undefined)
      if (missing) return noValue(node.type, missing)
      graph[`${scope.prefix}${node.id}`] = { class_type: node.type, inputs }
    }
    return undefined
  }

  const problem = add(root)
  return problem ? { problem } : graph
}

/**
 * The widget values of `node`, named by the order of the widget inputs `spec` gives (required, then optional): by
 * `widgets_values_named` where the editor saved it, else by position, passing over the value saved after a seed. A
 * widget with no value saved takes its default, or a combo its first choice. With them, the names of the required
 * widgets, which must end with a value. Refused when a dynamic input's choice adds widgets, as which values they take
 * is not known, or when an input's type is neither a widget's nor one a node outputs, as whether it takes a value is
 * not known.
 */
function widgetsOf(
  node: EditorNode,
  spec: NodeInfo,
  produced: Set<string>,
): { inputs: Record<string, unknown>; required: string[] } | { problem: string } {
  const named = node.widgets_values_named ?? (isRecord(node.widgets_values) ? node.widgets_values : undefined)
  const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
  const inputs: Record<string, unknown> = {}
  const required: string[] = []
  let at = 0
  /** Whether input `name` of `type` is a widget, by its type, else by the socket the editor saved for it. */
  const isWidget = (name: string, type: unknown, options: Record<string, unknown>): boolean | undefined => {
    if (options['forceInput']) return false
    if (Array.isArray(type) || WIDGETS.has(type as string)) return true
    const socket = node.inputs?.find((input) => input.name === name)
    if (socket) return !!socket.widget
    // The wan template's math node grows sockets for numbers that are linked, never typed in.
    if (type === AUTOGROW) return node.inputs?.some((input) => input.name?.startsWith(`${name}.`) && input.widget) ? undefined : false
    return typeof type === 'string' && type.split(',').every((part) => part === '*' || produced.has(part)) ? false : undefined
  }
  const take = (name: string, [type, given]: unknown[], must: boolean): string | undefined => {
    const options = isRecord(given) ? given : {}
    const widget = isWidget(name, type, options)
    if (widget === undefined) return unknownType(node.type, name, type)
    if (!widget) return undefined
    if (type === DYNAMIC_GROUP) return changing(node.type)
    const value = named && name in named ? named[name] : at < values.length ? values[at] : defaultOf(type, options)
    at++
    if ((options['control_after_generate'] || (type === 'INT' && /^(noise_)?seed$/.test(name))) && CONTROL.has(values[at] as string)) at++
    // An optional widget the page draws itself, such as CameraAngle's 3D view, is kept in the page and not sent.
    if (must) required.push(name)
    if ((must || options['widgetType'] === undefined) && value !== undefined) inputs[name] = sent(value)
    if (type !== DYNAMIC_COMBO) return undefined
    const choice = (options['options'] as { key?: unknown; inputs?: NodeInfo['input'] }[] | undefined)?.find((o) => o.key === value)
    if (!choice) return changing(node.type)
    // A choice that adds only further dynamic inputs (SaveVideo's format, then its codec) is one value after another.
    for (const section of ['required', 'optional'] as const)
      for (const [sub, subSpec] of Object.entries(choice.inputs?.[section] ?? {})) {
        const why = subSpec[0] === DYNAMIC_COMBO ? take(`${name}.${sub}`, subSpec, must && section === 'required') : changing(node.type)
        if (why) return why
      }
    return undefined
  }
  for (const section of ['required', 'optional'] as const) {
    const specs = spec.input?.[section] ?? {}
    for (const name of spec.input_order?.[section] ?? Object.keys(specs)) {
      const why = specs[name] && take(name, specs[name], section === 'required')
      if (why) return { problem: why }
    }
  }
  return { inputs, required }
}

function defaultOf(type: unknown, options: Record<string, unknown>): unknown {
  if ('default' in options) return options['default']
  if (Array.isArray(type)) return type[0]
  const choices = options['options']
  if (!Array.isArray(choices)) return undefined
  return type === DYNAMIC_COMBO ? (choices[0] as { key?: unknown } | undefined)?.key : choices[0]
}
