import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { allowsHost, readManifest, readSite, type Manifest } from '@picreation/plugin-api'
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

  // A plugin with no tests of its own, such as a capture-only site, is checked here, as every other one is.
  const siteRules = folders.flatMap((folder) => {
    const sites = new URL(`${folder}/sites/`, pluginsDir)
    return existsSync(sites) ? readdirSync(sites).map((file) => `${folder}/sites/${file}`) : []
  })

  it.each(siteRules)('every built-in site rule is valid: %s', (file) => {
    expect(readSite(JSON.parse(readFileSync(new URL(file, pluginsDir), 'utf8')))).toMatchObject({ ok: true })
  })

  // The registry leaves a site out when its plugin's net capability does not allow the site's hosts.
  it.each(folders)('every site a built-in plugin declares is on hosts its net capability allows: %s', (folder) => {
    const manifest = JSON.parse(readFileSync(new URL(`${folder}/manifest.json`, pluginsDir), 'utf8')) as Manifest
    const hosts = (manifest.contributes?.sites ?? []).flatMap((file) => {
      const read = readSite(JSON.parse(readFileSync(new URL(`${folder}/${file}`, pluginsDir), 'utf8')))
      return read.ok ? read.site.hosts : [`unreadable ${file}`]
    })
    expect(hosts.filter((h) => !allowsHost(manifest.capabilities?.net?.hosts ?? [], `*.${h}`))).toEqual([])
  })

  it('the app’s own manifest is valid for this plugin-api', () => {
    expect(readManifest(APP_MANIFEST)).toEqual({ ok: true, manifest: APP_MANIFEST })
  })
})
