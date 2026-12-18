import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { toApi, type Editor, type ObjectInfo } from './editor.ts'
import type { Graph } from './workflows.ts'

const fixture = <T>(name: string) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8')) as T
const INFO = fixture<ObjectInfo>('object_info')
type Node = Editor['nodes'][number]

/** The txt2img workflow with `change` made to it: nodes replaced or added by id, links replaced or added by id. */
function txt2img(change: { nodes?: Partial<Node>[]; links?: unknown[][] } = {}): Editor {
  const editor = fixture<Editor>('editor-txt2img')
  const links = editor.links as unknown[][]
  for (const node of change.nodes ?? []) {
    const at = editor.nodes.findIndex((n) => n.id === node.id)
    if (at === -1) editor.nodes.push(node as Node)
    else editor.nodes[at] = { ...editor.nodes[at]!, ...node }
  }
  for (const link of change.links ?? []) {
    const at = links.findIndex((l) => l[0] === link[0])
    if (at === -1) links.push(link)
    else links[at] = link
  }
  return editor
}

const LORA: Partial<Node> = {
  id: 12,
  type: 'LoraLoader',
  inputs: [
    { name: 'model', type: 'MODEL', link: 1 },
    { name: 'clip', type: 'CLIP', link: 11 },
  ],
  outputs: [{ type: 'MODEL' }, { type: 'CLIP' }],
  widgets_values: ['detail.safetensors', 0.8, 0.8],
}
/** The LoRA, in `mode`, between the checkpoint and what takes its model and the positive prompt's CLIP. */
const throughLora = (mode: number): Parameters<typeof txt2img>[0] => ({
  nodes: [
    { ...LORA, mode },
    {
      id: 3,
      inputs: txt2img()
        .nodes.find((n) => n.id === 3)!
        .inputs!.map((i) => (i.name === 'model' ? { ...i, link: 12 } : i)),
    },
  ],
  links: [
    [1, 4, 0, 12, 0, 'MODEL'],
    [11, 4, 1, 12, 1, 'CLIP'],
    [12, 12, 0, 3, 0, 'MODEL'],
    [3, 12, 1, 6, 0, 'CLIP'],
  ],
})

describe('converting a workflow saved by ComfyUI’s editor', () => {
  it('gives the API graph ComfyUI queues, naming each widget value by the order /object_info gives', () => {
    expect(toApi(txt2img(), INFO)).toEqual({
      '3': {
        class_type: 'KSampler',
        inputs: {
          seed: 156680208700286,
          steps: 25,
          cfg: 7,
          sampler_name: 'dpmpp_2m',
          scheduler: 'karras',
          denoise: 1,
          model: ['4', 0],
          positive: ['6', 0],
          negative: ['7', 0],
          latent_image: ['5', 0],
        },
      },
      '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' } },
      '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
      '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse on a cliff at dawn, mist over the sea', clip: ['4', 1] } },
      '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, watermark', clip: ['4', 1] } },
      '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
      '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI', images: ['8', 0] } },
    } satisfies Graph)
  })

  it.each<[string, Parameters<typeof txt2img>[0], (graph: Graph) => void]>([
    [
      'a seed saved without the value of what to do with it after a run, by an older editor',
      { nodes: [{ id: 3, widgets_values: [7, 25, 7, 'dpmpp_2m', 'karras', 1] }] },
      (graph) => expect(graph['3']!.inputs).toMatchObject({ seed: 7, steps: 25, cfg: 7, denoise: 1 }),
    ],
    [
      'a reroute, which the link goes through',
      {
        nodes: [
          { id: 11, type: 'Reroute', inputs: [{ name: '', type: '*', link: 8 }], outputs: [{ type: 'VAE' }] },
          {
            id: 8,
            inputs: [
              { name: 'samples', type: 'LATENT', link: 7 },
              { name: 'vae', type: 'VAE', link: 10 },
            ],
          },
        ],
        links: [
          [8, 4, 2, 11, 0, 'VAE'],
          [10, 11, 0, 8, 1, 'VAE'],
        ],
      },
      (graph) => {
        expect(graph['8']!.inputs['vae']).toEqual(['4', 2])
        expect(graph['11']).toBeUndefined()
      },
    ],
    [
      'a bypassed node, whose inputs of the same types stand in for its outputs',
      throughLora(4),
      (graph) => {
        expect(graph['3']!.inputs['model']).toEqual(['4', 0])
        expect(graph['6']!.inputs['clip']).toEqual(['4', 1])
        expect(graph['12']).toBeUndefined()
      },
    ],
    [
      'a muted node, which feeds nothing',
      throughLora(2),
      (graph) => {
        expect(graph['3']!.inputs).not.toHaveProperty('model')
        expect(graph['6']!.inputs).not.toHaveProperty('clip')
        expect(graph['12']).toBeUndefined()
      },
    ],
    [
      'a primitive node, whose value goes to the widget it is linked to',
      {
        nodes: [
          { id: 13, type: 'PrimitiveNode', outputs: [{ type: 'INT' }], widgets_values: [42, 'fixed'] },
          {
            id: 3,
            inputs: [...txt2img().nodes.find((n) => n.id === 3)!.inputs!, { name: 'seed', type: 'INT', link: 13 }],
          },
        ],
        links: [[13, 13, 0, 3, 4, 'INT']],
      },
      (graph) => {
        expect(graph['3']!.inputs['seed']).toBe(42)
        expect(graph['13']).toBeUndefined()
      },
    ],
    [
      'widget values the editor saved by name as well, which win over their positions',
      { nodes: [{ id: 5, widgets_values: [1, 2, 3], widgets_values_named: { width: 768, height: 512, batch_size: 1 } }] },
      (graph) => expect(graph['5']!.inputs).toEqual({ width: 768, height: 512, batch_size: 1 }),
    ],
  ])('handles %s', (_, change, check) => {
    const graph = toApi(txt2img(change), INFO)
    if ('problem' in graph) throw new Error(String(graph.problem))
    check(graph)
  })

  it.each<[string, Editor, ObjectInfo, string]>([
    [
      'with a node class the server lacks',
      txt2img({ nodes: [{ id: 14, type: 'ImpactWildcardEncode', mode: 0 }] }),
      INFO,
      '缺少节点：ImpactWildcardEncode',
    ],
    [
      'with a node whose options add widgets of their own',
      txt2img(),
      { ...INFO, EmptyLatentImage: { input: { required: { size: ['COMFY_DYNAMICCOMBO_V3', {}] } } } },
      '不支持：用到参数随选项变化的节点 EmptyLatentImage',
    ],
    [
      'with an input of a type that is no widget’s and no node’s output, saved with no socket',
      txt2img({ nodes: [{ id: 14, type: 'ColorThenSize', mode: 0, widgets_values: ['#ff0000', 640] }] }),
      { ...INFO, ColorThenSize: { input: { required: { color: ['COLOR', {}], size: ['INT', {}] } } } },
      '不支持：节点 ColorThenSize 的参数 color 类型未知（COLOR）',
    ],
    [
      'with a required widget that has no value saved and no default',
      txt2img({ nodes: [{ id: 14, type: 'Caption', mode: 0, widgets_values: [] }] }),
      { ...INFO, Caption: { input: { required: { text: ['STRING', {}] } } } },
      '不支持：节点 Caption 的必填参数 text 没有值',
    ],
  ])('refuses a workflow %s, saying why', (_, editor, info, problem) => {
    expect(toApi(editor, info)).toEqual({ problem })
  })

  it.each<[string, Partial<Node>['inputs'], ObjectInfo[string]['output'], Record<string, unknown>]>([
    [
      'saved as a widget’s socket takes the first value, and the widget after it the next',
      [{ name: 'color', type: 'COLOR', widget: { name: 'color' }, link: null }],
      [],
      { color: '#ff0000', size: 640 },
    ],
    ['of a type a node outputs takes a link, so the widget after it takes the first value', [], ['COLOR'], { size: '#ff0000' }],
  ])('names the widget values of a node whose input of a type not listed as a widget’s is %s', (_, inputs, output, expected) => {
    const info: ObjectInfo = {
      ...INFO,
      ColorThenSize: { input: { required: { color: ['COLOR', {}], size: ['INT', {}] } } },
      ColorSource: { output },
    }
    const graph = toApi(txt2img({ nodes: [{ id: 14, type: 'ColorThenSize', mode: 0, inputs, widgets_values: ['#ff0000', 640] }] }), info)
    expect(graph).toHaveProperty(['14', 'inputs'], expected)
  })

  it('sends a required widget the page draws itself, as the node needs its value', () => {
    const info: ObjectInfo = {
      ...INFO,
      Painter: { input: { required: { mask: ['STRING', { widgetType: 'PAINTER' }], width: ['INT', {}], height: ['INT', {}] } } },
    }
    const graph = toApi(txt2img({ nodes: [{ id: 14, type: 'Painter', mode: 0, widgets_values: ['painter/mask.png', 768, 512] }] }), info)
    expect(graph).toHaveProperty(['14', 'inputs'], { mask: 'painter/mask.png', width: 768, height: 512 })
  })

  it('refuses a node only the editor’s page understands, by name, when the server has its pack', () => {
    // The pack's other nodes are on the server, so it is loaded and the node is one of its page's.
    const info: ObjectInfo = { ...INFO, 'Prompts Everywhere': { python_module: 'custom_nodes.cg-use-everywhere' } }
    const editor = txt2img({ nodes: [{ id: 14, type: 'Anything Everywhere', mode: 0, properties: { cnr_id: 'cg-use-everywhere' } }] })
    expect(toApi(editor, info)).toEqual({ problem: '不支持：用到只在 ComfyUI 网页里起作用的节点 Anything Everywhere' })
  })
})

/**
 * Templates of Comfy-Org/workflow_templates (MIT), each with the API workflow the pinned ComfyUI's page exported for
 * it with 导出（API）: ComfyUI v0.45.0 with frontend 1.58.5 (test/fixtures/editor/provenance.json).
 */
describe('converting a workflow with subgraphs', () => {
  const editor = <T>(name: string) => fixture<T>(`editor/${name}`)
  const SUBGRAPH_INFO = editor<ObjectInfo>('object_info')
  const turbo = () => editor<Editor>('image_z_image_turbo')
  const converted = (workflow: Editor) => {
    const graph = toApi(workflow, SUBGRAPH_INFO)
    if ('problem' in graph) throw new Error(String(graph.problem))
    return graph
  }
  /** The z-image template's subgraph, whose nodes are changed in place. */
  const inner = (workflow: Editor) => workflow.definitions!.subgraphs![0]!.nodes!

  it.each(['image_z_image_turbo', 'video_wan2_2_14B_i2v', 'template_qwen_multiangle.app', 'image_netayume_lumina_t2i'])(
    'gives for %s what ComfyUI’s export gives',
    (name) => {
      const exported = editor<Record<string, { class_type: string; inputs: Record<string, unknown> }>>(`${name}.api`)
      const expected = Object.fromEntries(Object.entries(exported).map(([id, { class_type, inputs }]) => [id, { class_type, inputs }]))
      expect(converted(editor<Editor>(name))).toEqual(expected)
    },
  )

  it('hands on the input of a bypassed node inside a subgraph', () => {
    const workflow = turbo()
    inner(workflow).find((n) => n.id === 11)!.mode = 4
    const graph = converted(workflow)
    expect(graph['57:3']!.inputs['model']).toEqual(['57:28', 0])
    expect(graph['57:11']).toBeUndefined()
  })

  it('runs none of the nodes of a muted subgraph node', () => {
    const workflow = turbo()
    workflow.nodes.find((n) => n.id === 57)!.mode = 2
    expect(converted(workflow)).toEqual({ '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'z-image-turbo' } } })
  })

  it('gives a widget inside a subgraph the value the subgraph node saved for its input', () => {
    const workflow = turbo()
    const values = ['a red fox', 768, 512, 42, 4, 'z.safetensors', 'qwen.safetensors', 'ae.safetensors']
    workflow.nodes.find((n) => n.id === 57)!.widgets_values = values
    const graph = converted(workflow)
    expect(graph['57:27']!.inputs['text']).toBe('a red fox')
    expect(graph['57:13']!.inputs).toMatchObject({ width: 768, height: 512 })
    expect(graph['57:3']!.inputs).toMatchObject({ seed: 42, steps: 4 })
  })

  it('refuses a subgraph node whose saved values do not match the inputs that feed widgets, rather than guess whose is whose', () => {
    const workflow = turbo()
    workflow.nodes.find((n) => n.id === 57)!.widgets_values = ['a red fox']
    expect(toApi(workflow, SUBGRAPH_INFO)).toEqual({ problem: '不支持：子图 Text to Image (Z-Image-Turbo) 保存的参数和它的输入对不上' })
  })
})

/**
 * KJNodes' SetNode and GetNode, saved as ComfyUI's editor saves them with the pack installed: the name is the one
 * widget value, a Set takes one input and a Get gives one output.
 */
describe('converting a workflow with SetNode and GetNode', () => {
  const setGet = () => fixture<Editor>('editor-setget')
  const virtual = (type: 'SetNode' | 'GetNode', id: number, name: string, socket: { type: string; link: number }): Node => ({
    id,
    type,
    mode: 0,
    inputs: type === 'SetNode' ? [{ name: socket.type, ...socket }] : [],
    outputs: [{ name: socket.type, type: socket.type, links: type === 'GetNode' ? [socket.link] : null }],
    properties: type === 'SetNode' ? { previousName: name } : {},
    widgets_values: [name],
  })

  it('a GetNode takes the link of the SetNode of its name', () => {
    expect(toApi(setGet(), INFO)).toEqual(toApi(txt2img(), INFO))
  })

  it('Set and Get inside a subgraph resolve within it', () => {
    const SUBGRAPH_INFO = fixture<ObjectInfo>('editor/object_info')
    const workflow = fixture<Editor>('editor/image_z_image_turbo')
    // A Set of the same name outside the subgraph, which the Get inside must not take.
    workflow.nodes.push(virtual('SetNode', 200, 'model', { type: 'IMAGE', link: 63 }))
    workflow.links!.push([63, 57, 0, 200, 0, 'IMAGE'])
    const subgraph = workflow.definitions!.subgraphs![0]!
    subgraph.nodes!.push(
      virtual('SetNode', 100, 'model', { type: 'MODEL', link: 13 }),
      virtual('GetNode', 101, 'model', { type: 'MODEL', link: 90 }),
    )
    const links = subgraph.links as { id: number; origin_id: number; origin_slot: number; target_id: number; target_slot: number }[]
    Object.assign(
      links.find((l) => l.id === 13)!,
      { target_id: 100, target_slot: 0 },
    )
    links.push({ id: 90, origin_id: 101, origin_slot: 0, target_id: 3, target_slot: 0 })
    subgraph.nodes!.find((n) => n.id === 3)!.inputs!.find((i) => i.name === 'model')!.link = 90
    const graph = toApi(workflow, SUBGRAPH_INFO)
    expect(graph).toHaveProperty(['57:3', 'inputs', 'model'], ['57:11', 0])
    expect(Object.keys(graph).filter((id) => /(^|:)(100|101|200)$/.test(id))).toEqual([])
  })

  it('a GetNode with no SetNode refuses the workflow by name', () => {
    const workflow = setGet()
    workflow.nodes.find((n) => n.id === 12)!.widgets_values = ['decoder']
    expect(toApi(workflow, INFO)).toEqual({ problem: '不支持：Get 节点「vae」没有对应的 Set 节点' })
  })

  it('a GetNode with no SetNode refuses the workflow by name though a node that takes its value comes first', () => {
    const workflow = setGet()
    const negative = workflow.nodes.find((n) => n.id === 7)!
    // The text comes in from the Get alone, so the node has no value of its own for it.
    negative.widgets_values = []
    negative.inputs!.push({ name: 'text', type: 'STRING', widget: { name: 'text' }, link: 30 })
    workflow.nodes.push(virtual('GetNode', 15, 'negative', { type: 'STRING', link: 30 }))
    workflow.links!.push([30, 15, 0, 7, 1, 'STRING'])
    expect(toApi(workflow, INFO)).toEqual({ problem: '不支持：Get 节点「negative」没有对应的 Set 节点' })
  })
})
