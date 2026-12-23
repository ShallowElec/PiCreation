import type { NodeRecord } from '@picreation/core'
import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Clip, ImageNode, seeThrough } from './ImageNode'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. A veil asks the window
// whether motion is reduced.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, devicePixelRatio: 1, matchMedia: () => ({ matches: false }) })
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
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 260 },
      run: undefined,
      selected: false,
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

it('a video whose result has no length shows the length its file gives once its metadata loads', async () => {
  const page = mount(
    createElement(Clip, {
      result: { asset: `${'c'.repeat(64)}.mp4` },
      name: '海浪',
      small: false,
      playing: false,
      hidden: false,
      src: String,
    }),
  )
  const before = page.text()
  await page.fire('loadedmetadata', '海浪', {}, { duration: 64.4 })
  expect({ before, after: page.text() }).toEqual({ before: '0:00', after: '1:04' })
})

it('the picture edited shows only the state its timeline shows, with no older result behind it', () => {
  const results = ['c', 'd', 'e'].map((c) => ({ asset: `${c.repeat(64)}.png`, width: 4, height: 4 }))
  const p = readImage({
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'p', recipe: null, results, current: 2, size: 260, steps: [], outputs: {} },
  })
  if (!p) throw new Error('not a picture')
  const page = mount(
    createElement(ImageNode, {
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 260 },
      run: undefined,
      selected: true,
      zoom: 1,
      lod: 'full',
      show: results[2],
      quiet: false,
      pulse: null,
      dimmed: false,
      agent: false,
    }),
  )
  expect(page.tagged('img').map((i) => i.src)).toEqual([`assets/${results[2]?.asset}`])
})

it('keeps the picture clear and confines a running masked edit step’s grain to its mask', () => {
  // A veil reads its own style as it thins.
  vi.stubGlobal('getComputedStyle', (element: { style: object }) => element.style)
  // The step has not run on the picture yet: what the picture shows is what it reads.
  const p = { ...cutOut('transparent'), outputs: {} }
  const page = mount(null)
  // The veil draws its noise into canvases of its own, which need pixels to write.
  const create = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    Object.assign(create(tag), {
      getContext: () =>
        new Proxy(
          { createImageData: () => ({ data: [] }) },
          { get: (c, k) => (c as Record<PropertyKey, unknown>)[k] ?? (() => undefined) },
        ),
    }),
  )
  page.show(
    createElement(ImageNode, {
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 260 },
      run: { node: 'p', state: 'running', kind: 'steps', progress: 0.2 },
      selected: true,
      zoom: 1,
      lod: 'full',
      show: { asset: MADE, width: 4, height: 4, mask: CUT },
      quiet: false,
      pulse: null,
      dimmed: false,
      agent: false,
    }),
  )
  expect({
    src: page.tagged('img').map((i) => i.src),
    input: page.styleOf('step-input'),
    veil: page.styleOf('veil')?.opacity,
    mask: page.styleOf('veil')?.maskImage,
  }).toEqual({ src: [`assets/${MADE}`], input: undefined, veil: '0.35', mask: `url(assets/${CUT})` })
})

it('covers an unmasked running edit step with grain across the whole picture', () => {
  vi.stubGlobal('getComputedStyle', (element: { style: object }) => element.style)
  const p = { ...cutOut('transparent'), outputs: {} }
  const page = mount(null)
  const create = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
    Object.assign(create(tag), {
      getContext: () =>
        new Proxy(
          { createImageData: () => ({ data: [] }) },
          { get: (c, k) => (c as Record<PropertyKey, unknown>)[k] ?? (() => undefined) },
        ),
    }),
  )
  page.show(
    createElement(ImageNode, {
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 260 },
      run: { node: 'p', state: 'running', kind: 'steps', progress: 0.2 },
      selected: true,
      zoom: 1,
      lod: 'full',
      show: { asset: MADE, width: 4, height: 4 },
      quiet: false,
      pulse: null,
      dimmed: false,
      agent: false,
    }),
  )
  expect({ veil: page.styleOf('veil')?.opacity, mask: page.styleOf('veil')?.maskImage }).toEqual({ veil: '0.35', mask: undefined })
})

it('turns a crop preview in a swapped box without stretching it, then mirrors it', () => {
  const p = { ...cutOut('transparent'), outputs: {} }
  const page = mount(
    createElement(ImageNode, {
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 520 },
      run: undefined,
      selected: true,
      zoom: 1,
      lod: 'full',
      show: { asset: MADE, width: 2, height: 4, turn: { rotate: 90, flip: true } },
      quiet: false,
      pulse: null,
      dimmed: false,
      agent: false,
    }),
  )
  expect(page.styleOf('turned')).toMatchObject({
    width: '200%',
    height: '50%',
    transform: 'translate(-50%, -50%) scaleX(-1) rotate(90deg)',
  })
})
