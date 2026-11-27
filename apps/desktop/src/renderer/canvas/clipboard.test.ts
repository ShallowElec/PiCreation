import { describe, expect, it } from 'vitest'
import { assetsOf, type Copied } from './clipboard'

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
