import { describe, expect, it } from 'vitest'
import { newest, readCatalog, urlOf, type Catalog, type CatalogItem } from './catalog.ts'

const file = { path: 'vae/flux2-vae_small.safetensors', size: 10, sha256: 'a'.repeat(64) }
const item: CatalogItem = { id: 'vae', kind: 'vae', name: 'VAE', repo: 'Comfy-Org/MOSS-Image', revision: 'abc', files: [file] }
const catalog = (updated: string, items: unknown[] = [item]) => ({ updated, items }) as Catalog

describe('readCatalog', () => {
  it('keeps the items it can read and leaves out the others', () => {
    const read = readCatalog(
      catalog('2026-11-24T00:00:00Z', [
        item,
        { ...item, id: 'engine', kind: 'engine' },
        { ...item, id: 'escape', files: [{ ...file, path: '../../.bashrc' }] },
        { ...item, id: 'unchecked', files: [{ ...file, sha256: '' }] },
      ]),
    )
    expect(read?.items.map((i) => i.id)).toEqual(['vae'])
  })

  it.each([null, {}, { updated: 'yesterday', items: [] }, { updated: '2026-11-24T00:00:00Z' }])('refuses %j', (json) => {
    expect(readCatalog(json)).toBeNull()
  })
})

describe('newest', () => {
  const bundled = catalog('2026-11-24T00:00:00Z')
  const cached = catalog('2026-11-20T00:00:00Z')
  const fetched = catalog('2026-12-01T00:00:00Z')

  it.each([
    ['a fetched list over the shipped and kept ones', [bundled, cached, fetched], fetched],
    ['the shipped list when it is newer than the kept one', [bundled, cached, null], bundled],
    ['the kept list when nothing else is there', [null, cached, null], cached],
  ])('picks %s', (_, copies, expected) => {
    expect(newest(...copies)).toBe(expected)
  })
})

describe('urlOf', () => {
  it.each([
    ['huggingface', 'https://huggingface.co/Comfy-Org/MOSS-Image/resolve/abc/vae/flux2-vae_small.safetensors'],
    ['hf-mirror', 'https://hf-mirror.com/Comfy-Org/MOSS-Image/resolve/abc/vae/flux2-vae_small.safetensors'],
    ['modelscope', null],
  ] as const)('gives the %s address of a file', (source, url) => {
    expect(urlOf(item, file, source)).toBe(url)
  })

  it('gives the ModelScope address when the item names its ModelScope repo', () => {
    expect(urlOf({ ...item, modelscope: 'Comfy-Org/MOSS-Image' }, file, 'modelscope')).toBe(
      'https://www.modelscope.cn/models/Comfy-Org/MOSS-Image/resolve/master/vae/flux2-vae_small.safetensors',
    )
  })
})
