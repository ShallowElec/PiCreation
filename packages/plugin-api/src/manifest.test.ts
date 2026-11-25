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

  it.each([
    ['an id without a publisher', { ...valid, id: 'nodes' }, 'publisher.name'],
    ['a host entry outside the plugin', { ...valid, host: '../other/index.ts' }, 'inside the plugin folder'],
    ['an absolute host entry', { ...valid, host: '/etc/index.ts' }, 'inside the plugin folder'],
    ['a host entry rooted with a backslash', { ...valid, host: '\\evil\\index.ts' }, 'inside the plugin folder'],
    ['a host entry on a network share', { ...valid, host: '\\\\server\\share\\index.ts' }, 'inside the plugin folder'],
    ['a host entry on a drive', { ...valid, host: 'C:index.ts' }, 'inside the plugin folder'],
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
    ['a plugin-api range this app does not satisfy', { ...valid, engines: { '@picreation/plugin-api': '^9.0.0' } }, '^9.0.0'],
  ])('rejects %s and says why', (_, manifest, reason) => {
    const result = readManifest(manifest)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.reason).toContain(reason)
  })
})
