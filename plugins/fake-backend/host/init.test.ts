import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateRequest } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withInit } from './init.ts'
import { encodePng } from './png.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-fake-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

/** A 2×1 PNG of two gray pixels, written to the test's folder. */
async function png(name: string, left: number, right: number): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, encodePng(Uint8Array.of(left, left, left, 255, right, right, right, 255), 2, 1))
  return path
}

const request = (r: Partial<GenerateRequest>) => ({ width: 2, height: 1, ...r }) as GenerateRequest
const painted = Uint8Array.of(200, 200, 200, 255, 200, 200, 200, 255)

describe('withInit', () => {
  it.each([
    ['paints only where the mask is white', 1, true, [10, 200]],
    ['mixes in by the strength without a mask', 0.5, false, [105, 105]],
  ])('%s', async (_, strength, masked, expected) => {
    const init = { path: await png('init.png', 10, 10), strength }
    const mask = masked ? await png('mask.png', 0, 255) : undefined
    const out = await withInit(painted, request({ init, ...(mask ? { mask } : {}) }))
    expect([out[0], out[4]]).toEqual(expected)
  })
})
