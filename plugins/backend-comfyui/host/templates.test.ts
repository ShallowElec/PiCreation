import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ModelEntry, ModelKind } from '@picreation/plugin-api'
import type { Editor, ObjectInfo } from './editor.ts'
import { downloadOf, filesOf, lacking, listedFiles, relocate, type ModelFile } from './templates.ts'

const fixture = <T>(name: string) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8')) as T
const INFO = fixture<ObjectInfo>('object_info')
const SDXL = 'https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors?download=true'
const HASH = '31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b'
const CHECKPOINT: ModelFile = {
  name: 'sd_xl_base_1.0.safetensors',
  url: SDXL,
  directory: 'checkpoints',
  sha256: HASH,
  loader: 'CheckpointLoaderSimple',
}

/** A workflow of one loader node in `mode` that records `models`. */
const loading = (models: Record<string, unknown>[], mode = 0): Editor => ({
  nodes: [{ id: 1, type: 'UNETLoader', mode, properties: { models } }],
})

const entry = (path: string, kind: ModelKind, sha256?: string): ModelEntry => ({
  id: sha256 ? `sha256:${sha256}` : `path:${path}`,
  ...(sha256 ? { sha256 } : {}),
  path,
  copies: [],
  kind,
  format: 'safetensors',
  size: 1,
  modified: 0,
  downloaded: true,
  source: {},
  card: { name: path },
})

describe('the model files a template names', () => {
  it('are read from the nodes that load them, with their SHA-256', () => {
    expect(filesOf(fixture<Editor>('editor-txt2img'), () => {})).toEqual([CHECKPOINT])
  })

  it.each([
    ['a pickled checkpoint', { name: 'model.ckpt', url: 'https://example.com/model.ckpt', directory: 'checkpoints' }],
    ['a file not served over https', { name: 'model.safetensors', url: 'http://example.com/model.safetensors', directory: 'checkpoints' }],
    ['a name that leaves its folder', { name: '../../x.safetensors', url: 'https://example.com/x.safetensors', directory: 'vae' }],
  ])('leave out %s, saying why', (_, model) => {
    const skipped: string[] = []
    expect(filesOf(loading([model]), (why) => skipped.push(why))).toEqual([])
    expect(skipped).toEqual([`不下载模型文件 ${model.name}：只下载 https 地址上的 safetensors 文件`])
  })

  it('leave out what a bypassed node would load, as it does not run', () => {
    expect(
      filesOf(loading([{ name: 'speed.safetensors', url: 'https://example.com/speed.safetensors', directory: 'loras' }], 4), () => {}),
    ).toEqual([])
  })

  it.each<[string, number, string[]]>([
    ['a subgraph node that runs', 0, ['qwen_3_4b.safetensors', 'ae.safetensors', 'z_image_turbo_bf16.safetensors']],
    ['a muted subgraph node', 2, []],
  ])('are read from the nodes inside %s', (_, mode, names) => {
    const workflow = fixture<Editor>('editor/image_z_image_turbo')
    workflow.nodes.find((n) => n.id === 57)!.mode = mode
    expect(filesOf(workflow, () => {}).map((f) => f.name)).toEqual(names)
  })

  it.each<[string, ModelEntry[], ObjectInfo, ModelFile[], [string, string][]]>([
    // The fixture's server lists the checkpoint as SDXL/sd_xl_base_1.0.safetensors.
    ['ComfyUI lists by the same name in a subfolder', [], INFO, [], []],
    ['the library has by the same name among models', [entry('/library/sdxl/sd_xl_base_1.0.safetensors', 'model')], {}, [], []],
    [
      'the library has by its SHA-256 under another name',
      [entry('/library/base.safetensors', 'model', HASH)],
      {},
      [],
      [[CHECKPOINT.name, 'base.safetensors']],
    ],
    [
      'the library has by the same name only among VAEs, where ComfyUI does not look for it',
      [entry('/library/sd_xl_base_1.0.safetensors', 'vae')],
      {},
      [CHECKPOINT],
      [],
    ],
    [
      'the library has by its SHA-256 only among VAEs, where ComfyUI does not look for it',
      [entry('/library/base.safetensors', 'vae', HASH)],
      {},
      [CHECKPOINT],
      [],
    ],
    ['nobody has', [entry('/library/other.safetensors', 'model')], {}, [CHECKPOINT], []],
  ])('count as there when %s', (_, models, info, missing, renamed) => {
    expect(lacking([CHECKPOINT], models, listedFiles(info))).toEqual({ missing, renamed: new Map(renamed) })
  })

  it('are named as the server lists them when it keeps them in a subfolder or under the library’s name', () => {
    const graph = {
      '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' } },
      '2': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'base.safetensors' } },
    }
    const located = relocate(graph, INFO, new Map([['base.safetensors', 'v1-5-pruned-emaonly.safetensors']]))
    expect(located['1']!.inputs['ckpt_name']).toBe('SDXL/sd_xl_base_1.0.safetensors')
    expect(located['2']!.inputs['ckpt_name']).toBe('v1-5-pruned-emaonly.safetensors')
  })

  it.each<[string, boolean, object]>([
    ['checkpoints', false, { into: 'models', file: 'checkpoints/x.safetensors', model: { kind: 'model' } }],
    ['diffusion_models', true, { into: 'models', file: 'diffusion_models/x.safetensors', model: { kind: 'video' } }],
    ['text_encoders', true, { into: 'models', file: 'text_encoders/x.safetensors', model: { kind: 'text-encoder' } }],
    ['clip_vision', true, { into: 'data', file: 'work/models/clip_vision/x.safetensors' }],
  ])('are downloaded from the %s folder of a template (video: %s) to where ComfyUI looks for them', (directory, video, where) => {
    const file = { name: 'x.safetensors', url: 'https://example.com/x.safetensors', directory, sha256: HASH, loader: 'UNETLoader' }
    expect(downloadOf(file, video)).toEqual({ urls: [file.url], name: 'x.safetensors', sha256: HASH, ...where })
  })
})
