import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type ImageParams } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { describe, expect, it } from 'vitest'
import { assetsOf, copy, placed, type Copied } from './clipboard'
import { intersects } from './geometry'

const file = (c: string, ext = 'png') => `${c.repeat(64)}.${ext}`
const copied = (params: Record<string, unknown>): Copied => ({
  kind: 'picreation/pictures',
  project: '/elsewhere',
  nodes: [{ key: 'a', type: 'image', position: { x: 0, y: 0 }, params }],
  edges: [],
})

describe('the files a copied picture brings along', () => {
  it.each([
    ['a video result and its poster', { results: [{ asset: file('1', 'mp4'), poster: file('2') }] }, [file('1', 'mp4'), file('2')]],
    [
      "every variant a step's run made, not only the one shown",
      { outputs: { s: { asset: file('3'), variants: [{ asset: file('3') }, { asset: file('4') }, { asset: file('5') }] } } },
      [file('3'), file('4'), file('5')],
    ],
    [
      "a video step's output and variants with their posters",
      {
        outputs: {
          s: {
            asset: file('6', 'mp4'),
            poster: file('7'),
            variants: [
              { asset: file('6', 'mp4'), poster: file('7') },
              { asset: file('8', 'mp4'), poster: file('9') },
            ],
          },
        },
      },
      [file('6', 'mp4'), file('7'), file('8', 'mp4'), file('9')],
    ],
  ])('include %s', (_, params, files) => {
    expect(assetsOf(copied(params)).sort()).toEqual(files.sort())
  })
})

/** Picture `p`, described as 旧的描述 in its own recipe and 雾中灯塔 by text `t`, with values of a plugin's recipe field. */
function described(): ProjectDocument {
  const backend = { models: [], runsOn: {}, backends: [] } as unknown as BackendInfo
  const recipe = { ...defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '旧的描述'), plugins: PLUGINS }
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  return {
    nodes: {
      p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
      t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } },
    },
    edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } } },
  } as unknown as ProjectDocument
}
const PLUGINS = { 'acme.style': { style: 'ink' } }
const copiedRecipe = (ids: string[]) => (copy(described(), ids, '/here')?.nodes.find((n) => n.key === 'p')?.params as ImageParams).recipe

it.each([
  ['without the text keeps the text’s description in its own recipe', ['p'], '雾中灯塔'],
  ['with the text keeps its own description under the text', ['p', 't'], '旧的描述'],
])('a picture a text describes copied %s', (_, ids, prompt) => {
  expect(copiedRecipe(ids)?.prompt).toBe(prompt)
})

it.each([
  ['alone', ['p']],
  ['with the text that describes it', ['p', 't']],
])('a picture copied %s keeps the values of plugins’ recipe fields', (_, ids) => {
  expect(copiedRecipe(ids)?.plugins).toEqual(PLUGINS)
})

describe('where pasted pictures go', () => {
  const one = copied({ name: '图', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} })
  const box = (nodes: Copied['nodes']) => ({ ...nodes[0]!.position, w: 320, h: 240 })

  it('puts a second paste at the same point clear of the first, so the copies do not stack', () => {
    const first = box(placed(one, { x: 0, y: 0 }, []))
    expect(intersects(box(placed(one, { x: 0, y: 0 }, [first])), first)).toBe(false)
  })
})
