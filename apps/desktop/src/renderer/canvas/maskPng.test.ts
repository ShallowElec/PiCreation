import sharp from 'sharp'
import { expect, it } from 'vitest'
import { maskPng } from './maskPng'

it('a mask is stored as a PNG that reads as what was painted', async () => {
  const painted = [255, 0, 0, 0, 128, 255]
  const data = Uint8ClampedArray.from(painted.flatMap((v) => [v, v, v, 255]))
  const png = sharp(await maskPng({ data, width: 3, height: 2 }))
  const read = await png.extractChannel(0).raw().toBuffer({ resolveWithObject: true })
  expect({ pixels: [...read.data], info: read.info }).toMatchObject({ pixels: painted, info: { width: 3, height: 2 } })
})
