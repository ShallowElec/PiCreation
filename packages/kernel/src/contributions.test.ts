import type { Contributes, Manifest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'

const manifest = (id: string, contributes: Contributes): Manifest => ({
  schemaVersion: 2,
  id,
  version: '0.1.0',
  name: id,
  engines: { '@picreation/plugin-api': '^0.4.0' },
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

  it('refuses a backend id another enabled plugin declared', () => {
    const index = new Contributions(APP_MANIFEST, () => {})
    const problems = index.rebuild([plugin('acme.fal', fal), plugin('other.fal', fal), plugin('off.fal', fal, false)])
    expect(problems).toEqual([{ plugin: 'other.fal', reason: 'backend fal is already declared by acme.fal' }])
    expect(index.list('backends').map((b) => b.plugin)).toEqual(['acme.fal', 'off.fal'])
  })

  it('puts the app’s own contributions first, so no plugin takes an id the app declares', () => {
    const index = new Contributions(manifest('picreation.app', fal), () => {})
    const problems = index.rebuild([plugin('acme.fal', fal)])
    expect(index.list('backends')).toMatchObject([{ plugin: 'picreation.app', id: 'fal', builtIn: true, enabled: true }])
    expect(problems).toMatchObject([{ plugin: 'acme.fal' }])
  })
})
