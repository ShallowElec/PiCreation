/**
 * The inputs a workflow's author marked for its users, as ComfyUI keeps them: the inputs chosen in App Mode
 * (`extra.linearData.inputs`), else those of the one subgraph that holds the pipeline. Each is either one of the
 * request's own values, a picture the request brings, or a field of the model's own. Worked out from the workflow as
 * the editor saved it, its conversion to the API format, and what `/object_info` says of the node classes.
 */
import type { GenerateRequest, ModelChoice, ModelField } from '@picreation/plugin-api'
import { choicesOf, linksOf, SUBGRAPH_INPUTS, type Editor, type EditorNode, type ObjectInfo, type Subgraph } from './editor.ts'
import { FIRST_FRAME, isLink, LAST_FRAME, type Graph } from './workflows.ts'

/** An input of a node of the API graph: the node's execution id and the input's name. */
interface Place {
  node: string
  input: string
}

/** The request's own values a marked input can take. */
type Bound = 'prompt' | 'negative' | 'seed' | 'steps' | 'cfg' | 'width' | 'height' | 'duration'
/** The request's pictures a marked LoadImage or LoadImageMask can take. */
type Picture = 'init' | 'mask' | 'reference' | 'first' | 'last'

export interface Marks {
  /** The inputs that take the request's own values, which are not offered again as fields. */
  bound: { to: Bound; places: Place[] }[]
  /**
   * The LoadImage and LoadImageMask nodes marked, in marked order, each with the picture it takes: the references in this
   * order are the request's. A picture to redraw also names the samplers its latent goes to, whose `denoise` is the
   * strength. A LoadImage whose mask output is used takes the request's mask too, as an entry of its own.
   */
  pictures: { node: string; picture: Picture; samplers?: string[] }[]
  /** The other marked inputs: the model's fields, with the class of the node each fills and the inputs its value goes to. */
  fields: { field: ModelField; type: string; places: Place[] }[]
  /** The marked inputs that are none of these, each with why, for the log. */
  skipped: string[]
}

/** A marked input: its field id, its name and the label its author gave it, and the inputs of the API graph it feeds. */
interface Marked {
  id: string
  name: string
  label: string | undefined
  places: Place[]
}

/**
 * The marks of `editor`, converted to `graph`: those of the first of App Mode's inputs and the subgraph's that gives
 * any; undefined when neither does, so the workflow is filled as an unmarked one is.
 */
export function marksOf(editor: Editor, graph: Graph, info: ObjectInfo): Marks | undefined {
  const subgraphs = new Map((editor.definitions?.subgraphs ?? []).map((s) => [s.id, s]))
  const skipped: string[] = []
  for (const marked of [appInputs(editor, subgraphs), subgraphInputs(editor, graph, info, subgraphs)]) {
    const marks = sorted(marked, graph, info)
    skipped.push(...marks.skipped)
    if (marks.bound.length || marks.pictures.length || marks.fields.length) return { ...marks, skipped }
  }
  return undefined
}

/**
 * The inputs App Mode marked, `[node id, widget]` each, where the id may be an execution path into subgraphs
 * (`219:161`). A subgraph node's widget is its subgraph's input of that name, which feeds the widgets inside.
 */
function appInputs(editor: Editor, subgraphs: Map<string, Subgraph>): Marked[] {
  const inputs = (editor.extra?.['linearData'] as { inputs?: unknown } | null | undefined)?.inputs
  return (Array.isArray(inputs) ? inputs : []).flatMap((entry): Marked[] => {
    if (!Array.isArray(entry) || typeof entry[1] !== 'string') return []
    const [at, name] = [String(entry[0]), entry[1]]
    const node = nodeAt(editor, subgraphs, at)
    const subgraph = node && subgraphs.get(node.type)
    const slot = subgraph?.inputs?.findIndex((input) => input.name === name) ?? -1
    const label = node?.inputs?.find((input) => input.name === name)?.label || subgraph?.inputs?.[slot]?.label || undefined
    const places = subgraph ? inside(subgraphs, `${at}:`, subgraph, slot) : [{ node: at, input: name }]
    return [{ id: `${at}.${name}`, name, label, places }]
  })
}

/** The editor's node at execution path `at`, through the subgraphs it names. */
export function nodeAt(editor: Editor, subgraphs: Map<string, Subgraph>, at: string): EditorNode | undefined {
  let nodes = editor.nodes
  let node: EditorNode | undefined
  for (const id of at.split(':')) {
    node = nodes.find((n) => String(n.id) === id)
    if (!node) return undefined
    nodes = subgraphs.get(node.type)?.nodes ?? []
  }
  return node
}

/**
 * The inputs of the one subgraph node at the top whose outputs lead to what the workflow saves, in slot order; none when
 * no node or several do, as which holds the pipeline is then not known.
 */
function subgraphInputs(editor: Editor, graph: Graph, info: ObjectInfo, subgraphs: Map<string, Subgraph>): Marked[] {
  const leading = editor.nodes.filter((node) => subgraphs.has(node.type) && savesFrom(graph, info, `${node.id}:`))
  if (leading.length !== 1) return []
  const node = leading[0]!
  const subgraph = subgraphs.get(node.type)!
  return (subgraph.inputs ?? []).flatMap(({ name, label }, slot) =>
    name
      ? [
          {
            id: `${node.id}.${name}`,
            name,
            label: label || node.inputs?.find((i) => i.name === name)?.label || undefined,
            places: inside(subgraphs, `${node.id}:`, subgraph, slot),
          },
        ]
      : [],
  )
}

/** The inputs inside a subgraph node, whose nodes' ids start with `prefix`, that its input `slot` feeds, at every depth. */
function inside(subgraphs: Map<string, Subgraph>, prefix: string, subgraph: Subgraph, slot: number): Place[] {
  return [...linksOf(subgraph.links).values()].flatMap((link) => {
    if (link.origin !== String(SUBGRAPH_INPUTS) || link.slot !== slot) return []
    const node = subgraph.nodes?.find((n) => String(n.id) === link.target)
    const name = node?.inputs?.[link.targetSlot]?.name
    if (!node || !name) return []
    const nested = subgraphs.get(node.type)
    if (!nested) return [{ node: `${prefix}${node.id}`, input: name }]
    return inside(subgraphs, `${prefix}${node.id}:`, nested, nested.inputs?.findIndex((input) => input.name === name) ?? -1)
  })
}

/** Whether a node whose execution id starts with `prefix` is, or feeds, an output node of `graph`. */
function savesFrom(graph: Graph, info: ObjectInfo, prefix: string): boolean {
  const flows = consumersOf(graph)
  const queue = Object.keys(graph).filter((id) => id.startsWith(prefix))
  for (const seen = new Set<string>(); queue.length;) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    if (info[graph[id]!.class_type]?.output_node) return true
    queue.push(...(flows.get(id) ?? []).map(({ node }) => node))
  }
  return false
}

/** By node id, the inputs that take one of its outputs: the node, the input's name and the output's index. */
function consumersOf(graph: Graph): Map<string, { node: string; input: string; slot: number }[]> {
  const flows = new Map<string, { node: string; input: string; slot: number }[]>()
  for (const [node, { inputs }] of Object.entries(graph))
    for (const [input, value] of Object.entries(inputs))
      if (isLink(value)) flows.set(value[0], [...(flows.get(value[0]) ?? []), { node, input, slot: value[1] }])
  return flows
}

/** What `/object_info` says of input `input` of node class `type`: `[type, options]`. */
function specOf(info: ObjectInfo, type: string, input: string): unknown[] | undefined {
  const inputs = info[type]?.input
  return inputs?.required?.[input] ?? inputs?.optional?.[input]
}

/** Sorts what `marked` feed in `graph` into the request's values, its pictures and fields, in their order. */
function sorted(marked: Marked[], graph: Graph, info: ObjectInfo): Marks {
  const marks: Marks = { bound: [], pictures: [], fields: [], skipped: [] }
  const flows = consumersOf(graph)
  const outputs = (id: string) => info[graph[id]?.class_type ?? '']?.output ?? []
  const ids = new Set<string>()

  /** Which conditioning of a sampler node `id`'s output goes to, through the nodes between: `positive` or `negative`. */
  const sideOf = (id: string): string | undefined => {
    const queue = [id]
    for (const seen = new Set<string>(); queue.length;) {
      const at = queue.shift()!
      if (seen.has(at)) continue
      seen.add(at)
      for (const { node, input } of flows.get(at) ?? []) {
        const { inputs } = graph[node]!
        if ((input === 'positive' || input === 'negative') && isLink(inputs['positive']) && isLink(inputs['negative'])) return input
        queue.push(node)
      }
    }
    return undefined
  }

  /**
   * Where the latent node `id` makes from a picture goes: the samplers that take it as `latent_image`, and whether a node
   * that makes conditioning takes it, as an edit model's reference does (ReferenceLatent). Only its LATENT outputs are
   * followed, as InpaintModelConditioning's conditioning goes to the samplers too.
   */
  const latentOf = (id: string) => {
    const samplers: string[] = []
    let conditioning = false
    const made = outputs(id)
    const queue = (flows.get(id) ?? []).filter(({ slot }) => made[slot] === 'LATENT')
    for (const seen = new Set([id]); queue.length;) {
      const { node, input } = queue.shift()!
      if (input === 'latent_image') samplers.push(node)
      else if (outputs(node).includes('CONDITIONING')) conditioning = true
      else if (!seen.has(node)) {
        seen.add(node)
        queue.push(...(flows.get(node) ?? []))
      }
    }
    return { samplers, conditioning }
  }

  /**
   * The picture LoadImage `id` takes, by where it goes through the nodes that pass a picture on (ImageScale…): a video's
   * first or last frame, else a reference when a node that makes conditioning takes it, else the picture to redraw when
   * the latent a node makes of it is a sampler's: VAEEncode, VAEEncodeTiled, VAEEncodeForInpaint, or
   * InpaintModelConditioning, which makes conditioning too and so is told by the input it takes the picture at, `pixels`.
   */
  const pictureOf = (id: string): Marks['pictures'][number] | undefined => {
    const found = new Map<Picture, string[]>()
    const queue: [string, number][] = [[id, 0]]
    for (const seen = new Set([id]); queue.length;) {
      const [at, slot] = queue.shift()!
      for (const { node, input, slot: from } of flows.get(at) ?? []) {
        if (from !== slot) continue
        const type = graph[node]!.class_type
        if (FIRST_FRAME.includes(input) || FIRST_FRAME.includes(`${type}.${input}`)) found.set('first', [])
        else if (LAST_FRAME.includes(input)) found.set('last', [])
        else if (outputs(node).includes('CONDITIONING') && input !== 'pixels') found.set('reference', [])
        else if (outputs(node).includes('LATENT')) {
          const { samplers, conditioning } = latentOf(node)
          if (samplers.length) found.set('init', samplers)
          if (conditioning) found.set('reference', [])
        } else if (!seen.has(node)) {
          seen.add(node)
          outputs(node).forEach((output, i) => {
            if (output === 'IMAGE') queue.push([node, i])
          })
        }
      }
    }
    const picture = (['first', 'last', 'reference', 'init'] as const).find((p) => found.has(p))
    if (!picture) return undefined
    return picture === 'init' ? { node: id, picture, samplers: found.get('init')! } : { node: id, picture }
  }

  /** The LoadImage a picture input's link comes from, through the nodes that pass a picture on. */
  const loaderOf = (link: [string, number]): string | undefined => {
    for (const seen = new Set<string>(); ;) {
      const node = graph[link[0]]
      if (!node || seen.has(link[0]) || outputs(link[0])[link[1]] !== 'IMAGE') return undefined
      if (node.class_type === 'LoadImage') return link[0]
      seen.add(link[0])
      const next = Object.values(node.inputs).find((v): v is [string, number] => isLink(v) && outputs(v[0])[v[1]] === 'IMAGE')
      if (!next) return undefined
      link = next
    }
  }

  /** The node a mask input's link comes from when it loads one: a LoadImageMask, or a LoadImage's mask output. */
  const maskOf = ([node, slot]: [string, number]): string | undefined => {
    const type = graph[node]?.class_type
    return (type === 'LoadImageMask' && slot === 0) || (type === 'LoadImage' && slot === 1) ? node : undefined
  }

  /** Whether output `slot` of node `id` goes anywhere. */
  const used = (id: string, slot: number) => (flows.get(id) ?? []).some((flow) => flow.slot === slot)

  /** The pictures a LoadImage, whose second output is the mask, or the mask a LoadImageMask, at node `loader` takes. */
  const picturesOf = (loader: string): Marks['pictures'] => {
    if (graph[loader]!.class_type === 'LoadImageMask') return used(loader, 0) ? [{ node: loader, picture: 'mask' }] : []
    const found = pictureOf(loader)
    return [...(found ? [found] : []), ...(used(loader, 1) ? [{ node: loader, picture: 'mask' as const }] : [])]
  }

  const picture = (m: Marked, loader: string | undefined) => {
    const found = loader === undefined ? [] : picturesOf(loader)
    if (!found.length) return void marks.skipped.push(`${m.id} feeds no picture input the app fills`)
    for (const p of found) if (!marks.pictures.some((q) => q.node === p.node && q.picture === p.picture)) marks.pictures.push(p)
  }

  for (const m of marked) {
    if (ids.has(m.id)) continue
    ids.add(m.id)
    const places = m.places.filter((p) => graph[p.node]?.inputs[p.input] !== undefined)
    const at = places[0]
    if (!at) {
      marks.skipped.push(`${m.id} is not in the workflow that runs`)
      continue
    }
    const { class_type: type, inputs } = graph[at.node]!
    const value = inputs[at.input]
    const spec = specOf(info, type, at.input)
    const kind = Array.isArray(spec?.[0]) || choicesOf(spec) ? 'COMBO' : spec?.[0]
    if ((type === 'LoadImage' || type === 'LoadImageMask') && at.input === 'image') {
      picture(m, at.node)
      continue
    }
    if (isLink(value)) {
      if (kind === 'IMAGE') picture(m, loaderOf(value as [string, number]))
      else if (kind === 'MASK') picture(m, maskOf(value as [string, number]))
      else marks.skipped.push(`${m.id} takes another node's output`)
      continue
    }
    const to = boundTo(m, places, kind, () => sideOf(at.node))
    if (to) {
      marks.bound.push({ to, places })
      continue
    }
    const field = fieldOf(m, kind, spec, value)
    if (typeof field === 'string') marks.skipped.push(`${m.id} ${field}`)
    else marks.fields.push({ field: { id: m.id, title: field.title, field }, type, places })
  }
  return marks
}

/**
 * Why request `r` cannot fill the pictures `marks` take, if it cannot: a LoadImage marked and left without a picture
 * would keep the file named when the workflow was exported, so the run would use a picture nobody chose; and a
 * reference more than those marked would have nowhere to go.
 */
export function picturesLacking(
  marks: Marks,
  r: Pick<GenerateRequest, 'init' | 'mask' | 'references' | 'firstFrame' | 'lastFrame'>,
): string | undefined {
  const takes = (picture: Picture) => marks.pictures.some((p) => p.picture === picture)
  const references = marks.pictures.filter((p) => p.picture === 'reference').length
  const given = r.references?.length ?? 0
  if (given < references) return `这个工作流需要 ${references} 张参考图`
  if (given > references) return references ? `这个工作流最多用 ${references} 张参考图` : '这个工作流不用参考图'
  if (!r.init && takes('init')) return '这个工作流需要一张底图'
  if (!r.mask && takes('mask')) return '这个工作流需要一张遮罩'
  if (!r.firstFrame && takes('first')) return '这个工作流需要一张首帧'
  if (!r.lastFrame && takes('last')) return '这个工作流需要一张尾帧'
  return undefined
}

/** The image inputs a marked workflow actually takes, for its catalog entry. */
export function imageInputsOf(marks: Marks, graph: Graph): ModelChoice['imageInputs'] | undefined {
  const references = marks.pictures.filter((picture) => picture.picture === 'reference').length
  const required = [
    ...new Set(
      marks.pictures.flatMap((picture) =>
        picture.picture === 'init' || picture.picture === 'first' || picture.picture === 'last' ? [picture.picture] : [],
      ),
    ),
  ]
  const strength = marks.pictures.some(
    (picture) => picture.picture === 'init' && picture.samplers?.some((sampler) => typeof graph[sampler]?.inputs['denoise'] === 'number'),
  )
  return references || required.length || strength
    ? {
        ...(references ? { references } : {}),
        ...(required.length ? { required } : {}),
        ...(strength ? { strength } : {}),
      }
    : undefined
}

/**
 * The request's own value marked input `m` takes: by its name, or that of an input it feeds, for the seed, steps, CFG
 * and size; its text when it goes to a sampler's conditioning; a number labelled `duration`, the video's length.
 */
function boundTo(m: Marked, places: Place[], kind: unknown, side: () => string | undefined): Bound | undefined {
  if (kind === 'STRING') {
    const to = side()
    return to === 'positive' ? 'prompt' : to === 'negative' ? 'negative' : undefined
  }
  if (kind !== 'INT' && kind !== 'FLOAT') return undefined
  const names = new Set([m.name, ...places.map((p) => p.input)])
  if (names.has('seed') || names.has('noise_seed')) return 'seed'
  const known = (['steps', 'cfg', 'width', 'height'] as const).find((name) => names.has(name))
  if (known) return known
  return kind === 'FLOAT' && (m.label ?? m.name) === 'duration' ? 'duration' : undefined
}

/**
 * The field marked input `m` is, by the type `/object_info` gives its input, with the value the workflow saved as its
 * default; why not, for any other type. A choice offers what the server lists now, each by its file's name.
 */
function fieldOf(m: Marked, kind: unknown, spec: unknown[] | undefined, value: unknown): ModelField['field'] | string {
  const title = m.label ?? m.name
  const options = (spec?.[1] ?? {}) as Record<string, unknown>
  const number = (key: string) => (typeof options[key] === 'number' ? { [key]: options[key] as number } : {})
  switch (kind) {
    case 'INT':
    case 'FLOAT':
      return {
        type: 'number',
        title,
        ...(kind === 'INT' ? { integer: true } : {}),
        ...number('min'),
        ...number('max'),
        ...((options['step'] as number) > 0 ? number('step') : {}),
        ...(typeof value === 'number' ? { default: value } : {}),
      }
    case 'BOOLEAN':
      return { type: 'boolean', title, ...(typeof value === 'boolean' ? { default: value } : {}) }
    case 'STRING':
      return { type: 'text', title, ...(typeof value === 'string' ? { default: value } : {}) }
    case 'COMBO': {
      const choices = (choicesOf(spec) ?? []).filter((choice) => choice !== '')
      if (!choices.length) return 'has no choice the server lists'
      return {
        type: 'choice',
        title,
        options: choices.map((choice) => ({ value: choice, title: choice.replace(/^.*[\\/]/, '') || choice })),
        ...(typeof value === 'string' && choices.includes(value) ? { default: value } : {}),
      }
    }
    default:
      return `is of type ${String(kind)}, which no field takes`
  }
}
