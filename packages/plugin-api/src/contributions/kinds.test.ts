import { describe, expect, it } from 'vitest'
import { contributesSchema, KINDS, type Kind } from '.'
import pluginApiIndex from '../index.ts?raw'
import kindsIndex from './index.ts?raw'

const fact = { topic: 'writing', text: '用短句写动作。', source: 'official', url: 'https://example.org/guide', checked: '2026-11-02' }

const entryRows: [Kind, unknown, { id: string; data: unknown }[]][] = [
  ['agentProviders', ['providers/anthropic.json'], [{ id: 'providers/anthropic.json', data: { file: 'providers/anthropic.json' } }]],
  [
    'agentTools',
    [{ name: 'name_all', title: '命名', description: 'Names pictures.', effect: 'edit', input: { type: 'object' } }],
    [{ id: 'name_all', data: { title: '命名', description: 'Names pictures.', effect: 'edit', input: { type: 'object' } } }],
  ],
  [
    'backends',
    [
      { id: 'fal', name: 'fal.ai' },
      { id: 'comfyui', name: 'ComfyUI', components: ['uv', 'ffmpeg'] },
    ],
    [
      { id: 'fal', data: { name: 'fal.ai' } },
      { id: 'comfyui', data: { name: 'ComfyUI', components: ['uv', 'ffmpeg'] } },
    ],
  ],
  [
    'commands',
    [{ id: 'addNote', title: '添加便签', effect: 'edit', when: 'canvas' }],
    [{ id: 'addNote', data: { title: '添加便签', effect: 'edit', when: 'canvas' } }],
  ],
  [
    'components',
    [{ id: 'ffmpeg', name: 'FFmpeg', purpose: '转换视频格式。' }],
    [{ id: 'ffmpeg', data: { name: 'FFmpeg', purpose: '转换视频格式。' } }],
  ],
  [
    'credentials',
    { apiKey: { type: 'secret', title: 'API 密钥' }, region: { type: 'text', title: '区域', optional: true } },
    [
      { id: 'apiKey', data: { type: 'secret', title: 'API 密钥' } },
      { id: 'region', data: { type: 'text', title: '区域', optional: true } },
    ],
  ],
  ['depthCards', [{ id: 'notes', title: '便签', order: 4 }], [{ id: 'notes', data: { title: '便签', order: 4 } }]],
  ['detailSections', [{ id: 'flow', title: '流程', when: 'edit' }], [{ id: 'flow', data: { title: '流程', when: 'edit' } }]],
  [
    'editSteps',
    [{ id: 'flip', name: '翻转', hue: 22, version: 1, media: ['image'], settings: {}, defaults: {} }],
    [{ id: 'flip', data: { name: '翻转', hue: 22, version: 1, media: ['image'], needs: [], settings: {}, defaults: {} } }],
  ],
  [
    'exporters',
    [{ id: 'png-text', name: 'PNG 文本', mime: ['image/png'] }],
    [{ id: 'png-text', data: { name: 'PNG 文本', mime: ['image/png'] } }],
  ],
  [
    'importers',
    [{ id: 'a1111', name: 'A1111 参数', mime: ['image/png'], order: 1 }],
    [{ id: 'a1111', data: { name: 'A1111 参数', mime: ['image/png'], order: 1 } }],
  ],
  [
    'keybindings',
    [{ command: 'addNote', keys: ['Mod+Shift+K'], when: 'canvas' }],
    [{ id: '0', data: { command: 'addNote', keys: ['Mod+Shift+K'], when: 'canvas' } }],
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
  ['mirrors', ['mirrors/huggingface.json'], [{ id: 'mirrors/huggingface.json', data: { file: 'mirrors/huggingface.json' } }]],
  [
    'modelFamilies',
    [{ id: 'ltx2', name: 'LTX-2', kind: 'video', diffusersClass: 'LTX2', before: 'ltx', signature: ['audio_patchify_proj'] }],
    [{ id: 'ltx2', data: { name: 'LTX-2', kind: 'video', diffusersClass: 'LTX2', before: 'ltx', signature: ['audio_patchify_proj'] } }],
  ],
  [
    'modelSheets',
    [{ id: 'guide', of: [{ family: 'ltx2' }], facts: [fact] }],
    [{ id: 'guide', data: { of: [{ family: 'ltx2' }], facts: [fact] } }],
  ],
  ['nodeTypes', [{ id: 'sticky-note', name: '便签', version: 2 }], [{ id: 'sticky-note', data: { name: '便签', version: 2 } }]],
  [
    'recipeFields',
    [{ id: 'style', title: '风格', field: { type: 'text', title: '风格' } }],
    [{ id: 'style', data: { title: '风格', field: { type: 'text', title: '风格' } } }],
  ],
  [
    'settings',
    { workflows: { type: 'folders', title: '工作流文件夹' } },
    [{ id: 'workflows', data: { type: 'folders', title: '工作流文件夹' } }],
  ],
  [
    'settingsSections',
    [{ id: 'notes', name: '便签', group: '扩展', intro: '便签的默认样式。', fields: ['folder'] }],
    [{ id: 'notes', data: { name: '便签', group: '扩展', intro: '便签的默认样式。', fields: ['folder'] } }],
  ],
  [
    'starterPlans',
    [
      {
        id: 'sd15',
        name: 'SD 1.5',
        family: 'sd1',
        backend: 'local',
        env: 'torch',
        page: 'https://example.com/sd15',
        vramGb: 6,
        licence: { id: 'LicenseRef-openrail', name: 'openrail', commercial: true },
      },
    ],
    [
      {
        id: 'sd15',
        data: {
          name: 'SD 1.5',
          family: 'sd1',
          backend: 'local',
          env: 'torch',
          page: 'https://example.com/sd15',
          vramGb: 6,
          licence: { id: 'LicenseRef-openrail', name: 'openrail', commercial: true },
        },
      },
    ],
  ],
  [
    'toolFolders',
    [{ id: 'invoke', name: 'Invoke', tool: 'Invoke', folders: [{ path: '~/invokeai/models', holds: ['model', 'lora'] }] }],
    [{ id: 'invoke', data: { name: 'Invoke', tool: 'Invoke', folders: [{ path: '~/invokeai/models', holds: ['model', 'lora'] }] } }],
  ],
]

const captured = (source: string, line: RegExp) => [...source.matchAll(line)].map((m) => m[1] ?? '')

describe('KINDS', () => {
  it.each(entryRows)('%s entries are keyed by what each declares', (kind, value, expected) => {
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
    [
      'a starter plan',
      {
        backends: [{ id: 'local', name: '本机' }],
        starterPlans: [
          {
            id: 'sd15',
            name: 'SD 1.5',
            backend: 'local',
            env: 'torch',
            page: 'https://example.com/sd15',
            vramGb: 6,
            licence: { id: 'LicenseRef-openrail', name: 'openrail', commercial: true },
          },
        ],
      },
      'starterPlans.0.env',
    ],
  ])('%s naming something the plugin does not declare is a problem at that field', (_, contributes, path) => {
    const issues = contributesSchema.safeParse(contributes).error?.issues ?? []
    expect(issues.map((i) => i.path.join('.'))).toEqual([path])
  })

  it.each<[string, unknown, string | null]>([
    ['text', { type: 'text', title: '风格' }, null],
    ['number', { type: 'number', title: '强度', min: 0 }, null],
    ['boolean', { type: 'boolean', title: '高清' }, null],
    ['choice', { type: 'choice', title: '画风', options: [{ value: 'ink', title: '水墨' }] }, null],
    ['secret', { type: 'secret', title: '令牌' }, '「令牌」的类型 secret 不能作为参数字段，只能是 text、number、boolean、choice'],
    ['file', { type: 'file', title: '蒙版' }, '「蒙版」的类型 file 不能作为参数字段，只能是 text、number、boolean、choice'],
    ['folders', { type: 'folders', title: '目录' }, '「目录」的类型 folders 不能作为参数字段，只能是 text、number、boolean、choice'],
  ])('a recipe field of type %s is taken or refused, naming the field and the types a recipe holds', (_, field, message) => {
    const issues = contributesSchema.safeParse({ recipeFields: [{ id: 'f', title: '字段', field }] }).error?.issues ?? []
    expect(issues.map((i) => i.message)).toEqual(message === null ? [] : [message])
  })

  it('a malformed when is a problem at that field', () => {
    const issues =
      contributesSchema.safeParse({ commands: [{ id: 'x', title: '某', effect: 'read', when: 'canvas &&' }] }).error?.issues ?? []
    expect(issues.map((i) => i.path.join('.'))).toEqual(['commands.0.when'])
  })

  // Every new kind adds a line to each of these lists; kept sorted, two PRs that add kinds touch different lines and merge.
  it.each<[string, string[]]>([
    ['the kinds in KINDS', Object.keys(KINDS)],
    ['the kind imports of contributions/index.ts', captured(kindsIndex, /^import \{ \w+ \} from '\.\/(\w+)'$/gm)],
    ['the re-exports of plugin-api/src/index.ts', captured(pluginApiIndex, /^export (?:type )?\{[^}]*\} from '([^']+)'$/gm)],
    ['the rows of the entries table', entryRows.map(([kind]) => kind)],
  ])('%s stay in alphabetical order', (_, list) => {
    expect(list.length).toBeGreaterThan(1)
    expect(list).toEqual([...list].sort())
  })
})
