import { describe, expect, it } from 'vitest'
import { KINDS, type Kind } from '.'

describe('KINDS', () => {
  it.each<[Kind, unknown, { id: string; data: unknown }[]]>([
    [
      'backends',
      [
        { id: 'fal', name: 'fal.ai' },
        { id: 'fal-queue', name: 'fal.ai 队列' },
      ],
      [
        { id: 'fal', data: { name: 'fal.ai' } },
        { id: 'fal-queue', data: { name: 'fal.ai 队列' } },
      ],
    ],
    [
      'settings',
      { workflows: { type: 'folders', title: '工作流文件夹' } },
      [{ id: 'workflows', data: { type: 'folders', title: '工作流文件夹' } }],
    ],
    [
      'credentials',
      { apiKey: { type: 'secret', title: 'API 密钥' }, region: { type: 'text', title: '区域', optional: true } },
      [
        { id: 'apiKey', data: { type: 'secret', title: 'API 密钥' } },
        { id: 'region', data: { type: 'text', title: '区域', optional: true } },
      ],
    ],
    ['mirrors', ['mirrors/huggingface.json'], [{ id: 'mirrors/huggingface.json', data: { file: 'mirrors/huggingface.json' } }]],
    [
      'editSteps',
      [{ id: 'flip', name: '翻转', hue: 22, version: 1, media: ['image'], settings: {}, defaults: {} }],
      [{ id: 'flip', data: { name: '翻转', hue: 22, version: 1, media: ['image'], needs: [], settings: {}, defaults: {} } }],
    ],
    [
      'modelFamilies',
      [{ id: 'ltx2', name: 'LTX-2', kind: 'video', diffusersClass: 'LTX2', before: 'ltx', signature: ['audio_patchify_proj'] }],
      [{ id: 'ltx2', data: { name: 'LTX-2', kind: 'video', diffusersClass: 'LTX2', before: 'ltx', signature: ['audio_patchify_proj'] } }],
    ],
    [
      'toolFolders',
      [{ id: 'invoke', name: 'Invoke', tool: 'Invoke', folders: [{ path: '~/invokeai/models', holds: ['model', 'lora'] }] }],
      [{ id: 'invoke', data: { name: 'Invoke', tool: 'Invoke', folders: [{ path: '~/invokeai/models', holds: ['model', 'lora'] }] } }],
    ],
    ['agentProviders', ['providers/anthropic.json'], [{ id: 'providers/anthropic.json', data: { file: 'providers/anthropic.json' } }]],
    ['nodeTypes', [{ id: 'sticky-note', name: '便签', version: 2 }], [{ id: 'sticky-note', data: { name: '便签', version: 2 } }]],
  ])('%s entries are keyed by what each declares', (kind, value, expected) => {
    const def = KINDS[kind]
    // Each kind's entries take its own schema's value; the table mixes kinds, so parse and flatten per kind.
    const entries = (def.entries as (v: unknown) => { id: string; data: unknown }[])(def.schema.parse(value))
    expect(entries).toEqual(expected)
  })
})
