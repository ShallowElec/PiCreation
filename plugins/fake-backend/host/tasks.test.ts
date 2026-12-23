import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateRequest, JobState } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodePng, encodePng } from './png.ts'
import { runTask } from './tasks.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-fake-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

/** Task `task` with `params` on a `size` × `size` picture of gray 100 and a mask of its lower half; the pixels it answers with. */
async function answer(task: string, params: Record<string, JobState>, size: number): Promise<Uint8Array> {
  const [input, mask] = [join(dir, 'input.png'), join(dir, 'mask.png')]
  await writeFile(input, encodePng(new Uint8Array(size * size * 4).fill(100), size, size))
  await writeFile(mask, encodePng(new Uint8Array(size * size * 4).fill(255, size * size * 2), size, size))
  const r = { kind: 'image', task, media: [input, mask], params, width: size, height: size, seed: null, dir } as GenerateRequest
  return decodePng(await readFile((await runTask(r)).outputs[0]?.file ?? '')).rgba
}

describe('runTask', () => {
  // On an 8×8 picture: the middle pixel and a corner one.
  it.each([
    ['remove-background', {}, [100, 100, 100, 255], [100, 100, 100, 0]],
    ['segment', { points: [{ x: 4, y: 4, include: true }] }, [255, 255, 255, 255], [0, 0, 0, 255]],
    ['segment', { points: [] }, [0, 0, 0, 255], [0, 0, 0, 255]],
    ['erase', {}, [128, 128, 128, 255], [100, 100, 100, 255]],
    ['depth', {}, [159, 159, 159, 255], [32, 32, 32, 255]],
    ['instruct-edit', {}, [147, 118, 89, 255], [147, 118, 89, 255]],
  ])('answers %s the same way every time', async (task, params: Record<string, JobState>, middle, corner) => {
    const rgba = await answer(task, params, 8)
    const at = (x: number, y: number) => [...rgba.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)]
    expect([at(4, 4), at(0, 0)]).toEqual([middle, corner])
  })

  it('selects the discs around the points to include, less those around the points to exclude', async () => {
    const points = [
      { x: 8, y: 8, include: true },
      { x: 24, y: 24, include: true },
      { x: 24, y: 8, include: true },
      { x: 24, y: 8, include: false },
    ]
    const rgba = await answer('segment', { points }, 32)
    // Around each point, then a pixel none is near.
    const at = [
      [8, 8],
      [24, 24],
      [24, 8],
      [8, 24],
    ]
    expect(at.map(([x, y]) => rgba[(y! * 32 + x!) * 4])).toEqual([255, 255, 0, 0])
  })
})
