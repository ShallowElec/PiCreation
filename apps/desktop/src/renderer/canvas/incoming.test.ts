import { describe, expect, it } from 'vitest'
import { transfer } from './clipboard'
import { incoming, MODEL_TYPE } from './incoming'

const data = (types: Record<string, string>) => (type: string) => types[type] ?? ''
const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' })

describe('what a paste or a drop brings', () => {
  it('takes a model dragged from the 模型库 as the model to draft a picture with', () => {
    const dragged = { ref: { kind: 'model', name: 'SDXL Base' }, model: 'sdxl-base' }
    expect(incoming([], data({ [MODEL_TYPE]: JSON.stringify(dragged), 'text/plain': 'SDXL Base' }))).toEqual({
      kind: 'model',
      model: dragged,
    })
  })

  it('takes pictures copied in PiCreation before the image put beside them for other apps', () => {
    const { html } = transfer({ kind: 'picreation/pictures', nodes: [], edges: [] })
    expect(incoming([png], data({ 'text/html': html }))?.kind).toBe('copied')
  })

  it("takes the image file over the web page's HTML that came with it", () => {
    expect(incoming([png], data({ 'text/html': '<img src="https://example.com/a.png">' }))).toEqual({
      kind: 'pictures',
      sources: [{ file: png }],
    })
  })

  it.each([
    [
      'the images of a copied part of a web page, once each',
      {
        'text/html': `<p>hi</p><img alt="a" src="https://e.com/a.png?x=1&amp;y=2"><IMG SRC='https://e.com/b.jpg'><img src="/rel.png"><img src="https://e.com/b.jpg">`,
      },
      ['https://e.com/a.png?x=1&y=2', 'https://e.com/b.jpg'],
    ],
    ['the address in a dragged uri-list', { 'text/uri-list': '# from a page\r\nhttps://e.com/c.webp' }, ['https://e.com/c.webp']],
    ['an image address pasted as text', { 'text/plain': '  https://e.com/d.png \n' }, ['https://e.com/d.png']],
    ['a data address pasted as text', { 'text/plain': 'data:image/png;base64,iVBORw0KGgo=' }, ['data:image/png;base64,iVBORw0KGgo=']],
  ])('reads %s as pictures to fetch', (_, types, urls) => {
    expect(incoming([], data(types))).toEqual({ kind: 'pictures', sources: urls.map((url) => ({ url })) })
  })

  it.each([
    ['a recipe file', JSON.stringify({ app: 'PiCreation', kind: 'recipes', version: 1, pictures: [] }), 'recipes'],
    ['words', '雨后的竹林，薄雾', 'text'],
    ['JSON of something else', '{"kind": "other"}', 'text'],
  ])('reads %s pasted as text by what it is', (_, text, kind) => {
    expect(incoming([], data({ 'text/plain': text }))?.kind).toBe(kind)
  })

  it('treats a dropped .picreation file as a project import', () => {
    const bundle = new File([new Uint8Array([0x50, 0x4b])], '海边 2026年11月26日.PiCreation')
    expect(incoming([png, bundle], data({}))).toEqual({ kind: 'project', file: bundle })
  })

  it('brings nothing for empty data', () => {
    expect(incoming([], data({ 'text/plain': '  ' }))).toBeNull()
  })
})
