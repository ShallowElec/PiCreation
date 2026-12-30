import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localProcesses } from '@picreation/kernel/testing'
import type { GenerateRequest, ModelEntry } from '@picreation/plugin-api'
import { png, requestFor } from '@picreation/provider-kit/testing'
import { fakeComfy, type FakeComfy } from '../test/fakeComfy.ts'
import { Comfy } from './client.ts'
import { choicesOf, type ObjectInfo } from './editor.ts'
import { meshInfo } from './meshFixture.ts'
import { inspectMeshes, MESH_MODELS, meshGraph, meshProblem, type MeshModel } from './meshGraph.ts'
import { isLink, type Graph } from './workflows.ts'

const spec = { kind: 'model3d', resolution: 1024, texture: 1024, fill: 1 / 1.1, background: 'remove' } as const
const request = (model: MeshModel) =>
  requestFor({ model, prompt: '', seed: 56, width: 768, height: 768, media: ['still.png'], creation: { studio: spec } })

it('rejects a TripoSR recipe, vertex colours, extra inputs and unsupported crops instead of ignoring them', async () => {
  const r = await request(MESH_MODELS[0])
  expect(meshProblem(r)).toBeUndefined()
  const invalid: GenerateRequest[] = [
    { ...r, model: 'triposr-v1' },
    { ...r, width: 1024 },
    { ...r, media: [] },
    { ...r, references: ['other.png'] },
    { ...r, meshes: ['scene.glb'] },
    { ...r, creation: { studio: { ...spec, resolution: 256 } } },
    { ...r, creation: { studio: { ...spec, texture: 0 } } },
    { ...r, creation: { studio: { ...spec, background: 'alpha' } } },
    { ...r, creation: { studio: { ...spec, fill: 0.49 } } },
    { ...r, creation: { studio: { ...spec, fill: NaN } } },
  ]
  for (const bad of invalid) expect(meshProblem(bad)).toBeTruthy()
})

/** Follow only the operations which ComfyUI executes for the two requested outputs. */
function resultOf(graph: Graph) {
  const reached = new Set<Graph[string]>()
  function visit(id: string) {
    const node = graph[id]!
    if (reached.has(node)) return
    reached.add(node)
    for (const value of Object.values(node.inputs)) if (isLink(value)) visit(value[0])
  }
  visit('322')
  visit('324')
  const from = (node: Graph[string], key: string, slot = 0) => {
    const link = node.inputs[key]
    if (!isLink(link) || link[1] !== slot) throw new Error(`Wrong source of ${node.class_type}.${key}`)
    return graph[link[0]]!
  }
  const find = (type: string) => [...reached].find((node) => node.class_type === type)!
  const seeds = Object.fromEntries(
    [...reached].filter((n) => n.class_type === 'KSampler').map((n) => [from(n, 'positive').class_type, n.inputs['seed']]),
  )
  return { reached, from, find, seeds }
}

describe('native image reconstruction', () => {
  let server: FakeComfy
  let comfy: Comfy
  let info: ObjectInfo
  const signal = new AbortController().signal
  const inspect = (models?: ModelEntry[]) => inspectMeshes(comfy, models, signal, info)
  beforeEach(async () => {
    server = await fakeComfy()
    server.nodes = info = meshInfo()
    server.stats = { system: { ram_total: 12e9 }, devices: [{ type: 'cuda', vram_total: 12e9, torch_vram_total: 0 }] }
    comfy = new Comfy(server.url, () => {}, 'mesh')
  })
  afterEach(async () => server.close())

  it.each(MESH_MODELS)('renders the same fully baked mesh that %s exports as a GLB', async (id) => {
    const pixal = id === 'studio:pixal3d'
    const setup = (await inspectMeshes(comfy, undefined, signal)).find((s) => s.model.id === id)!
    expect(setup.problem).toBeUndefined()
    expect(setup.model).toMatchObject({
      capabilities: ['studio-image'],
      creative: { studio: { kind: 'model3d', maxInputs: 1, reconstruction: pixal ? 'pixal3d' : 'trellis2' } },
      licence: { terms: expect.stringContaining('DINOv3') },
    })
    const r = await request(id)
    const graph = meshGraph(r, r.seed, 'source.png [temp]', setup.names)
    const { reached, from, find, seeds } = resultOf(graph)
    expect(reached.size).toBe(Object.keys(graph).length)
    expect(graph['322']!.class_type).toBe('Save3DAdvanced')
    expect(graph['324']!.class_type).toBe('PreviewImage')
    const saved = from(graph['322']!, 'model_3d')
    const render = from(graph['324']!, 'images')
    expect(render).toMatchObject({ class_type: 'RenderMesh', inputs: { mode: 'auto', width: 768, height: 768 } })
    expect(render.inputs['camera_info']).toBeUndefined()
    expect(from(render, 'mesh')).toBe(from(saved, 'mesh'))
    const material = from(from(saved, 'mesh'), 'mesh')
    const color = from(material, 'base_color')
    expect(from(material, 'metallic', 1)).toBe(color)
    expect(from(material, 'roughness', 2)).toBe(color)
    expect(from(material, 'normal_map').class_type).toBe('BakeNormalMapFromMesh')
    expect(from(material, 'occlusion').class_type).toBe('BakeAmbientOcclusion')
    expect(find('RemeshMesh').inputs).toMatchObject({ resolution: 512, sign_mode: 'solid', 'sign_mode.fill': 20 })
    expect(find('DecimateMesh').inputs['target_face_count']).toBe(180_000)
    expect(find('Trellis2UpsampleStage').inputs['target_resolution']).toBe(1024)
    expect(find('ImageCropToMask').inputs['pad_factor']).toBeCloseTo(1.1)
    expect(find('LoadImage').inputs['image']).toBe('source.png [temp]')
    expect(find('UNETLoader').inputs['unet_name']).toBe(`${pixal ? 'pixal3d' : 'trellis_2'}_int8_convrot.safetensors`)
    expect(find('MoGeGeometryToFOV')?.inputs['axis']).toBe(pixal ? 'horizontal' : undefined)
    expect(seeds).toEqual({
      [pixal ? 'Pixal3DConditioning' : 'Trellis2Conditioning']: 56,
      Trellis2ShapeStage: 42,
      Trellis2UpsampleStage: 42,
      Trellis2TextureStage: 43,
    })
  })

  it('keeps a random seed unresolved in the plan and changes every stage, UV atlas and normal bake for the submitted recipe', async () => {
    const [setup] = await inspect()
    const r = await request(MESH_MODELS[0])
    r.creation = { studio: { ...spec, texture: 2048, fill: 0.5 } }
    expect(meshProblem(r)).toBeUndefined()
    const result = (seed: number | null) => resultOf(meshGraph(r, seed, 'input.png', setup!.names))
    expect(Object.values(result(null).seeds)).toEqual([null, null, null, null])
    const { seeds, find } = result(0)
    expect(seeds).toEqual({
      Trellis2Conditioning: 0,
      Trellis2ShapeStage: 2 ** 32 - 14,
      Trellis2UpsampleStage: 2 ** 32 - 14,
      Trellis2TextureStage: 2 ** 32 - 13,
    })
    expect(find('ImageCropToMask').inputs['pad_factor']).toBe(2)
    expect(find('UnwrapMesh').inputs['resolution']).toBe(2048)
    expect(find('BakeTextureFromVoxel').inputs['texture_size']).toBe(2048)
    expect(find('BakeNormalMapFromMesh').inputs['resolution']).toBe(2048)
  })

  it('offers both reconstructions with the pinned background remover that reads the size from BiRefNet', async () => {
    delete info['RemoveBackground']!.input!.optional
    const setups = await inspect()
    expect(setups.map((s) => s.problem)).toEqual([undefined, undefined])
  })

  it('keeps TRELLIS.2 runnable without the Pixal3D camera estimator', async () => {
    delete info['MoGeInference']
    const [trellis, pixal] = await inspect()
    expect(trellis!.problem).toBeUndefined()
    expect(pixal!.model.unfit).toContain('MoGeInference')
  })

  it.each([
    ['RenderMesh', { output: ['MASK', 'IMAGE'] }],
    ['Save3DAdvanced', { api_node: true }],
    ['ImageCropToMask', { python_module: 'custom_nodes.crop' }],
  ] as const)('does not offer either model with an incompatible %s', async (node, change) => {
    Object.assign(info[node]!, change)
    for (const setup of await inspect()) expect(setup.model.unfit).toContain(node)
  })

  it('does not run an unsigned remesher in place of the solid reconstruction', async () => {
    info['RemeshMesh']!.input!.required!['sign_mode'] = ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'udf' }] }]
    for (const setup of await inspect()) expect(setup.model.unfit).toContain('RemeshMesh')
  })

  it.each([
    ['cpu', 64e9, 64e9, 'CUDA'],
    ['cuda', 8e9, 32e9, '显存'],
    ['cuda', 16e9, 8e9, '系统内存'],
  ] as const)('checks the primary %s device with %i VRAM and %i RAM, not reserved memory', async (type, vram_total, ram_total, why) => {
    server.stats = { system: { ram_total }, devices: [{ type, vram_total, torch_vram_total: 24e9 }] }
    for (const setup of await inspect()) expect(setup.model.unfit).toContain(why)
  })

  it('resolves a renamed shape VAE by digest without replacing the texture VAE, and rejects conflicting local bytes', async () => {
    const [empty] = await inspectMeshes(comfy, [], signal, meshInfo(false))
    const file = empty!.missing.find((f) => f.name.includes('shape_vae'))!
    const renamed: ModelEntry = {
      id: `sha256:${file.sha256}`,
      sha256: file.sha256,
      path: '/library/volume.safetensors',
      copies: [],
      kind: 'vae',
      format: 'safetensors',
      size: file.size,
      modified: 1,
      downloaded: false,
      source: {},
      card: { name: 'Shape' },
    }
    const loader = info['VAELoader']!.input!.required!
    const surface = 'trellis_2_texture_vae_bf16.safetensors'
    loader['vae_name'] = [['models\\volume.safetensors', surface]]
    const [ready] = await inspect([renamed])
    expect(ready!.problem).toBeUndefined()
    const graph = meshGraph(await request(ready!.model.id), 1, 'input.png', ready!.names)
    const { find, from } = resultOf(graph)
    expect(from(find('VaeDecodeShapeTrellis'), 'vae').inputs['vae_name']).toBe('models\\volume.safetensors')
    expect(from(find('VaeDecodeTextureTrellis'), 'vae').inputs['vae_name']).toBe(surface)
    loader['vae_name'] = [[file.name, surface]]
    const known = { ...renamed, path: `/library/${file.name}` }
    for (const bad of [
      { ...known, sha256: '0'.repeat(64) },
      { ...known, sha256: undefined },
      { ...known, size: known.size - 1 },
    ])
      for (const setup of await inspect([bad])) expect(setup.model.unfit).toContain(file.name)
  })

  it('never picks a path outside the loader or guesses between duplicate weights', async () => {
    const loader = info['LoadMoGeModel']!.input!.required!
    const name = 'moge_2_vitl_normal_fp16.safetensors'
    loader['model_name'] = [[`../${name}`, `C:\\weights\\${name}`, `/absolute/${name}`, `../${name}.ckpt`]]
    const [, missing] = await inspect()
    expect(missing!.missing.map((f) => f.name)).toEqual([name])
    expect(missing!.model.lacking).toEqual([`模型文件 ${name}`])
    loader['model_name'] = [[`one/${name}`, `two/${name}`]]
    expect((await inspect())[1]!.model.unfit).toContain(name)
  })
})

const root = process.env['PICREATION_COMFYUI_ROOT']
const python = process.env['PICREATION_COMFYUI_PYTHON']
it.skipIf(!root || !python)(
  'validates both complete API graphs against native ComfyUI on CPU without loading any model',
  { timeout: 90_000 },
  async ({ signal }) => {
    const processes = localProcesses(() => {})
    const dir = await mkdtemp(join(tmpdir(), 'picreation-mesh-'))
    try {
      const program = processes.supervise({
        name: 'ComfyUI',
        command: resolve(python!),
        cwd: resolve(root!),
        port: true,
        args: [
          '-s',
          'main.py',
          '--port',
          '{port}',
          '--listen',
          '127.0.0.1',
          '--base-directory',
          dir,
          '--cpu',
          '--offline',
          '--disable-auto-launch',
          '--disable-all-custom-nodes',
        ],
        ready: { http: '/system_stats', timeoutMs: 60_000 },
      })
      const { port } = await program.ready()
      const comfy = new Comfy(`http://127.0.0.1:${port}`, () => {}, 'mesh')
      const source = join(dir, 'still.png')
      await writeFile(source, png(64, 64))
      const image = await comfy.upload(source, signal)
      // Force validation to stop at the loaders even if ComfyUI sees extra model paths outside the temporary base.
      const names = new Map<string, string>()
      for (const node of Object.values(meshInfo()))
        for (const input of Object.values(node.input!.required!))
          for (const name of choicesOf(input) ?? []) if (name.endsWith('.safetensors')) names.set(name, `not-installed/${name}`)
      for (const setup of await inspectMeshes(comfy, undefined, signal)) {
        expect(setup.problem).toContain('CUDA')
        const graph = meshGraph(await request(setup.model.id), 56, image, names)
        const response = await fetch(`${comfy.base}/prompt`, {
          method: 'POST',
          body: JSON.stringify({ prompt: graph }),
          headers: { 'content-type': 'application/json' },
          signal,
          redirect: 'error',
        })
        expect(response.status).toBe(400)
        const refused = (await response.json()) as { node_errors: Record<string, { class_type: string; errors: { type: string }[] }> }
        const failures = Object.values(refused.node_errors)
        const loaders = ['UNETLoader', 'CLIPVisionLoader', 'LoadBackgroundRemovalModel', 'VAELoader', 'VAELoader']
        if (setup.model.id === 'studio:pixal3d') loaders.push('LoadMoGeModel')
        expect(failures.map((f) => f.class_type).sort()).toEqual(loaders.sort())
        for (const failure of failures) expect(failure.errors.map((e) => e.type)).toEqual(['value_not_in_list'])
      }
    } finally {
      await processes.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
