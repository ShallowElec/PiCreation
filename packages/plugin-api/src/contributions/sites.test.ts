import { describe, expect, it } from 'vitest'
import { readSite } from './sites'

const page = (changes: object = {}) => ({
  id: 'model',
  match: { hostname: 'hub.example', pathname: '/m/:id' },
  requests: { model: { url: 'https://hub.example/api/{{params.id}}' } },
  offer: {
    card: { name: '{{model.name}}' },
    files: { each: 'model.files[]', as: 'f', name: '{{f.name}}', path: '{{f.name}}', url: '{{f.url}}' },
  },
  ...changes,
})
const site = (changes: object = {}) => ({
  schemaVersion: 1,
  id: 'hub',
  name: 'Hub',
  home: 'https://hub.example/',
  hosts: ['hub.example'],
  pages: [page()],
  ...changes,
})
const chain = (length: number) =>
  Object.fromEntries(Array.from({ length }, (_, i) => [`r${i}`, { url: 'https://hub.example/x', ...(i ? { after: [`r${i - 1}`] } : {}) }]))

describe('readSite', () => {
  it('accepts a rule whose requests take four rounds', () => {
    expect(readSite(site({ pages: [page({ requests: chain(4) })] })).ok).toBe(true)
  })

  it('accepts a page with neither an offer nor capture on a site whose hook makes its offers', () => {
    expect(readSite(site({ hook: true, pages: [page({ offer: undefined })] })).ok).toBe(true)
  })

  it.each(['icons/hub.svg', 'hub.png'])('accepts the icon file %s', (icon) => {
    expect(readSite(site({ icon })).ok).toBe(true)
  })

  it.each([
    [
      'an after that names an unknown request',
      site({ pages: [page({ requests: { model: { url: 'https://hub.example/x', after: ['list'] } } })] }),
      'request model comes after list, which is not a request of this page',
    ],
    [
      'requests that wait for each other',
      site({
        pages: [
          page({
            requests: { a: { url: 'https://hub.example/a', after: ['b'] }, b: { url: 'https://hub.example/b', after: ['a'] } },
          }),
        ],
      }),
      'take more than 4 rounds, or wait for each other',
    ],
    ['five rounds of requests', site({ pages: [page({ requests: chain(5) })] }), 'take more than 4 rounds'],
    [
      'a table it does not have',
      site({ pages: [page({ offer: { ...page().offer, architecture: '{{model.base|table:bases}}' } })] }),
      'uses table bases, which tables does not have',
    ],
    [
      'a template with a filter it does not know',
      site({ pages: [page({ offer: { ...page().offer, architecture: '{{model.base|upper}}' } })] }),
      '{{model.base|upper}} uses filter upper, which templates do not have',
    ],
    [
      'a template it cannot read',
      site({ pages: [page({ requests: { model: { url: 'https://hub.example/api/{{params.id|Uri}}' } } })] }),
      'has a {{ that is not a {{name}} with known filters',
    ],
    [
      'a request named like a variable every template sees',
      site({ pages: [page({ requests: { url: { url: 'https://hub.example/x' } } })] }),
      'url is a reserved name',
    ],
    [
      'a binding named like a request',
      site({ pages: [page({ let: { model: { from: 'model.versions[]' } } })] }),
      'model is a reserved name or names a request and a binding both',
    ],
    [
      'a pattern URLPattern cannot read',
      site({ pages: [page({ match: { hostname: 'hub.example', pathname: '/m/(' } })] }),
      'match is not a URL pattern',
    ],
    ['two pages with one id', site({ pages: [page(), page()] }), 'each page has an id of its own'],
    ['a page with neither an offer nor capture', site({ pages: [page({ offer: undefined })] }), 'a page has an offer, or capture'],
    [
      'a capture page with requests',
      site({ downloads: ['/dl/*'], pages: [page({ offer: undefined, capture: true })] }),
      'a page has an offer, or capture',
    ],
    [
      'a capture page on a site without downloads',
      site({ pages: [{ id: 'model', match: page().match, capture: true }] }),
      'a site with a capture page names its downloads',
    ],
    [
      'a lookup request named like a variable its templates see',
      site({ identify: { requests: { sha256: { url: 'https://hub.example/x' } }, page: 'https://hub.example/m/1' } }),
      'sha256 is a reserved name',
    ],
    [
      'a lookup template with a filter it does not know',
      site({ updates: { requests: { m: { url: 'https://hub.example/{{ref.id|upper}}' } }, page: '{{m.page}}', version: '{{m.v}}' } }),
      '{{ref.id|upper}} uses filter upper, which templates do not have',
    ],
    [
      'an updates lookup without a version',
      site({ updates: { requests: { m: { url: 'https://hub.example/x' } }, page: '{{m.page}}' } }),
      'updates › version',
    ],
    ['an icon outside the plugin', site({ icon: '../other/hub.svg' }), 'inside the plugin folder'],
    ['an icon that is no SVG or PNG', site({ icon: 'icons/hub.ico' }), 'a .svg or .png file'],
  ])('refuses %s, naming the problem', (_, json, message) => {
    const read = readSite(json)
    expect(read.ok).toBe(false)
    expect(read.ok ? '' : read.reason).toContain(message)
  })
})
