import type { NodeRecord } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { act, createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Clip, ImageNode, seeThrough } from './ImageNode'
import type { RunningState } from './stepState'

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

const RUNNING: RunningState = {
  node: 'p',
  state: 'running',
  kind: 'steps',
  progress: 0.2,
  step: { id: 's1', index: 0, count: 1 },
}

/** An empty page whose veils have what they draw with: canvases for their noise, with pixels to write, and their own style. */
function grainy() {
  const page = mount(null)
  vi.stubGlobal('getComputedStyle', (element: { style: object }) => element.style)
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
  return page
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
      state: null,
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
  expect(page.tagged('img').map((i) => i.src)).toEqual([thumbUrl(MADE, 512)])
  expect(decoding.map((d) => d.src)).toEqual([thumbUrl(MADE, 1024)])
  await act(async () => decoding[0]?.done())
  expect(page.tagged('img').map((i) => i.src)).toEqual([thumbUrl(MADE, 1024)])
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

it('the picture edited shows only the state looked at, with no older result behind it', () => {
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
      state: null,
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
  // The step has not run on the picture yet: what the picture shows is what it reads.
  const p = { ...cutOut('transparent'), outputs: {} }
  const page = grainy()
  page.show(
    createElement(ImageNode, {
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 260 },
      run: RUNNING,
      state: 's1',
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
  const p = { ...cutOut('transparent'), outputs: {} }
  const page = grainy()
  page.show(
    createElement(ImageNode, {
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 260 },
      run: RUNNING,
      state: 's1',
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

/** Picture `p` edited, with `state` looked at, which `asset` shows, and the run that makes it, if any. */
const looked = (state: string | null, asset: string, run?: RunningState) =>
  createElement(ImageNode, {
    node: { id: 'p' } as NodeRecord,
    p: cutOut('white'),
    rect: { x: 0, y: 0, w: 260, h: 260 },
    run,
    state,
    selected: true,
    zoom: 1,
    lod: 'full',
    show: { asset, width: 4, height: 4 },
    quiet: false,
    pulse: null,
    dimmed: false,
    agent: false,
  })

it('shows another state looked at during a run at once, without developing it from the grain of the one being made', () => {
  const page = grainy()
  page.show(looked('s1', CUT, RUNNING))
  expect(page.styleOf('veil')).toBeDefined()
  page.show(looked(null, MADE))
  expect(page.styleOf('veil')).toBeUndefined()
})

it('comes back to the picture being made with its grain as thin as its previews have made it', () => {
  const page = grainy()
  page.show(looked('s1', CUT))
  const { step: _, ...run } = RUNNING
  page.show(looked(null, MADE, { ...run, kind: 'generate', preview: 3 }))
  expect(Number(page.styleOf('veil')?.opacity)).toBeCloseTo(0.25 + 0.55 * 0.75 ** 2)
})

it('turns a crop preview in a swapped box without stretching it, then mirrors it', () => {
  const p = { ...cutOut('transparent'), outputs: {} }
  const page = mount(
    createElement(ImageNode, {
      node: { id: 'p' } as NodeRecord,
      p,
      rect: { x: 0, y: 0, w: 260, h: 520 },
      run: undefined,
      state: null,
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
