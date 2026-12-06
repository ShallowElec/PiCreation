import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type ImageParams } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { describe, expect, it } from 'vitest'
import { assetsOf, copy, type Copied } from './clipboard'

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

it.each([
  ['without the text keeps the text’s description in its own recipe', ['p'], '雾中灯塔'],
  ['with the text keeps its own description under the text', ['p', 't'], '旧的描述'],
])('a picture a text describes copied %s', (_, ids, prompt) => {
  const backend = { models: [], runsOn: {}, backends: [] } as unknown as BackendInfo
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '旧的描述')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const doc = {
    nodes: {
      p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
      t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } },
    },
    edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } } },
  } as unknown as ProjectDocument
  const copied = copy(doc, ids, '/here')
  expect((copied?.nodes.find((n) => n.key === 'p')?.params as ImageParams).recipe?.prompt).toBe(prompt)
})
