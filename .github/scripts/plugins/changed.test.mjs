import { describe, expect, it } from 'vitest'
import { pluginsToCheck } from './changed.mjs'

const folders = ['backend-moss', 'provider-ark', 'site-civitai']

describe('pluginsToCheck', () => {
  it.each([
    ['a change to one plugin checks that plugin only', ['plugins/provider-ark/provider.json', 'apps/desktop/src/x.ts'], ['provider-ark']],
    ['a change outside plugins checks none', ['packages/kernel/src/kernel.ts', 'plugins/README.md'], []],
    ['a removed plugin is not checked', ['plugins/gone/manifest.json', 'plugins/site-civitai/sites/civitai.json'], ['site-civitai']],
    ['a change to plugin-api checks every plugin', ['packages/plugin-api/src/manifest.ts'], folders],
    ['a change to the checks checks every plugin', ['.github/scripts/plugins/scan.mjs'], folders],
  ])('%s', (_, paths, expected) => {
    expect(pluginsToCheck(paths, folders)).toEqual(expected)
  })

  it('refuses a plugin folder name that commands could misread', () => {
    expect(() => pluginsToCheck(['plugins/$(id)/manifest.json'], folders)).toThrow('lower case')
  })
})
