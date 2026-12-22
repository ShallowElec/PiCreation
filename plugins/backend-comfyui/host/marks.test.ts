import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { toApi, type Editor, type ObjectInfo } from './editor.ts'
import { imageInputsOf, marksOf, picturesLacking } from './marks.ts'
import { capabilitiesOf, fill, type Asked, type Graph } from './workflows.ts'

const fixture = <T>(name: string) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8')) as T
/** What the pinned ComfyUI says of the templates' nodes, with `files` listed for the model inputs named. */
const infoWith = (files: Record<string, [string, string]>) => {
  const info = fixture<ObjectInfo>('editor/object_info')
  for (const [list, [type, input]] of Object.entries(files)) info[type]!.input!.required![input] = [list.split(',')]
  return info
}
const converted = (editor: Editor, info: ObjectInfo) => {
  const graph = toApi(editor, info)
  if ('problem' in graph) throw new Error(graph.problem as string)
  return graph as Graph
}
const withMarks = (editor: Editor, inputs: unknown[]): Editor => ({ ...editor, extra: { ...editor.extra, linearData: { inputs } } })
const asked: Asked = { prompt: 'a lighthouse', negative: 'blurry', steps: 12, cfg: 5, width: 832, height: 480, seed: 3 }

describe('the inputs a workflow’s author marked', () => {
  it('the inputs App Mode marked become fields in its order', () => {
    const info = infoWith({ 'lightning.safetensors,angles.safetensors': ['LoraLoaderModelOnly', 'lora_name'] })
    const app = fixture<Editor>('editor/template_qwen_multiangle.app')
    const editor = withMarks(app, [
      ...(app.extra!['linearData'] as { inputs: unknown[] }).inputs,
      ['219:145', 'shift'],
      [219, 'value'],
      [219, 'lora_name'],
    ])
    const graph = converted(editor, info)
    const marks = marksOf(editor, graph, info)!
    expect(marks.fields.map(({ field }) => field)).toEqual([
      { id: '219:145.shift', title: 'shift', field: { type: 'number', title: 'shift', min: 0, max: 100, step: 0.01, default: 3.1 } },
      { id: '219.value', title: 'enable_turbo_mode', field: { type: 'boolean', title: 'enable_turbo_mode', default: true } },
      {
        id: '219.lora_name',
        title: 'lightning_lora',
        field: {
          type: 'choice',
          title: 'lightning_lora',
          options: [
            { value: 'lightning.safetensors', title: 'lightning.safetensors' },
            { value: 'angles.safetensors', title: 'angles.safetensors' },
          ],
        },
      },
    ])
    expect(marks.pictures).toEqual([{ node: '1', picture: 'reference' }])
    expect(imageInputsOf(marks, graph)).toEqual({ references: 1 })
    expect(marks.skipped).toEqual(['3.camera_preview is not in the workflow that runs'])
  })

  it('a subgraph’s labelled inputs become fields', () => {
    const info = infoWith({
      'wan2.2/high.safetensors,wan2.2/low.safetensors': ['UNETLoader', 'unet_name'],
      'lightx2v.safetensors': ['LoraLoaderModelOnly', 'lora_name'],
      'umt5.safetensors': ['CLIPLoader', 'clip_name'],
    })
    const editor = fixture<Editor>('editor/video_wan2_2_14B_i2v')
    const graph = converted(editor, info)
    const marks = marksOf(editor, graph, info)!
    expect(marks.bound.map(({ to, places }) => [to, places])).toEqual([
      ['prompt', [{ node: '129:93', input: 'text' }]],
      ['width', [{ node: '129:98', input: 'width' }]],
      ['height', [{ node: '129:98', input: 'height' }]],
      ['duration', [{ node: '129:161', input: 'value' }]],
      ['seed', [{ node: '129:86', input: 'noise_seed' }]],
    ])
    expect(marks.pictures).toEqual([{ node: '97', picture: 'first' }])
    expect(imageInputsOf(marks, graph)).toEqual({ required: ['first'] })
    expect(marks.fields.map(({ field }) => [field.id, field.title, field.field.type])).toEqual([
      ['129.unet_name', 'high_noise_model', 'choice'],
      ['129.lora_name', 'high_noise_lightning_lora', 'choice'],
      ['129.unet_name_1', 'low_noise_model', 'choice'],
      ['129.lora_name_1', 'low_noise_lightning_lora', 'choice'],
      ['129.clip_name', 'clip_name', 'choice'],
      ['129.vae_name', 'vae_name', 'choice'],
      ['129.value', 'enable_turbo_mode', 'boolean'],
    ])
    expect(marks.fields[0]!.field.field).toMatchObject({
      options: [
        { value: 'wan2.2/high.safetensors', title: 'high.safetensors' },
        { value: 'wan2.2/low.safetensors', title: 'low.safetensors' },
      ],
    })
  })

  it('a marked width is bound to the size and not offered as a field', () => {
    const info = fixture<ObjectInfo>('object_info')
    const editor = withMarks(fixture<Editor>('editor-txt2img'), [
      [5, 'width'],
      [5, 'batch_size'],
    ])
    const graph = converted(editor, info)
    const marks = marksOf(editor, graph, info)!
    expect(marks.fields.map(({ field }) => field.id)).toEqual(['5.batch_size'])
    expect(fill(graph, asked, {}, marks)['5']!.inputs).toEqual({ width: 832, height: 1024, batch_size: 1 })
  })
})

describe('filling a workflow with two samplers', () => {
  /** The txt2img workflow with a second KSampler that refines the first one's latent. */
  const refined = (): Editor => {
    const editor = fixture<Editor & { links: unknown[][] }>('editor-txt2img')
    editor.nodes.push({
      id: 11,
      type: 'KSampler',
      inputs: [
        { name: 'model', link: 11 },
        { name: 'positive', link: 12 },
        { name: 'negative', link: 13 },
        { name: 'latent_image', link: 7 },
      ],
      widgets_values: [1, 'fixed', 25, 7, 'euler', 'normal', 0.3],
    })
    editor.nodes.find((n) => n.id === 8)!.inputs![0]!.link = 10
    const links: unknown[][] = editor.links
    editor.links = [
      ...links.filter((l) => l[0] !== 7),
      [7, 3, 0, 11, 3, 'LATENT'],
      [10, 11, 0, 8, 0, 'LATENT'],
      [11, 4, 0, 11, 0, 'MODEL'],
      [12, 6, 0, 11, 1, 'CONDITIONING'],
      [13, 7, 0, 11, 2, 'CONDITIONING'],
    ]
    return editor
  }
  const info = fixture<ObjectInfo>('object_info')
  const steps = (graph: Graph) => [graph['3']!.inputs['steps'], graph['11']!.inputs['steps']]

  it('a marked workflow’s steps go only to the marked sampler', () => {
    const editor = withMarks(refined(), [[3, 'steps']])
    const graph = converted(editor, info)
    expect(steps(fill(graph, asked, {}, marksOf(editor, graph, info)))).toEqual([12, 25])
  })

  it('an unmarked workflow fills as before', () => {
    const editor = refined()
    const graph = converted(editor, info)
    expect(marksOf(editor, graph, info)).toBeUndefined()
    expect(steps(fill(graph, asked, {}))).toEqual([12, 12])
  })
})

describe('a marked picture to redraw', () => {
  /** What the server says of the classes of `redraw`: only their outputs matter here. */
  const info: ObjectInfo = {
    LoadImage: { output: ['IMAGE', 'MASK'] },
    LoadImageMask: { output: ['MASK'] },
    CheckpointLoaderSimple: { output: ['MODEL', 'CLIP', 'VAE'] },
    CLIPTextEncode: { output: ['CONDITIONING'] },
    VAEEncodeTiled: { output: ['LATENT'] },
    VAEEncodeForInpaint: { output: ['LATENT'] },
    InpaintModelConditioning: { output: ['CONDITIONING', 'CONDITIONING', 'LATENT'] },
    KSampler: { output: ['LATENT'] },
    VAEDecode: { output: ['IMAGE'] },
    SaveImage: { output: [], output_node: true },
  }
  /** A workflow that encodes LoadImage 1 with `encoder` into sampler 6, its mask from `mask` when it takes one. */
  const redraw = (encoder: string, mask?: [string, number]): Graph => {
    const conditioning = encoder === 'InpaintModelConditioning'
    const graph: Graph = {
      '1': { class_type: 'LoadImage', inputs: { image: 'saved.png' } },
      '2': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd15.safetensors' } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['2', 1] } },
      '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 1] } },
      '5': {
        class_type: encoder,
        inputs: {
          pixels: ['1', 0],
          vae: ['2', 2],
          ...(mask ? { mask } : {}),
          ...(conditioning ? { positive: ['3', 0], negative: ['4', 0] } : {}),
        },
      },
      '6': {
        class_type: 'KSampler',
        inputs: {
          model: ['2', 0],
          positive: conditioning ? ['5', 0] : ['3', 0],
          negative: conditioning ? ['5', 1] : ['4', 0],
          latent_image: ['5', conditioning ? 2 : 0],
          denoise: 1,
        },
      },
      '7': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['2', 2] } },
      '8': { class_type: 'SaveImage', inputs: { images: ['7', 0] } },
    }
    if (mask?.[0] === '9') graph['9'] = { class_type: 'LoadImageMask', inputs: { image: 'saved-mask.png', channel: 'alpha' } }
    return graph
  }
  const app = (...ids: number[]): Editor => ({
    nodes: ids.map((id) => ({ id, type: id === 9 ? 'LoadImageMask' : 'LoadImage' })),
    extra: { linearData: { inputs: ids.map((id) => [id, 'image']) } },
  })

  it.each(['VAEEncodeTiled', 'VAEEncodeForInpaint', 'InpaintModelConditioning'])(
    'a LoadImage %s encodes into a sampler’s latent is the picture to redraw',
    (encoder) => {
      const graph = redraw(encoder)
      const marks = marksOf(app(1), graph, info)!
      expect(marks.pictures).toEqual([{ node: '1', picture: 'init', samplers: ['6'] }])
      expect(imageInputsOf(marks, graph)).toEqual({ required: ['init'], strength: true })
      expect(fill(graph, { ...asked, init: { path: 'in.png', strength: 0.4 } }, { image: 'in.png' }, marks)['6']!.inputs['denoise']).toBe(
        0.4,
      )
    },
  )

  it('does not offer strength when the redraw sampler has no denoise input', () => {
    const graph = redraw('VAEEncodeTiled')
    delete graph['6']!.inputs['denoise']
    expect(imageInputsOf(marksOf(app(1), graph, info)!, graph)).toEqual({ required: ['init'] })
  })

  it.each([
    ['the LoadImage’s mask output', ['1', 1], [1]],
    ['a LoadImageMask', ['9', 0], [1, 9]],
  ] as const)('the request’s mask goes in place of %s, which makes it an inpaint and not a redraw', (_, mask, marked) => {
    const graph = redraw('VAEEncodeForInpaint', [...mask])
    const marks = marksOf(app(...marked), graph, info)!
    expect(capabilitiesOf(graph, marks)).toEqual(['inpaint'])
    const filled = fill(graph, { ...asked, init: { path: 'in.png', strength: 0.4 } }, { image: 'in.png', mask: 'mask.png' }, marks)
    const [loader] = filled['5']!.inputs['mask'] as [string, number]
    expect([filled['1']!.inputs['image'], filled[loader]]).toEqual([
      'in.png',
      { class_type: 'LoadImageMask', inputs: { image: 'mask.png', channel: 'red' } },
    ])
  })

  it.each([
    ['no picture', {}, '这个工作流需要一张底图'],
    ['a picture and no mask', { init: { path: 'in.png', strength: 0.4 } }, '这个工作流需要一张遮罩'],
    [
      'a reference it does not take',
      { init: { path: 'in.png', strength: 0.4 }, mask: 'mask.png', references: ['a.png'] },
      '这个工作流不用参考图',
    ],
  ])('a request with %s for a marked inpaint is refused, saying why', (_, request, reason) => {
    const graph = redraw('VAEEncodeForInpaint', ['1', 1])
    expect(picturesLacking(marksOf(app(1), graph, info)!, request)).toBe(reason)
  })
})
