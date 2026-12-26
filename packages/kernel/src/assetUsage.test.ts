import { expect, it } from 'vitest'
import { referencedAssets, unusedFiles } from './assetUsage'

const used = `${'a'.repeat(64)}.png`
const other = `${'b'.repeat(64)}.mp4`
const files = [used, other].map((name) => ({ name, bytes: 10, modified: 0 }))

it.each([
  [
    'the document',
    { nodes: { n: { id: 'n', type: 'image', position: { x: 0, y: 0 }, params: { results: [{ asset: used }] } } }, edges: {} },
  ],
  ['a share', [{ id: 's', key: 'k', title: '分享', created: 0, views: 0, pictures: [{ name: '灯塔', asset: used, likes: [] }] }]],
  ['a kept run', [{ job: { node: 'n', recipe: {}, inputs: [{ role: 'init', node: 'm', asset: used }] }, results: [], index: 0 }]],
  ['an older result of an edit step', { s: { asset: 'the newest', variants: [{ asset: 'the newest' }, { asset: used }] } }],
  ['the settings an older result was made with', { s: { variants: [{ made: { step: { settings: { mask: used } } } }] } }],
  ['the params of an unknown node type', { nodes: { n: { type: 'acme.board', params: { layers: [{ fill: { image: used } }] } } } }],
  ['unrelated plugin fields called studioData', { asset: `${'c'.repeat(64)}.png`, width: 1, height: 1, studioData: { overlay: used } }],
])('counts an asset referenced anywhere in %s as used', (_, value) => {
  expect(unusedFiles(files, referencedAssets([value]), 0).map((f) => f.name)).toEqual([other])
})

it('does not take an asset id read off an image for a file of that result, unless the result also uses it', () => {
  const studioData = { lines: [{ box: [0, 0, 1, 1], text: other, score: 1 }] }
  const result = { asset: used, width: 1, height: 1, studioData }
  expect(referencedAssets([result])).toEqual(new Set([used]))
  const extras = [{ kind: 'video', asset: other, width: 1, height: 1, poster: used }]
  expect(referencedAssets([{ ...result, extras }])).toEqual(new Set([used, other]))
})
