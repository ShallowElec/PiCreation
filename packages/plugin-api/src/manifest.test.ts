import { describe, expect, it } from 'vitest'
import { API_VERSION, readManifest, satisfiesCaret } from './manifest'

describe('satisfiesCaret', () => {
  it.each([
    ['^1.2.3', '1.2.3', true],
    ['^1.2.3', '1.9.0', true],
    ['^1.2.3', '1.2.2', false],
    ['^1.2.3', '2.0.0', false],
    ['^0.1.0', '0.1.5', true],
    ['^0.1.0', '0.2.0', false],
    ['^0.1.0', '1.1.0', false],
    ['^0.0.3', '0.0.3', true],
    ['^0.0.3', '0.0.4', false],
    ['1.2.3', '1.2.3', false],
  ])('%s against %s is %s', (range, version, expected) => {
    expect(satisfiesCaret(range, version)).toBe(expected)
  })
})

const valid = {
  schemaVersion: 2,
  id: 'picreation.nodes',
  version: '0.1.0',
  name: 'Nodes',
  license: 'Apache-2.0',
  engines: { '@picreation/plugin-api': `^${API_VERSION}` },
  host: 'host/index.ts',
  contributes: {
    backends: [{ id: 'moss', name: 'MOSS 本地引擎' }],
    settings: {
      modelRoots: { type: 'folders', title: '模型文件夹' },
      source: { type: 'choice', title: '下载源', options: [{ value: 'auto', title: '自动' }] },
    },
    credentials: {
      apiKey: { type: 'secret', title: 'API 密钥' },
      region: { type: 'text', title: '区域', optional: true },
    },
  },
}
const contributing = (contributes: object) => ({ ...valid, contributes: { ...valid.contributes, ...contributes } })

describe('readManifest', () => {
  it('accepts a complete manifest', () => {
    expect(readManifest(valid)).toEqual({ ok: true, manifest: valid })
  })

  it('a plugin asking for ^0.7.0 still loads', () => {
    const asking = { ...valid, engines: { '@picreation/plugin-api': '^0.7.0' } }
    expect(readManifest(asking)).toEqual({ ok: true, manifest: asking })
  })

  it.each([
    ['a link outside HTTPS', { url: 'file:///tmp/test' }],
    ['a negative time', { seconds: -1 }],
    ['an invented measurement scope', { phase: 'fast' }],
  ])('refuses a performance source with %s', (_, change) => {
    const test = { url: 'https://example.org/run', source: 'upstream', output: 'image', phase: 'total', seconds: 3 }
    const variant = { revision: 'moss-sft', name: 'SFT', precision: 'INT8', format: 'safetensors', offer: 'sft' }
    const backends = (record: object) => [{ id: 'moss', name: 'MOSS', variants: [{ ...variant, benchmarks: [record] }] }]
    expect(readManifest(contributing({ backends: backends(test) })).ok).toBe(true)
    expect(readManifest(contributing({ backends: backends({ ...test, ...change }) })).ok).toBe(false)
  })

  it('loads a manifest that still declares capabilities, which it leaves out', () => {
    const old = { ...valid, capabilities: { net: { hosts: ['api.example.com'], reason: '调用平台的接口' }, camera: {} } }
    expect(readManifest(old)).toEqual({ ok: true, manifest: valid })
  })

  it.each(['MIT', 'GPL-2.0+', 'Apache-2.0 WITH LLVM-exception', '(MIT OR Apache-2.0) AND LicenseRef-Own'])(
    'accepts the SPDX licence expression %s',
    (license) => {
      expect(readManifest({ ...valid, license })).toMatchObject({ ok: true })
    },
  )

  const section = (icon: string) => ({ settingsSections: [{ id: 's', name: '分区', group: '扩展', intro: '说明。', icon }] })
  const step = (says: object) => ({
    editSteps: [{ id: 's', name: '抠图', hue: 0, version: 1, media: ['image'], needs: [], settings: {}, defaults: {}, ...says }],
  })

  it.each([
    ['a description', { ...valid, description: '把图片发到云端平台生成。' }],
    ['an author', { ...valid, author: 'PiCreation' }],
    ['a homepage', { ...valid, homepage: 'https://example.com/nodes' }],
    ['a repository', { ...valid, repository: 'https://github.com/example/nodes' }],
    [
      'a credential’s key page',
      contributing({ credentials: { apiKey: { type: 'secret', title: 'API 密钥', getKeyUrl: 'https://example.com/keys' } } }),
    ],
    [
      'a credential’s steps to get its key',
      contributing({
        credentials: {
          apiKey: {
            type: 'secret',
            title: 'API 密钥',
            steps: [{ text: '注册账号', url: 'https://example.com/signup' }, { text: '创建密钥' }],
          },
        },
      }),
    ],
    ['a section icon the app has', contributing(section('globe'))],
    ['a section icon file of the plugin', contributing(section('icons/section.svg'))],
    ['a step’s place in the rail', contributing(step({ icon: 'cutout', group: 'separate', order: 1, verb: '抠图' }))],
    ['a step icon file of the plugin', contributing(step({ icon: 'icons/step.png' }))],
    ['a step offered no more', contributing(step({ retired: true }))],
  ])('accepts %s', (_, manifest) => {
    expect(readManifest(manifest)).toEqual({ ok: true, manifest })
  })

  it.each([
    ['an id without a publisher', { ...valid, id: 'nodes' }, 'publisher.name'],
    ['a host entry outside the plugin', { ...valid, host: '../other/index.ts' }, 'inside the plugin folder'],
    ['an absolute host entry', { ...valid, host: '/etc/index.ts' }, 'inside the plugin folder'],
    ['a host entry rooted with a backslash', { ...valid, host: '\\evil\\index.ts' }, 'inside the plugin folder'],
    ['a host entry on a network share', { ...valid, host: '\\\\server\\share\\index.ts' }, 'inside the plugin folder'],
    ['a host entry on a drive', { ...valid, host: 'C:index.ts' }, 'inside the plugin folder'],
    ['a page module outside the plugin', { ...valid, ui: '../other/ui/index.js' }, 'inside the plugin folder'],
    ['a field the format does not know', { ...valid, extra: true }, 'extra'],
    ['a setting of a kind the app cannot show', contributing({ settings: { x: { type: 'colour', title: 'x' } } }), 'settings'],
    ['a credential of a kind the app cannot keep', contributing({ credentials: { key: { type: 'file', title: 'x' } } }), 'credentials'],
    ['a choice without options', contributing({ settings: { x: { type: 'choice', title: 'x', options: [] } } }), 'options'],
    [
      'two backends with one id',
      contributing({ backends: [valid.contributes.backends[0], valid.contributes.backends[0]] }),
      'id of its own',
    ],
    ['an unknown contribution kind', contributing({ teleporters: [] }), 'teleporters'],
    ['a mirrors file outside the plugin', contributing({ mirrors: ['../other/mirrors.json'] }), 'inside the plugin folder'],
    [
      'a tool folder that is not absolute once filled in',
      contributing({
        toolFolders: [{ id: 'comfyui', name: 'ComfyUI', tool: 'ComfyUI', folders: [{ path: 'ComfyUI/models', holds: ['model'] }] }],
      }),
      'starts at ~',
    ],
    [
      'a v1 manifest',
      {
        schemaVersion: 1,
        id: valid.id,
        version: valid.version,
        name: valid.name,
        engines: valid.engines,
        backends: valid.contributes.backends,
      },
      'schemaVersion',
    ],
    ['a homepage that is not https', { ...valid, homepage: 'http://example.com' }, 'homepage'],
    ['a repository that is no address', { ...valid, repository: 'github.com/example/nodes' }, 'repository'],
    [
      'a key page that opens a script',
      contributing({ credentials: { apiKey: { type: 'secret', title: 'API 密钥', getKeyUrl: 'javascript:alert(1)' } } }),
      'getKeyUrl',
    ],
    [
      'a step to get a key that opens a script',
      contributing({
        credentials: { apiKey: { type: 'secret', title: 'API 密钥', steps: [{ text: '创建密钥', url: 'javascript:alert(1)' }] } },
      }),
      'steps',
    ],
    ['a section icon the app does not have', contributing(section('rocket')), 'an icon is one of'],
    ['a step icon the app does not have', contributing(step({ icon: 'globe' })), 'an icon is one of'],
    ['a step in a group the rail does not have', contributing(step({ group: 'misc' })), 'group'],
    ['a section icon file outside the plugin', contributing(section('../other/icon.svg')), 'an icon is one of'],
    ['a section icon file that is no picture', contributing(section('icons/section.js')), 'an icon is one of'],
    ['a licence that is not an SPDX expression', { ...valid, license: 'Apache 2' }, 'SPDX'],
    ['a licence with an operator in lower case', { ...valid, license: 'MIT or Apache-2.0' }, 'SPDX'],
    ['a plugin-api range this app does not satisfy', { ...valid, engines: { '@picreation/plugin-api': '^9.0.0' } }, '^9.0.0'],
  ])('rejects %s and says why', (_, manifest, reason) => {
    const result = readManifest(manifest)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.reason).toContain(reason)
  })
})
