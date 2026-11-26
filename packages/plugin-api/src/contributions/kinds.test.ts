import { describe, expect, it } from 'vitest'
import { contributesSchema, KINDS, type Kind } from '.'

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
    [
      'commands',
      [{ id: 'addNote', title: '添加便签', effect: 'edit', when: 'canvas' }],
      [{ id: 'addNote', data: { title: '添加便签', effect: 'edit', when: 'canvas' } }],
    ],
    [
      'menus',
      [
        { menu: 'star.row', command: 'addNote', order: 2 },
        { menu: 'node.bar', command: 'addNote', when: '!library' },
      ],
      [
        { id: '0', data: { menu: 'star.row', command: 'addNote', order: 2 } },
        { id: '1', data: { menu: 'node.bar', command: 'addNote', when: '!library' } },
      ],
    ],
    [
      'keybindings',
      [{ command: 'addNote', keys: ['Mod+Shift+K'], when: 'canvas' }],
      [{ id: '0', data: { command: 'addNote', keys: ['Mod+Shift+K'], when: 'canvas' } }],
    ],
    ['depthCards', [{ id: 'notes', title: '便签', order: 4 }], [{ id: 'notes', data: { title: '便签', order: 4 } }]],
    [
      'recipeFields',
      [{ id: 'style', title: '风格', field: { type: 'text', title: '风格' } }],
      [{ id: 'style', data: { title: '风格', field: { type: 'text', title: '风格' } } }],
    ],
    ['detailSections', [{ id: 'flow', title: '流程', when: 'edit' }], [{ id: 'flow', data: { title: '流程', when: 'edit' } }]],
    [
      'settingsSections',
      [{ id: 'notes', name: '便签', group: '扩展', intro: '便签的默认样式。', fields: ['folder'] }],
      [{ id: 'notes', data: { name: '便签', group: '扩展', intro: '便签的默认样式。', fields: ['folder'] } }],
    ],
  ])('%s entries are keyed by what each declares', (kind, value, expected) => {
    const def = KINDS[kind]
    // Each kind's entries take its own schema's value; the table mixes kinds, so parse and flatten per kind.
    const entries = (def.entries as (v: unknown) => { id: string; data: unknown }[])(def.schema.parse(value))
    expect(entries).toEqual(expected)
  })

  it.each<[string, unknown, string]>([
    ['a keybinding', { keybindings: [{ command: 'gone', keys: ['K'] }] }, 'keybindings.0.command'],
    [
      'a menu entry',
      { commands: [{ id: 'here', title: '在', effect: 'read' }], menus: [{ menu: 'star.row', command: 'gone' }] },
      'menus.0.command',
    ],
    [
      'a settings section',
      { settingsSections: [{ id: 's', name: '分区', group: '扩展', intro: '说明。', fields: ['gone'] }] },
      'settingsSections.0.fields.0',
    ],
  ])('%s naming something the plugin does not declare is a problem at that field', (_, contributes, path) => {
    const issues = contributesSchema.safeParse(contributes).error?.issues ?? []
    expect(issues.map((i) => i.path.join('.'))).toEqual([path])
  })

  it('a malformed when is a problem at that field', () => {
    const issues =
      contributesSchema.safeParse({ commands: [{ id: 'x', title: '某', effect: 'read', when: 'canvas &&' }] }).error?.issues ?? []
    expect(issues.map((i) => i.path.join('.'))).toEqual(['commands.0.when'])
  })
})
