import type { Contributes, Manifest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'

const manifest = (id: string, contributes: Contributes): Manifest => ({
  schemaVersion: 2,
  id,
  version: '0.1.0',
  name: id,
  engines: { '@picreation/plugin-api': '^0.7.0' },
  contributes,
})
const plugin = (id: string, contributes: Contributes, enabled = true) => ({ manifest: manifest(id, contributes), builtIn: false, enabled })
const fal = { backends: [{ id: 'fal', name: 'fal.ai' }] }

describe('Contributions', () => {
  it('lists a disabled plugin’s contributions as disabled', () => {
    const index = new Contributions(APP_MANIFEST, () => {})
    index.rebuild([plugin('acme.fal', { ...fal, credentials: { apiKey: { type: 'secret', title: 'API 密钥' } } }, false)])
    expect(index.list('credentials')).toMatchObject([{ plugin: 'acme.fal', id: 'apiKey', enabled: false }])
    expect(index.list('backends', { enabled: true })).toEqual([])
  })

  it.each<['backends' | 'components', Contributes, string]>([
    ['backends', fal, 'backend fal'],
    ['components', { components: [{ id: 'fal', name: 'FAL', purpose: '测试。' }] }, 'component fal'],
  ])('refuses one of %s whose id another enabled plugin declared', (kind, contributes, what) => {
    const index = new Contributions(APP_MANIFEST, () => {})
    const problems = index.rebuild([
      plugin('acme.fal', contributes),
      plugin('other.fal', contributes),
      plugin('off.fal', contributes, false),
    ])
    expect(problems).toEqual([{ plugin: 'other.fal', reason: `${what} is already declared by acme.fal` }])
    expect(index.list(kind).flatMap((e) => (e.builtIn ? [] : [e.plugin]))).toEqual(['acme.fal', 'off.fal'])
  })

  it('credits the sheet publisher even when a member receives no plugin settings', () => {
    const index = new Contributions(APP_MANIFEST, () => {})
    const guide = plugin('acme.guide', {
      modelSheets: [
        {
          id: 'base',
          of: [{ family: 'ink' }],
          facts: [{ topic: 'writing', text: '写明光线方向。', source: 'official', url: 'https://example.com/ink', checked: '2027-01-01' }],
        },
      ],
    })
    guide.manifest.name = '画室手册'
    index.rebuild([guide])
    expect(index.state().entries.filter((entry) => entry.kind === 'modelSheets')).toMatchObject([{ pluginName: '画室手册' }])
  })

  it('puts the app’s own contributions first, so no plugin takes an id the app declares', () => {
    const index = new Contributions(manifest('picreation.app', fal), () => {})
    const problems = index.rebuild([plugin('acme.fal', fal)])
    expect(index.list('backends')).toMatchObject([{ plugin: 'picreation.app', id: 'fal', builtIn: true, enabled: true }])
    expect(problems).toMatchObject([{ plugin: 'acme.fal' }])
  })
})
