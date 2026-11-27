import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { seeThrough } from './ImageNode'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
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
