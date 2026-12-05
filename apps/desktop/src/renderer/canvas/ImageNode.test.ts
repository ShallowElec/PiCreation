import type { NodeRecord } from '@picreation/core'
import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import type { Store } from '../store'
import { ImageNode, seeThrough } from './ImageNode'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, devicePixelRatio: 1 })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const MADE = `${'a'.repeat(64)}.png`
const CUT = `${'b'.repeat(64)}.png`

/** A picture whose one step cut it out onto `background`, as file `asset`. */
function cutOut(background: string, asset = CUT): ImageParams {
  const step = { kind: 'picreation.step-background:remove-background', version: 1, settings: { model: '', background } }
  const params = {
    name: 'p',
    recipe: null,
    results: [{ asset: MADE, width: 4, height: 4 }],
    current: 0,
    size: 260,
    steps: [{ id: 's1', on: true, ...step }],
    outputs: { s1: { asset, width: 4, height: 4, made: { input: MADE, step } } },
  }
  const p = readImage({ id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params })
  if (!p) throw new Error('not a picture')
  return p
}

it.each([
  ['the output of a step that left it transparent', cutOut('transparent'), CUT, true],
  ['the output of a step that laid it onto white', cutOut('white'), CUT, false],
  ['the picture as it was made, before the step', cutOut('transparent'), MADE, false],
  ['a JPEG, which has no alpha', cutOut('transparent', `${'b'.repeat(64)}.jpg`), `${'b'.repeat(64)}.jpg`, false],
] as const)('a picture shows over a checkerboard only when it is %s', (_, p, asset, checkered) => {
  expect(seeThrough(p, asset)).toBe(checkered)
})

it('keeps showing the thumbnail it has until the next size of the picture is decoded', async () => {
  const decoding: { src: string; done(): void }[] = []
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => new Promise<void>((done) => decoding.push({ src: this.src, done }))
    },
  )
  const p = readImage({
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'p', recipe: null, results: [{ asset: MADE, width: 4, height: 4 }], current: 0, size: 260, steps: [], outputs: {} },
  })
  if (!p) throw new Error('not a picture')
  const picture = (zoom: number) =>
    createElement(ImageNode, {
      store: {} as Store,
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 260 },
      freshness: 'fresh',
      run: undefined,
      selected: false,
      solo: false,
      open: false,
      focused: false,
      drop: null,
      actions: { run: () => undefined, cancel: () => undefined, fix: () => undefined },
      zoom,
      lod: 'full',
      quiet: false,
      pulse: null,
      dimmed: false,
      agent: false,
    })
  const page = mount(picture(1))
  page.show(picture(2))
  expect(page.tagged('img').map((i) => i.src)).toEqual([`thumbs/512/${MADE}`])
  expect(decoding.map((d) => d.src)).toEqual([`thumbs/1024/${MADE}`])
  await act(async () => decoding[0]?.done())
  expect(page.tagged('img').map((i) => i.src)).toEqual([`thumbs/1024/${MADE}`])
})
