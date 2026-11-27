import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import type { RunState } from '@picreation/kernel/shared/api'
import { seeThrough, vramLine } from './ImageNode'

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

const GiB = 2 ** 30
it.each<[string, RunState | undefined, string | null]>([
  [
    'a run with 80 % of the memory in use',
    { node: 'n', state: 'running', progress: 0.5, vram: { usedBytes: 12.8 * GiB, totalBytes: 16 * GiB } },
    '显存 12.8 / 16.0 GB',
  ],
  ['a run with less in use', { node: 'n', state: 'running', progress: 0.5, vram: { usedBytes: 12.7 * GiB, totalBytes: 16 * GiB } }, null],
  ['a run at a provider, which reports none', { node: 'n', state: 'running', progress: 0.5 }, null],
  ['a picture not running', undefined, null],
])('a picture says the GPU’s memory in use only once it is 80 % full on a local run: %s', (_, run, line) => {
  expect(vramLine(run)).toBe(line)
})
