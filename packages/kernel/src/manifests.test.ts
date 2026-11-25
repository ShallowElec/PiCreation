import { readdirSync, readFileSync } from 'node:fs'
import { readManifest } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { APP_MANIFEST } from './appManifest'

// plugin-api has no Node to read files with, so the contract over the built-in plugins is checked here.
const pluginsDir = new URL('../../../plugins/', import.meta.url)
const folders = readdirSync(pluginsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

describe('built-in plugin manifests', () => {
  it.each(folders)('every built-in plugin manifest is valid for this plugin-api: %s', (folder) => {
    const json: unknown = JSON.parse(readFileSync(new URL(`${folder}/manifest.json`, pluginsDir), 'utf8'))
    expect(readManifest(json)).toMatchObject({ ok: true })
  })

  it('the app’s own manifest is valid for this plugin-api', () => {
    expect(readManifest(APP_MANIFEST)).toEqual({ ok: true, manifest: APP_MANIFEST })
  })
})
