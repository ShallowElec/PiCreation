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
    ['with subgraphs', { ...txt2img(), definitions: { subgraphs: [{ id: 'a' }] } }, INFO, '暂不支持带子图的工作流'],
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
      '暂不支持节点 EmptyLatentImage：它的参数随选项变化',
    ],
  ])('refuses a workflow %s, saying why', (_, editor, info, problem) => {
    expect(toApi(editor, info)).toEqual({ problem })
  })
})
