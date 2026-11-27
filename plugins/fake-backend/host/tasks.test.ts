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

describe('runTask', () => {
  // On an 8×8 picture of gray 100: the middle pixel and a corner one.
  it.each([
    ['remove-background', {}, [100, 100, 100, 255], [100, 100, 100, 0]],
    ['segment', { points: [{ x: 4, y: 4, include: true }] }, [255, 255, 255, 255], [0, 0, 0, 255]],
    ['instruct-edit', {}, [147, 118, 89, 255], [147, 118, 89, 255]],
  ])('answers %s the same way every time', async (task, params: Record<string, JobState>, middle, corner) => {
    const input = join(dir, 'input.png')
    await writeFile(input, encodePng(new Uint8Array(8 * 8 * 4).fill(100), 8, 8))
    const r = { kind: 'image', task, media: [input], params, width: 8, height: 8, seed: null, dir } as GenerateRequest
    const made = await runTask(r)
    const { rgba } = decodePng(await readFile(made.outputs[0]?.file ?? ''))
    const at = (x: number, y: number) => [...rgba.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)]
    expect([at(4, 4), at(0, 0)]).toEqual([middle, corner])
  })

  it('selects the discs around the points to include, less those around the points to exclude', async () => {
    const input = join(dir, 'input.png')
    await writeFile(input, encodePng(new Uint8Array(32 * 32 * 4).fill(100), 32, 32))
    const points = [
      { x: 8, y: 8, include: true },
      { x: 24, y: 24, include: true },
      { x: 24, y: 8, include: true },
      { x: 24, y: 8, include: false },
    ]
    const r = {
      kind: 'image',
      task: 'segment',
      media: [input],
      params: { points },
      width: 32,
      height: 32,
      seed: null,
      dir,
    } as GenerateRequest
    const { rgba } = decodePng(await readFile((await runTask(r)).outputs[0]?.file ?? ''))
    // Around each point, then a pixel none is near.
    expect(
      [
        [8, 8],
        [24, 24],
        [24, 8],
        [8, 24],
      ].map(([x, y]) => rgba[(y! * 32 + x!) * 4]),
    ).toEqual([255, 255, 0, 0])
  })
})
