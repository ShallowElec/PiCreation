import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { renderDrawing } from './renderDrawing'
import type { Drawing } from './shared/drawing'

it('keeps the first shoulder connection red and the left shoulder greenish yellow on a wide control map', async () => {
  const person = Array.from({ length: 18 }, () => ({ x: 0.1, y: 0.1 }))
  person[1] = { x: 0.5, y: 0.4 }
  person[2] = { x: 0.25, y: 0.4 }
  person[5] = { x: 0.75, y: 0.4 }
  const png = await renderDrawing({ kind: 'pose', people: [person] }, 512, 256)
  const pixels = await sharp(png).removeAlpha().raw().toBuffer()
  const rgb = (x: number) => [...pixels.subarray((102 * 512 + x) * 3, (102 * 512 + x) * 3 + 3)]
  expect(rgb(192)).toEqual([153, 0, 0])
  expect(rgb(384)).toEqual([85, 255, 0])
  expect(rgb(500)).toEqual([0, 0, 0])
})

it('replays erasing and drawing over the scaled clean base, never silently dropping a missing base', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-drawing-'))
  try {
    const base = join(dir, 'base.png')
    await sharp({ create: { width: 64, height: 64, channels: 3, background: '#777' } })
      .png()
      .toFile(base)
    const drawing: Drawing = {
      kind: 'lineart',
      base: `${'a'.repeat(64)}.png`,
      strokes: [
        {
          points: [
            { x: 0.15, y: 0.5 },
            { x: 0.85, y: 0.5 },
          ],
          diameter: 0.1,
          erase: false,
        },
        { points: [{ x: 0.5, y: 0.5 }], diameter: 0.2, erase: true },
      ],
    }
    const png = await renderDrawing(drawing, 256, 128, base)
    const pixels = await sharp(png).greyscale().raw().toBuffer()
    expect([0, 64, 128, 192].map((x) => pixels[64 * 256 + x])).toEqual([119, 0, 255, 0])
    await expect(renderDrawing(drawing, 256, 128)).rejects.toThrow('底稿')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
