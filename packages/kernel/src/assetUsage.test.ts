import { expect, it } from 'vitest'
import { referencedAssets, unusedFiles } from './assetUsage'
import { studioDefault } from './shared/studio'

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

it('counts frozen media and their posters but not the text of a standalone studio operation', () => {
  const media = [{ kind: 'video', asset: other, poster: used, width: 64, height: 64, duration: 1, fps: 23.976 }]
  const spec = { kind: 'align', transcript: `${'e'.repeat(64)}.wav`, language: 'zh' }
  expect(referencedAssets([{ spec, media }])).toEqual(new Set([used, other]))
})

it('does not carry files named by a voice prompt, transcript or word even when the recipe belongs to a queued or earlier run', () => {
  const source = { kind: 'audio', asset: `${'e'.repeat(64)}.wav`, width: 1, height: 1 }
  const voice = { spec: { kind: 'voice', description: other, language: 'zh' }, media: [] }
  const align = { spec: { kind: 'align', transcript: other, language: 'zh' }, media: [source] }
  const job = { recipe: { prompt: other, creation: { studio: voice } } }
  const made = { recipe: { creation: { studio: align } } }
  const result = { ...source, asset: used, made, studioData: { words: [{ start: 0, end: 1, text: other }] } }
  expect(referencedAssets([{ job, results: [result] }])).toEqual(new Set([used, source.asset]))
})

it('protects models in live, historical and queued scenes, never a GLB named in plain text', () => {
  const mesh = (c: string) => `${c.repeat(64)}.glb`
  const preview = { kind: 'image' as const, asset: used, width: 768, height: 768 }
  const source = (c: string) => ({ creation: { studio: studioDefault('scene3d', { ...preview, mesh: mesh(c) }) } })
  const made = { recipe: source('b') }
  const card = { name: mesh('e'), recipe: source('a'), results: [{ ...preview, mesh: mesh('c'), made }] }
  const queued = { job: { recipe: source('d') } }
  const assets = referencedAssets([card, queued, { prompt: mesh('f') }])
  expect(assets).toEqual(new Set([used, mesh('a'), mesh('b'), mesh('c'), mesh('d')]))
  const files = ['a', 'b', 'c', 'd', 'e'].map((c) => ({ name: mesh(c), bytes: 10, modified: 0 }))
  expect(unusedFiles(files, assets, 0).map((f) => f.name)).toEqual([mesh('e')])
})

it('does not take an asset id read off an image for a file of that result, unless the result also uses it', () => {
  const studioData = { lines: [{ box: [0, 0, 1, 1], text: other, score: 1 }] }
  const result = { asset: used, width: 1, height: 1, studioData }
  expect(referencedAssets([result])).toEqual(new Set([used]))
  const extras = [{ kind: 'video', asset: other, width: 1, height: 1, poster: used }]
  expect(referencedAssets([{ ...result, extras }])).toEqual(new Set([used, other]))
})
