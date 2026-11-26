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
  capabilities: { net: { hosts: ['api.example.com', '*.example.net', 'loopback'], reason: '调用平台的接口' } },
}
const contributing = (contributes: object) => ({ ...valid, contributes: { ...valid.contributes, ...contributes } })

describe('readManifest', () => {
  it('accepts a complete manifest', () => {
    expect(readManifest(valid)).toEqual({ ok: true, manifest: valid })
  })

  it.each(['MIT', 'GPL-2.0+', 'Apache-2.0 WITH LLVM-exception', '(MIT OR Apache-2.0) AND LicenseRef-Own'])(
    'accepts the SPDX licence expression %s',
    (license) => {
      expect(readManifest({ ...valid, license })).toMatchObject({ ok: true })
    },
  )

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
    ['a net host with a scheme', { ...valid, capabilities: { net: { hosts: ['https://example.com'], reason: '下载' } } }, 'host name'],
    ['a net host in upper case', { ...valid, capabilities: { net: { hosts: ['Example.com'], reason: '下载' } } }, 'host name'],
    ['a capability the format does not know', { ...valid, capabilities: { camera: { reason: '拍照' } } }, 'camera'],
    ['an environment variable name with a space', { ...valid, capabilities: { env: { names: ['A B'], reason: '读取' } } }, 'environment'],
    ['a licence that is not an SPDX expression', { ...valid, license: 'Apache 2' }, 'SPDX'],
    ['a licence with an operator in lower case', { ...valid, license: 'MIT or Apache-2.0' }, 'SPDX'],
    ['a plugin-api range this app does not satisfy', { ...valid, engines: { '@picreation/plugin-api': '^9.0.0' } }, '^9.0.0'],
  ])('rejects %s and says why', (_, manifest, reason) => {
    const result = readManifest(manifest)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.reason).toContain(reason)
  })
})

describe('capability reasons', () => {
  const entries = {
    net: { hosts: ['api.example.com'] },
    process: {},
    fs: { read: ['models'] },
    project: { access: 'read' },
    spend: {},
    env: { names: ['MOSS_SERVER'] },
    ui: {},
  }

  it.each(Object.entries(entries))('a %s capability without a reason makes the manifest invalid, saying so', (key, entry) => {
    const result = readManifest({ ...valid, capabilities: { [key]: entry } })
    expect(result.ok ? '' : result.reason).toContain('every capability needs a reason')
    expect(result.ok ? '' : result.reason).toContain(`capabilities.${key}.reason`)
  })

  it.each(['', '   ', 'download models'])('a reason the user cannot read in Chinese makes the manifest invalid: %j', (reason) => {
    const result = readManifest({ ...valid, capabilities: { spend: { reason } } })
    expect(result.ok ? '' : result.reason).toContain('in Chinese')
  })
})
