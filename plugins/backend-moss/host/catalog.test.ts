import { describe, expect, it } from 'vitest'
import { newest, readCatalog, urlsOf, type Catalog, type CatalogItem } from './catalog.ts'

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

  it.each([
    // The shape before a ModelScope copy was pinned, whose files would come from whatever its master holds.
    ['leaves out', 'a repo name alone', 'Comfy-Org/MOSS-Image', 0],
    ['leaves out', 'a repo without a revision', { repo: 'Comfy-Org/MOSS-Image' }, 0],
    ['keeps', 'a repo and its revision', { repo: 'Comfy-Org/MOSS-Image', revision: 'def' }, 1],
  ])('%s an item whose ModelScope copy is %s', (_, __, modelscope, kept) => {
    expect(readCatalog(catalog('2026-11-24T00:00:00Z', [{ ...item, modelscope }]))?.items).toHaveLength(kept)
  })

  it.each([
    ['leaves out', 'a name alone', 'Apache-2.0', 0],
    ['leaves out', 'a name without whether it allows commercial use', { name: 'Apache-2.0' }, 0],
    ['keeps', 'a name and whether it allows commercial use', { name: 'Apache-2.0', commercial: true }, 1],
  ])('%s an item whose licence is %s', (_, __, licence, kept) => {
    expect(readCatalog(catalog('2026-11-24T00:00:00Z', [{ ...item, licence }]))?.items).toHaveLength(kept)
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

describe('urlsOf', () => {
  const spaced = { ...file, path: 'loras/edit lora#1.safetensors' }
  const modelscope = { repo: 'openmoss/MOSS-Image', revision: 'def' }
  it.each<[string, CatalogItem, typeof file, string[]]>([
    ['Hugging Face alone', item, file, ['https://huggingface.co/Comfy-Org/MOSS-Image/resolve/abc/vae/flux2-vae_small.safetensors']],
    [
      'Hugging Face, then the pinned ModelScope copy',
      { ...item, modelscope },
      file,
      [
        'https://huggingface.co/Comfy-Org/MOSS-Image/resolve/abc/vae/flux2-vae_small.safetensors',
        'https://www.modelscope.cn/models/openmoss/MOSS-Image/resolve/def/vae/flux2-vae_small.safetensors',
      ],
    ],
    [
      'each path segment encoded, the slashes kept',
      { ...item, modelscope },
      spaced,
      [
        'https://huggingface.co/Comfy-Org/MOSS-Image/resolve/abc/loras/edit%20lora%231.safetensors',
        'https://www.modelscope.cn/models/openmoss/MOSS-Image/resolve/def/loras/edit%20lora%231.safetensors',
      ],
    ],
  ])('gives %s', (_, of, f, urls) => {
    expect(urlsOf(of, f)).toEqual(urls)
  })
})
